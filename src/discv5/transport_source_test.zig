const std = @import("std");
const net = std.Io.net;
const Engine = @import("Engine.zig");
const Transport = @import("Transport.zig");
const driver = @import("driver.zig");
const enr = @import("identity/enr.zig");
const message = @import("wire/message.zig");
const SocketPair = @import("udp").SocketPair;
const test_support = @import("test_support.zig");
const types = @import("types.zig");
const endpoint = test_support.endpoint;
const waitForDatagram = @import("socket_test_support").waitForDatagram;
const io = std.testing.io;

/// Two transports without sessions. Each record advertises `advertised` with its socket's port.
const Nodes = struct {
    records: [2]enr.Record,
    engines: [2]Engine,
    transports: [2]Transport,

    fn init(self: *Nodes, bindings: [2]net.Ip4Address, advertised: [2]u8) !void {
        var bound: usize = 0;
        errdefer for (self.transports[0..bound]) |*transport| transport.sockets.close(io);
        for (&self.transports, bindings) |*transport, binding| {
            transport.sockets = try SocketPair.bind(io, .{ .ip4 = binding });
            bound += 1;
        }
        var started: usize = 0;
        errdefer for (self.engines[0..started]) |*engine| engine.deinit(std.testing.allocator);
        for (&self.engines, &self.transports, &self.records, advertised, [2]u8{ 0x11, 0x22 }) |*engine, *transport, *record, last, seed| {
            const key = try test_support.keyPair(seed);
            record.* = try enr.Record.initTrusted(&key, 1, loopback(last, transport.sockets.localAddress().port()));
            try engine.init(std.testing.allocator, key, record.*, .{
                .session_capacity = 4,
                .call_capacity = 4,
                .call_timeout_ms = 1_000,
                .challenge_timeout_ms = 1_000,
                .session_idle_timeout_ms = std.math.maxInt(u64),
                .ip_mode = transport.sockets.mode(),
            }, &test_support.seed(seed));
            transport.init(engine, transport.sockets);
            test_support.pauseRevalidation(engine);
            started += 1;
        }
    }

    fn deinit(self: *Nodes) void {
        for (&self.transports) |*transport| transport.deinit(io);
        for (&self.engines) |*engine| engine.deinit(std.testing.allocator);
    }

    /// Advances `node` over its next datagram and returns that datagram.
    fn step(self: *Nodes, through: std.Io, node: usize, result: *Transport.AdvanceResult) !SocketPair.Datagram {
        const transport = &self.transports[node];
        try waitForDatagram(transport.sockets.primary());
        var ready: [2]bool = @splat(true);
        const input = transport.sockets.receiveReadyDatagram(through, &transport.receive_buffer, &ready);
        const datagram = (try input).?;
        result.* = transport.advanceWith(through, driver.monotonicMilliseconds(io), input);
        try std.testing.expectEqual(@as(?Transport.Failure, null), result.failure);
        try std.testing.expect(result.datagram == .accepted);
        return datagram;
    }
};

/// Records whether each datagram carried a source pin, then sends it.
const Pins = struct {
    pinned: [8]bool = undefined,
    len: usize = 0,

    fn send(context: ?*anyopaque, operation: std.Io.Operation) std.Io.Cancelable!std.Io.Operation.Result {
        const self: *Pins = @ptrCast(@alignCast(context.?));
        if (operation == .net_send) for (operation.net_send.messages) |outgoing| {
            self.pinned[self.len] = outgoing.control.len > 0;
            self.len += 1;
        };
        return io.vtable.operate(io.userdata, operation);
    }
};

fn loopback(last: u8, port: u16) types.Address {
    return .{ .ip4 = .{ .octets = .{ 127, 0, 0, last }, .port = port } };
}

fn ping(id: u8, sequence: u64) !message.Message {
    return .{ .ping = .{ .request_id = try message.RequestId.init(&.{id}), .enr_sequence = sequence } };
}

test "a wildcard node answers every packet from the address its request was sent to" {
    if (@import("builtin").os.tag != .linux) return error.SkipZigTest;
    var nodes: Nodes = undefined;
    try nodes.init(.{ .loopback(0), .unspecified(0) }, .{ 1, 2 });
    defer nodes.deinit();
    const local = endpoint(&nodes.records[1]).address;
    try std.testing.expectEqual(@as(u8, 2), local.ip4.octets[3]);
    const now_ms = driver.monotonicMilliseconds(io);
    try nodes.transports[0].startCall(io, endpoint(&nodes.records[1]), &nodes.records[1], &try ping(0x42, 1), now_ms);
    var result: Transport.AdvanceResult = undefined;

    // WHOAREYOU, then PONG after the handshake. The caller matches both on the address it called.
    try std.testing.expectEqualDeep(local, (try nodes.step(io, 1, &result)).to);
    try std.testing.expectEqualDeep(local, (try nodes.step(io, 0, &result)).from);
    try std.testing.expect(result.datagram.accepted == .handshake);
    _ = try nodes.step(io, 1, &result);
    try std.testing.expect(result.datagram.accepted == .request);
    try std.testing.expectEqualDeep(local, (try nodes.step(io, 0, &result)).from);
    try std.testing.expect(result.datagram.accepted.response.response == .pong);
}

test "requests leave the source to the kernel and replies pin it" {
    if (@import("builtin").os.tag != .linux) return error.SkipZigTest;
    var nodes: Nodes = undefined;
    try nodes.init(.{ .unspecified(0), .unspecified(0) }, .{ 1, 2 });
    defer nodes.deinit();
    var pins: Pins = .{};
    var vtable = io.vtable.*;
    vtable.operate = Pins.send;
    const recorded: std.Io = .{ .userdata = &pins, .vtable = &vtable };
    const now_ms = driver.monotonicMilliseconds(io);
    try nodes.transports[0].startCall(recorded, endpoint(&nodes.records[1]), &nodes.records[1], &try ping(0x44, 1), now_ms);
    var result: Transport.AdvanceResult = undefined;
    // Request, WHOAREYOU, handshake answering it, PONG.
    try std.testing.expectEqualDeep(loopback(1, nodes.transports[0].sockets.localAddress().port()), (try nodes.step(recorded, 1, &result)).from);
    _ = try nodes.step(recorded, 0, &result);
    _ = try nodes.step(recorded, 1, &result);
    _ = try nodes.step(recorded, 0, &result);
    try std.testing.expect(result.datagram.accepted == .response);
    try std.testing.expectEqualSlices(bool, &.{ false, true, true, true }, pins.pinned[0..pins.len]);
}

test "a response arriving on another local address completes its call" {
    if (@import("builtin").os.tag != .linux) return error.SkipZigTest;
    var nodes: Nodes = undefined;
    try nodes.init(.{ .unspecified(0), .loopback(0) }, .{ 1, 1 });
    defer nodes.deinit();
    const caller = &nodes.transports[0];
    const other = loopback(3, caller.sockets.localAddress().port());
    const peer = endpoint(&nodes.records[1]);
    var output: [1_280]u8 = undefined;
    const now_ms = driver.monotonicMilliseconds(io);
    const started = try caller.engine.startCall(peer, &nodes.records[1], &try ping(0x45, 1), now_ms, &output);
    try caller.transmit(io, peer.address, other, output[0..started.packet_length]);
    var result: Transport.AdvanceResult = undefined;
    try std.testing.expectEqualDeep(other, (try nodes.step(io, 1, &result)).from);
    try std.testing.expectEqualDeep(other, (try nodes.step(io, 0, &result)).to);
    _ = try nodes.step(io, 1, &result);
    const answer = try nodes.step(io, 0, &result);
    try std.testing.expectEqualDeep(peer.address, answer.from);
    try std.testing.expectEqualDeep(other, answer.to);
    try std.testing.expect(result.datagram.accepted.response.response == .pong);
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&caller.engine.calls));
}
