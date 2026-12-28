const Now = @import("types.zig").Now;
const std = @import("std");
const support = @import("transport_test_support.zig");
const Engine = @import("quic/Engine.zig");
const keys = @import("wire/keys.zig");
const Transport = @import("transport.zig").Transport;
const constants = @import("constants.zig");
const quic_test = @import("quic/test_support.zig");

const step_options = support.Options{ .wait_max = .fromMilliseconds(10) };
const payload_len = 64 * 1024;

fn initLoopback(node: *support.Node, seed: u8) !void {
    const key = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ [_]u8{seed}));
    try node.initHost(&key, .{}, .{ .bind = .{ .ip4 = .loopback(0) } });
}

fn writeSome(
    engine: *Engine,
    stream: Engine.StreamHandle,
    bytes: []const u8,
) !usize {
    return engine.write(stream, bytes, false) catch |err| switch (err) {
        error.WouldBlock => 0,
        else => err,
    };
}

test "transport moves a bulk payload over loopback sockets with batched sends" {
    var dialer_node: support.Node = .{};
    try initLoopback(&dialer_node, 21);
    defer dialer_node.deinit();
    const dialer = &dialer_node.transport;
    var listener_node: support.Node = .{};
    try initLoopback(&listener_node, 22);
    defer listener_node.deinit();
    const listener = &listener_node.transport;

    const target = listener.localMultiaddr();
    try std.testing.expect(target.peer.?.eql(&listener.engine.localPeerId()));
    const handle = try dialer.dialPeer(std.testing.io, target.address, target.peer.?, try Now.read(std.testing.io));

    var dialer_events: [8]Engine.Event = undefined;
    var listener_events: [8]Engine.Event = undefined;
    var connected = false;
    var rounds: usize = 0;
    while (rounds < 200 and !connected) : (rounds += 1) {
        const dialed = try support.step(dialer, std.testing.io, &dialer_events, step_options).check();
        _ = try support.step(listener, std.testing.io, &listener_events, step_options).unwrap();
        for (dialer_events[0..dialed.events]) |event| {
            if (event == .connected) connected = true;
        }
    }
    try std.testing.expect(connected);

    var payload: [payload_len]u8 = undefined;
    for (&payload, 0..) |*byte, index| byte.* = @truncate(index *% 31 +% 7);
    const stream = try dialer.engine.openStream(handle);
    var sink: [payload_len]u8 = undefined;
    var written: usize = 0;
    var received: usize = 0;
    var inbound: ?Engine.StreamHandle = null;
    var datagrams_sent: u32 = 0;
    var send_calls: u32 = 0;
    rounds = 0;
    while (rounds < 2_000 and received < payload_len) : (rounds += 1) {
        if (written < payload_len) {
            written += try writeSome(dialer.engine, stream, payload[written..]);
        }
        const sent = try support.step(dialer, std.testing.io, &dialer_events, step_options).unwrap();
        try std.testing.expectEqual(@as(u32, 0), sent.send_failures);
        datagrams_sent += sent.datagrams_sent;
        send_calls += sent.send_calls;
        const got = try support.step(listener, std.testing.io, &listener_events, step_options).check();
        for (listener_events[0..got.events]) |event| {
            if (event == .stream_opened) inbound = event.stream_opened;
        }
        const open = inbound orelse continue;
        var reads: usize = 0;
        while (reads < 8 and received < payload_len) : (reads += 1) {
            const read = try listener.engine.read(open, sink[received..]);
            if (read.len == 0) break;
            received += read.len;
        }
    }
    try std.testing.expectEqual(@as(usize, payload_len), received);
    try std.testing.expectEqualSlices(u8, &payload, &sink);
    try std.testing.expect(send_calls > 0);
    try std.testing.expect(send_calls < datagrams_sent);
}

test "dual-stack transport authenticates both families through one connection budget" {
    for ([_]bool{ false, true }) |inbound| {
        const hub_key = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ .{101}));
        const key4 = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ .{102}));
        const key6 = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ .{103}));
        const limits: Engine.Limits = .{ .connections_max = 2, .handshaking_max = 2, .dialing_max = 2, .outbound_max = 2 };
        var hub_node: support.Node = .{};
        try hub_node.initHost(&hub_key, limits, .{ .bind = .{ .dual = .{ .ip4 = .loopback(0), .ip6 = .loopback(0) } } });
        defer hub_node.deinit();
        const hub = &hub_node.transport;
        var peer4_node: support.Node = .{};
        try peer4_node.initHost(&key4, limits, .{ .bind = .{ .ip4 = .loopback(0) } });
        defer peer4_node.deinit();
        const peer4 = &peer4_node.transport;
        var peer6_node: support.Node = .{};
        try peer6_node.initHost(&key6, limits, .{ .bind = .{ .ip6 = .loopback(0) } });
        defer peer6_node.deinit();
        const peer6 = &peer6_node.transport;
        const addresses = hub.sockets.localAddresses();
        if (inbound) {
            _ = try peer4.dialPeer(std.testing.io, addresses[0].?, hub.engine.localPeerId(), try Now.read(std.testing.io));
            _ = try peer6.dialPeer(std.testing.io, addresses[1].?, hub.engine.localPeerId(), try Now.read(std.testing.io));
        } else {
            _ = try hub.dialPeer(std.testing.io, peer4.localAddress(), peer4.engine.localPeerId(), try Now.read(std.testing.io));
            _ = try hub.dialPeer(std.testing.io, peer6.localAddress(), peer6.engine.localPeerId(), try Now.read(std.testing.io));
        }
        var connected: [2]bool = .{ false, false };
        var events: [8]Engine.Event = undefined;
        for (0..400) |_| {
            const result = try support.step(hub, std.testing.io, &events, .{ .wait_max = .fromMilliseconds(1) }).check();
            for (events[0..result.events]) |event| if (event == .connected) {
                const peer = hub.engine.peerAddress(event.connected.conn).?;
                connected[if (peer == .ip4) @as(usize, 0) else 1] = true;
            };
            _ = try support.step(peer4, std.testing.io, &events, .{ .wait_max = .fromMilliseconds(1) }).unwrap();
            _ = try support.step(peer6, std.testing.io, &events, .{ .wait_max = .fromMilliseconds(1) }).unwrap();
            if (connected[0] and connected[1]) break;
        }
        try std.testing.expect(connected[0] and connected[1]);
        try std.testing.expectEqual(@as(usize, 2), hub.engine.registry.active_len);
        try std.testing.expectEqual(@as(usize, 2), hub.engine.registry.slots.len);
        try std.testing.expectError(error.DestinationUnreachable, peer4.dialPeer(std.testing.io, addresses[1].?, hub.engine.localPeerId(), try Now.read(std.testing.io)));
        if (!inbound) try std.testing.expectError(error.DialLimit, hub.dialPeer(std.testing.io, peer4.localAddress(), peer4.engine.localPeerId(), try Now.read(std.testing.io)));
    }
}

test "transport validates socket work limits before binding" {
    const key = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ [_]u8{27}));
    var engine = try support.initEngine(std.testing.allocator, std.testing.io, &key, .{});
    defer engine.deinit();
    const invalid = [_]Transport.WorkLimits{
        .{ .send_per_turn_max = 0 },
        .{ .send_per_turn_max = Transport.send_burst_max + 1 },
        .{ .receive_per_turn_max = 0 },
        .{ .receive_per_turn_max = Transport.receive_per_turn_max + 1 },
        .{ .burst_per_connection = 0 },
        .{ .send_per_turn_max = 8, .burst_per_connection = 9 },
    };
    for (invalid) |work_limits| {
        var target: Transport = .{};
        try std.testing.expectError(error.InvalidLimits, target.init(&engine, std.testing.io, .{
            .bind = .{ .ip4 = .loopback(0) },
            .work_limits = work_limits,
        }));
    }
    try (Transport.WorkLimits{ .send_per_turn_max = 1, .receive_per_turn_max = 1, .burst_per_connection = 1 }).validate();
    try (Transport.WorkLimits{ .burst_per_connection = Transport.send_burst_max, .receive_per_turn_max = Transport.receive_per_turn_max }).validate();
}

test "transport requests configured socket buffers and records the kernel's sizes" {
    const Buffers = @import("udp").SocketPair.Buffers;
    const key = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ [_]u8{31}));
    var engine = try support.initEngine(std.testing.allocator, std.testing.io, &key, .{});
    defer engine.deinit();
    const invalid = [_]Buffers{
        .{ .receive = Buffers.bytes_min - 1, .send = Buffers.bytes_min },
        .{ .receive = Buffers.bytes_min, .send = Buffers.bytes_max + 1 },
    };
    for (invalid) |socket_buffers| {
        var target: Transport = .{};
        try std.testing.expectError(error.InvalidLimits, target.init(&engine, std.testing.io, .{
            .bind = .{ .ip4 = .loopback(0) },
            .socket_buffers = socket_buffers,
        }));
    }
    var unsized: support.Node = .{};
    try initLoopback(&unsized, 32);
    defer unsized.deinit();
    try std.testing.expectEqual([2]?Buffers.Reported{ null, null }, unsized.transport.sockets.buffers);
    var sized: support.Node = .{};
    try sized.initHost(&key, .{}, .{
        .bind = .{ .ip4 = .loopback(0) },
        .socket_buffers = .{ .receive = Buffers.bytes_min, .send = Buffers.bytes_min },
    });
    defer sized.deinit();
    const os = @import("builtin").os.tag;
    if (os != .linux and os != .macos) return;
    const reported = sized.transport.sockets.buffers[0].?;
    try std.testing.expect(reported.receive.? >= Buffers.bytes_min and reported.send.? >= Buffers.bytes_min);
    try std.testing.expectEqual(null, sized.transport.sockets.buffers[1]);
}

test "transport schedule waits for event capacity but always retires delivered events" {
    var node: support.Node = .{};
    try node.init(41);
    defer node.deinit();
    const now = try Now.read(std.testing.io);
    const handle = try node.transport.engine.dial(&quic_test.server_address, &node.transport.localAddress(), node.transport.engine.localPeerId(), now);
    try std.testing.expect(node.transport.engine.failSend(handle));
    const before = node.transport.engine.resourceSnapshot();
    const visits = node.transport.engine.visits;
    for (0..3) |_| {
        const blocked = node.transport.engine.schedule(0);
        try std.testing.expect(!blocked.runnable);
        try std.testing.expect(blocked.timeout(now.monotonic, .fromSeconds(1)).deadline.compare(.gt, now.monotonic));
        try std.testing.expect(node.transport.engine.schedule(1).runnable);
    }
    try std.testing.expectEqualDeep(before, node.transport.engine.resourceSnapshot());
    try std.testing.expectEqualDeep(visits, node.transport.engine.visits);
    _ = support.advance(&node.transport, std.testing.io, .{ .now = now }, &.{});
    var events: [1]Engine.Event = undefined;
    const delivered = support.advance(&node.transport, std.testing.io, .{ .now = now }, &events);
    try std.testing.expectEqual(@as(usize, 1), delivered.events);
    try std.testing.expectEqual(handle, events[0].closed.conn);
    try std.testing.expect(node.transport.engine.schedule(0).runnable);
    _ = support.advance(&node.transport, std.testing.io, .{ .now = now }, &.{});
    try std.testing.expectEqual(@as(u16, 0), node.transport.engine.resourceSnapshot().active);
    try std.testing.expect(!node.transport.engine.schedule(0).runnable);
}
