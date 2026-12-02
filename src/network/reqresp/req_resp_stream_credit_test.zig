const std = @import("std");
const admission_fixture = @import("admission_fixture.zig");
const constants = @import("constants.zig");
const limits = @import("../quic/limits.zig");
const policy_fixture = @import("policy_fixture.zig");
const ReqResp = @import("ReqResp.zig");
const test_pair = @import("test_pair.zig");
const Pair = test_pair.Pair;

const Shape = enum {
    /// The response and its FIN reach the requester together.
    completed,
    /// The requester's STOP_SENDING arrives before the responder finishes.
    stopped_before_finish,
    /// The requester's STOP_SENDING and the responder's FIN cross in flight.
    stopped_after_finish,
    /// The requester resets the stream while the responder holds the request.
    cancelled,
    /// The responder answers with an error chunk.
    rejected,
};

const Exchange = struct {
    shape: Shape,
    handle: ReqResp.RequestHandle,
    reply: [8]u8 = @splat(7),
    held: ?ReqResp.RequestHandle = null,
    client_done: bool = false,
    server_done: bool = false,

    fn server(self: *Exchange, setup: *Pair, events: []const ReqResp.Event) !void {
        const responder = &setup.shared.server.control_reqresp;
        const requester = &setup.shared.client.control_reqresp;
        const now = setup.shared.pair.now;
        for (events) |event| switch (event) {
            .request => |incoming| switch (self.shape) {
                .completed => {
                    try responder.respond(incoming.request, &self.reply, null, now);
                    try std.testing.expect(responder.finish(incoming.request, now));
                },
                .stopped_before_finish, .stopped_after_finish => try responder.respond(incoming.request, &self.reply, null, now),
                .cancelled => try std.testing.expect(requester.cancel(&setup.shared.pair.client, &setup.shared.client.router, self.handle, now)),
                .rejected => try responder.respondError(incoming.request, constants.result_resource_unavailable, "no", now),
            },
            .chunk_sent => |sent| self.held = sent.request,
            .served => self.server_done = true,
            .failed => {
                try std.testing.expectEqual(Shape.cancelled, self.shape);
                self.server_done = true;
            },
            else => return error.TestUnexpectedResult,
        };
    }

    fn client(self: *Exchange, setup: *Pair) !void {
        const responder = &setup.shared.server.control_reqresp;
        const requester = &setup.shared.client.control_reqresp;
        const now = setup.shared.pair.now;
        for (setup.clientEvents()) |event| switch (event) {
            .chunk => |chunk| {
                try std.testing.expect(requester.consume(&setup.shared.pair.client, &setup.shared.client.router, chunk.request, now));
                if (self.shape == .completed) continue;
                try std.testing.expect(responder.finish(self.held.?, now));
                if (self.shape != .stopped_after_finish) continue;
                var served: [4]ReqResp.Event = undefined;
                const counts = setup.shared.processServer(.{ .control = &served });
                try self.server(setup, served[0..counts.control]);
            },
            .done => self.client_done = true,
            .failed => {
                try std.testing.expect(self.shape == .cancelled or self.shape == .rejected);
                self.client_done = true;
            },
            else => return error.TestUnexpectedResult,
        };
    }
};

test "reqresp exchanges of every shape return their stream credit" {
    const exchanges = 3 * limits.peer_streams_bidi;
    for (std.enums.values(Shape)) |shape| {
        var setup: Pair = .{};
        const quotas = admission_fixture.quotas(100, 100);
        try setup.init(.{}, .{ .admission = .{ .policy = policy_fixture.config(), .limits = .{ .source = quotas, .global = quotas } } });
        defer setup.deinit();

        var request: [8]u8 = @splat(3);
        var sink: [8]u8 = undefined;
        var completed: u64 = 0;
        errdefer std.debug.print("shape={t} completed={d}\n", .{ shape, completed });
        while (completed < exchanges) : (completed += 1) {
            var exchange: Exchange = .{
                .shape = shape,
                .handle = try setup.shared.client.control_reqresp.request(&setup.shared.pair.client, &setup.shared.client.router, setup.shared.handles.client, .ping_v1, &request, &sink, .{}, setup.shared.pair.now),
            };
            var rounds: usize = 0;
            while (rounds < 40 and !(exchange.client_done and exchange.server_done)) : (rounds += 1) {
                try setup.pumpOnce();
                try exchange.server(&setup, setup.serverEvents());
                try exchange.client(&setup);
            }
            try std.testing.expect(exchange.client_done and exchange.server_done);
            try setup.pumpOnce();
            setup.shared.pair.advance(1_000);
        }
        try std.testing.expectEqual(@as(u16, 0), setup.shared.client.control_reqresp.pendingCounts().outbound);
        try std.testing.expectEqual(@as(u16, 0), setup.shared.server.control_reqresp.pendingCounts().inbound);
    }
}
