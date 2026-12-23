const std = @import("std");
const core_test = @import("network_core_test_support.zig");
const admission_fixture = @import("reqresp/admission_fixture.zig");
const policy_fixture = @import("reqresp/policy_fixture.zig");
const reqresp_constants = @import("reqresp/constants.zig");
const session_io = @import("gossipsub/session_io.zig");
const limits = @import("quic/limits.zig");
const Engine = @import("quic/Engine.zig");
const NetworkCore = @import("network_core.zig").NetworkCore;
const rr = @import("reqresp/root.zig");
const t = @import("peers/types.zig");

const Setup = core_test.Setup;
const half = limits.streams_per_connection / 2;
const chunks = 2;

const Shape = enum {
    /// A response of several chunks, read to its end.
    chunks,
    /// The responder answers with an error chunk.
    refused,
    /// The responder never answers and the requester's response deadline resets the stream.
    timeout,
    /// The requester's gossip stream is reset and opened again.
    gossip_reopened,
};

const Occupancy = struct { local: usize, peer: usize };

fn occupancy(engine: *const Engine, conn: Engine.ConnectionHandle) Occupancy {
    const entries = &engine.registry.slots[conn.index].table.entries;
    var result: Occupancy = .{ .local = 0, .peer = 0 };
    for (entries[0..half]) |*entry| result.local += @intFromBool(entry.claimed);
    for (entries[half..]) |*entry| result.peer += @intFromBool(entry.claimed);
    return result;
}

fn connection(node: *const NetworkCore) !t.ConnectionHandle {
    var snapshots: [4]t.Snapshot = undefined;
    const count = node.peer_manager.snapshots(&snapshots);
    try std.testing.expectEqual(@as(usize, 1), count);
    try std.testing.expect(snapshots[0].relevant);
    return snapshots[0].connection.?;
}

const Exchange = struct {
    shape: Shape,
    response: []const u8,
    sent: u8 = 0,
    received: u8 = 0,
    requester_done: bool = false,
    responder_done: bool = false,

    fn serve(self: *Exchange, setup: *Setup, node: *NetworkCore) !void {
        var events: [4]rr.ReqResp.Event = undefined;
        const count = (try setup.turn(node, .{ .application = &events })).counts.application;
        const context: t.ForkContext = node.localState().fork;
        for (events[0..count]) |event| switch (event) {
            .request => |incoming| switch (self.shape) {
                .chunks => try node.respond(incoming.request, self.response, .{ .digest = context.digest, .fork = context.fork }, setup.pair.now),
                .refused => try node.respondError(incoming.request, reqresp_constants.result_resource_unavailable, "no", setup.pair.now),
                .timeout, .gossip_reopened => {},
            },
            .chunk_sent => |sent| {
                self.sent += 1;
                if (self.sent < chunks) {
                    try node.respond(sent.request, self.response, .{ .digest = context.digest, .fork = context.fork }, setup.pair.now);
                } else try std.testing.expect(node.finishResponse(sent.request, setup.pair.now));
            },
            .served, .failed => self.responder_done = true,
            else => return error.TestUnexpectedResult,
        };
    }

    fn receive(self: *Exchange, setup: *Setup, node: *NetworkCore) !void {
        var events: [4]rr.ReqResp.Event = undefined;
        const count = (try setup.turn(node, .{ .application = &events })).counts.application;
        for (events[0..count]) |event| switch (event) {
            .chunk => |chunk| {
                self.received += 1;
                try std.testing.expect(node.consumeResponse(chunk.request, setup.pair.now));
            },
            .done => {
                try std.testing.expectEqual(Shape.chunks, self.shape);
                try std.testing.expectEqual(@as(u8, chunks), self.received);
                self.requester_done = true;
            },
            .failed => {
                try std.testing.expect(self.shape == .refused or self.shape == .timeout);
                self.requester_done = true;
            },
            else => return error.TestUnexpectedResult,
        };
    }
};

fn reopenGossip(node: *NetworkCore, conn: t.ConnectionHandle) !Engine.StreamHandle {
    const handler = node.protocols.gossipsub;
    const index = handler.sessions.find(conn).?;
    const stream = handler.sessions.outStream(index).?;
    session_io.resetOutbound(handler, &node.transport.engine, index);
    handler.sessions.setOutbound(index, .pending);
    return stream;
}

/// With every earlier stream collected by both ends, the opener holds its long-lived streams and
/// exactly the rest of the peer's limit.
fn expectCreditRestored(setup: *Setup, opener: *Engine, conn: t.ConnectionHandle, open: usize) !void {
    for (0..limits.peer_streams_bidi - open) |opened| {
        errdefer std.debug.print("open={d} opened={d}\n", .{ open, opened });
        const stream = try opener.openStream(conn);
        try std.testing.expectEqual(@as(usize, 1), try opener.write(stream, "x", false));
        try setup.pair.pump();
    }
    try std.testing.expectError(error.StreamLimit, opener.openStream(conn));
}

test "core connection returns to resting stream credit after mixed stream lifecycles" {
    var setup: Setup = .{};
    var opts = core_test.resolvedOptions();
    const quotas = admission_fixture.quotas(1_000, 1_000);
    opts.core.protocols.reqresp.admission = .{ .policy = policy_fixture.config(), .limits = .{ .source = quotas, .global = quotas } };
    try setup.initOwnersWithOptions(&.{}, opts);
    defer setup.deinit();
    _ = try setup.pair.dial();
    for (0..80) |_| try setup.step(0);

    const client_conn = try connection(&setup.client);
    const server_conn = try connection(&setup.server);
    const resting_client = occupancy(setup.pair.client, client_conn);
    const resting_server = occupancy(setup.pair.server, server_conn);
    try std.testing.expectEqual(resting_client.local, resting_server.peer);
    try std.testing.expectEqual(resting_server.local, resting_client.peer);

    const protocol: rr.Protocol = .blocks_by_root_v2;
    const response = @as([protocol.info().response_min]u8, @splat(7));
    const request = @as([chunks * 32]u8, @splat(0));
    const sink = try std.testing.allocator.alloc(u8, protocol.info().response_max);
    defer std.testing.allocator.free(sink);

    const started = [2]u64{ setup.client.peer_manager.control.counters.started, setup.server.peer_manager.control.counters.started };
    var metadata_changes: u8 = 0;
    for (0..320) |round| {
        errdefer std.debug.print("round={d}\n", .{round});
        const shape = std.enums.values(Shape)[round % 4];
        const forward = (round / 4) % 2 == 0;
        const requester = if (forward) &setup.client else &setup.server;
        const responder = if (forward) &setup.server else &setup.client;
        const requester_conn = if (forward) client_conn else server_conn;

        requester.peer_manager.reStatusPeers(setup.pair.now);
        if (round % 8 == 0) {
            metadata_changes += 1;
            var local = responder.localState();
            local.metadata.attnets[0] = metadata_changes;
            try core_test.updateLocal(responder, &local, setup.pair.now);
        }
        var exchange: Exchange = .{ .shape = shape, .response = &response };
        var reset: ?Engine.StreamHandle = null;
        if (shape == .gossip_reopened) {
            reset = try reopenGossip(requester, requester_conn);
        } else _ = try requester.sendReqRespRequest(&responder.peerId(), protocol, &request, sink, .{
            .expected_chunks = chunks,
            .timeouts = .{ .response = .fromMilliseconds(if (shape == .timeout) 3_000 else 60_000) },
        }, setup.pair.now);

        for (0..20) |_| {
            setup.pair.advance(1_000);
            try setup.pair.pump();
            try exchange.serve(&setup, responder);
            try exchange.receive(&setup, requester);
        }
        if (reset) |stream| {
            const handler = requester.protocols.gossipsub;
            const reopened = handler.sessions.outStream(handler.sessions.find(requester_conn).?).?;
            try std.testing.expect(reopened.id != stream.id);
        } else try std.testing.expect(exchange.requester_done and exchange.responder_done);
        try std.testing.expectEqual(@as(u16, 1), setup.client.peerCounts().connected);
        try std.testing.expectEqual(@as(u16, 1), setup.server.peerCounts().connected);
    }
    for (0..40) |_| try setup.step(0);

    try std.testing.expectEqual(client_conn, try connection(&setup.client));
    try std.testing.expectEqual(server_conn, try connection(&setup.server));
    for ([_]*NetworkCore{ &setup.client, &setup.server }, started) |node, before| {
        try std.testing.expect(node.peer_manager.control.counters.started - before >= 320);
        try std.testing.expectEqualSlices(u64, &.{ 0, 0, 0 }, &node.peer_manager.control.counters.health_failures);
        try std.testing.expectEqual(@as(usize, 0), core_test.controlOperations(node));
        try std.testing.expectEqual(@as(usize, 0), node.protocols.router.negotiator.negotiatingCount());
        for ([_]*const rr.ReqResp{ &node.protocols.reqresp, &node.protocols.control_reqresp }) |requests| {
            const pending = requests.pendingCounts();
            try std.testing.expectEqual(@as(u16, 0), pending.outbound);
            try std.testing.expectEqual(@as(u16, 0), pending.inbound);
        }
    }
    try std.testing.expectEqualDeep(resting_client, occupancy(setup.pair.client, client_conn));
    try std.testing.expectEqualDeep(resting_server, occupancy(setup.pair.server, server_conn));
    try expectCreditRestored(&setup, setup.pair.client, client_conn, resting_client.local);
    try expectCreditRestored(&setup, setup.pair.server, server_conn, resting_server.local);
}
