const std = @import("std");
const Setup = @import("network_core_test_support.zig").Setup;
const t = @import("peers/types.zig");
const Engine = @import("quic/Engine.zig");
const test_support = @import("quic/test_support.zig");
const time = @import("time.zig");
const network_core_test_support = @import("network_core_test_support.zig");

/// Bidirectional streams the client opened on the connection.
fn clientStreams(setup: *Setup, conn: Engine.ConnectionHandle) u64 {
    return setup.pair.client.registry.slots[conn.index].table.next_local_id / 4;
}

test "identify core schedules once after Status and completes without public output" {
    var setup: Setup = .{};
    var options = network_core_test_support.resolvedOptions();
    options.core.protocols.identify = .{ .agent = "core-test", .inbound_max = 1, .outbound_max = 1 };
    try setup.initOwnersWithOptions(&.{}, options);
    defer setup.deinit();
    _ = try setup.pair.dial();
    for (0..100) |_| try setup.step(0);
    var snapshots: [4]t.Snapshot = undefined;
    try std.testing.expectEqual(@as(usize, 1), setup.client.peer_manager.snapshots(&snapshots));
    const before = snapshots[0];
    try std.testing.expect(before.relevant);
    try std.testing.expectEqualStrings("core-test", before.identify.?.agent.?.constSlice());
    const schedule = &setup.client.peer_manager.control.connections[before.peer.index];
    try std.testing.expectEqual(.done, schedule.identify_state);
    const opened = clientStreams(&setup, before.connection.?);
    setup.client.peer_manager.reStatusPeers(setup.pair.now);
    for (0..100) |_| try setup.step(0);
    // The re-Status request is the only stream the client opens; another Identify would open one more.
    try std.testing.expectEqual(opened + 1, clientStreams(&setup, before.connection.?));
    try std.testing.expectEqual(.done, schedule.identify_state);
    try std.testing.expectEqualDeep(before.identify, setup.client.peer_manager.catalog.get(before.peer).?.identify);
}

test "identify remote refusal completes generation without losing accepted Status" {
    const caps = @import("capabilities.zig");
    var setup: Setup = .{};
    var options = network_core_test_support.resolvedOptions();
    options.core.protocols.identify = .{ .agent = "core-test", .inbound_max = 1, .outbound_max = 1 };
    try setup.initOwnersWithOptions(&.{}, options);
    defer setup.deinit();
    var active = setup.server.protocols.router.capabilities();
    const only_identify = caps.withIdentify(.{ .receive = .{}, .request = .{} });
    active.receive.bits = active.receive.bits.differenceWith(only_identify.receive.bits);
    setup.server.protocols.router.setCapabilities(active);
    _ = try setup.pair.dial();
    for (0..100) |_| try setup.step(0);
    var snapshots: [4]t.Snapshot = undefined;
    _ = setup.client.peer_manager.snapshots(&snapshots);
    try std.testing.expect(snapshots[0].relevant and snapshots[0].identify == null);
    const schedule = &setup.client.peer_manager.control.connections[snapshots[0].peer.index];
    try std.testing.expectEqual(.done, schedule.identify_state);
    const opened = clientStreams(&setup, snapshots[0].connection.?);
    setup.client.peer_manager.reStatusPeers(setup.pair.now);
    for (0..60) |_| try setup.step(0);
    // The re-Status request is the only stream the client opens; another Identify would open one more.
    try std.testing.expectEqual(opened + 1, clientStreams(&setup, snapshots[0].connection.?));
    try std.testing.expectEqual(.done, schedule.identify_state);
    try std.testing.expect(setup.client.peer_manager.catalog.get(snapshots[0].peer).?.identify == null);
    try std.testing.expect(setup.client.peer_manager.catalog.get(snapshots[0].peer).?.relevant);
}

test "identify replacement generation starts a fresh query and rejects stale completion" {
    var setup: Setup = .{};
    var options = network_core_test_support.resolvedOptions();
    options.core.protocols.identify = .{ .agent = "first", .inbound_max = 1, .outbound_max = 1 };
    try setup.initOwnersWithOptions(&.{}, options);
    defer setup.deinit();
    _ = try setup.pair.server.dial(&test_support.client_address, &setup.pair.server_local, setup.client.peerId(), setup.pair.now);
    for (0..100) |_| try setup.step(1);
    var snapshots: [4]t.Snapshot = undefined;
    _ = setup.client.peer_manager.snapshots(&snapshots);
    const old = snapshots[0];
    try std.testing.expectEqualStrings("first", old.identify.?.agent.?.constSlice());
    setup.server.protocols.identify.local.agent = .{};
    try setup.server.protocols.identify.local.agent.appendSlice("replacement");
    _ = try setup.pair.dial();
    for (0..100) |_| try setup.step(1);
    _ = setup.client.peer_manager.snapshots(&snapshots);
    const selected = snapshots[0];
    try std.testing.expectEqualDeep(old.peer, selected.peer);
    try std.testing.expect(!std.meta.eql(old.connection, selected.connection));
    try std.testing.expectEqualStrings("replacement", selected.identify.?.agent.?.constSlice());
    try std.testing.expectEqual(.done, setup.client.peer_manager.control.connections[selected.peer.index].identify_state);
    setup.client.peer_manager.control.identifyResults(&setup.client.peer_manager.catalog, &.{.{ .peer = old.peer, .conn = old.connection.?, .outcome = .{ .success = old.identify.? } }});
    try std.testing.expectEqualDeep(selected, setup.client.peer_manager.catalog.get(selected.peer).?);
}

test "identify local refusal retries after one second without resetting accepted Status" {
    var setup: Setup = .{};
    var options = network_core_test_support.resolvedOptions();
    options.core.protocols.identify = .{ .agent = "core", .inbound_max = 1, .outbound_max = 1 };
    try setup.initOwnersWithOptions(&.{}, options);
    defer setup.deinit();
    _ = try setup.pair.dial();
    var snapshots: [4]t.Snapshot = undefined;
    for (0..16) |_| {
        try setup.step(0);
        if (setup.client.peer_manager.snapshots(&snapshots) == 1) break;
    }
    const peer = snapshots[0].peer;
    const conn = snapshots[0].connection.?;
    try std.testing.expect(!snapshots[0].relevant);
    try setup.client.protocols.identify.start(&setup.client.protocols.router, setup.pair.client, .{ .index = 3, .generation = 99 }, conn, setup.pair.now);
    try std.testing.expect(setup.client.peer_manager.catalog.updateStatus(peer, conn, &.{}, setup.pair.now.millis()));
    setup.client.peer_manager.control.rekey(&setup.client.peer_manager.catalog, peer.index);
    _ = try setup.turn(&setup.client, .{});
    const retry = setup.pair.now.millis() + 1000;
    const schedule = &setup.client.peer_manager.control.connections[peer.index];
    try std.testing.expectEqual(retry, schedule.identify_retry_ms);
    try std.testing.expectEqual(.pending, schedule.identify_state);
    for (0..60) |_| try setup.step(0);
    try std.testing.expectEqual(.pending, schedule.identify_state);
    setup.pair.now.monotonic = time.milliseconds(retry - 1);
    try setup.step(0);
    try std.testing.expectEqual(.pending, schedule.identify_state);
    setup.pair.now.monotonic = time.milliseconds(retry);
    for (0..60) |_| try setup.step(0);
    try std.testing.expectEqual(.done, schedule.identify_state);
    try std.testing.expectEqualStrings("core", setup.client.peer_manager.catalog.get(peer).?.identify.?.agent.?.constSlice());
}

test "lazy negotiation sends the advertised application request and FIN before confirmation" {
    const rr = @import("reqresp/root.zig");
    const multistream = @import("wire/multistream.zig");
    const method = rr.Protocol.blocks_by_root_v2;
    const sink = try std.testing.allocator.alloc(u8, method.info().response_max);
    defer std.testing.allocator.free(sink);
    var setup: Setup = .{};
    try setup.initOwners(&.{});
    defer setup.deinit();
    const window = 4096;
    @import("quic/binding.zig").c.quiche_config_set_initial_max_stream_data_bidi_remote(setup.pair.server.config.ptr, window);
    _ = try setup.pair.dial();
    for (0..50) |_| try setup.step(0);
    var snapshots: [4]t.Snapshot = undefined;
    try std.testing.expectEqual(1, setup.client.peer_manager.snapshots(&snapshots));
    const peer = snapshots[0];
    var metadata = peer.identify.?;
    try std.testing.expect(metadata.protocols.contains(.{ .reqresp = method }));
    var roots: [4096]u8 = undefined;
    var random = std.Random.DefaultPrng.init(17);
    random.random().bytes(&roots);
    var expected: [5120]u8 = undefined;
    const hello = try (try multistream.Dialer.init(method.id())).initialWrite(&expected);
    const body = try rr.codec.encodeRequest(&roots, expected[hello.len..]);
    const Case = enum { credit, rejected, stopped, confirmed, unadvertised };
    for (std.enums.values(Case)) |case| {
        errdefer std.debug.print("case={s}\n", .{@tagName(case)});
        const advertised = case != .unadvertised;
        if (!advertised) {
            metadata.protocols = .{};
            metadata.protocols.insert(.{ .reqresp = .blocks_by_range_v2 });
            try std.testing.expect(setup.client.peer_manager.catalog.updateIdentify(peer.peer, peer.connection.?, &metadata));
        }
        const handle = try setup.client.sendReqRespRequest(&peer.identity, method, &roots, sink, .{}, setup.pair.now);
        _ = try setup.turn(&setup.client, .{});
        try setup.pair.pump();
        var events: [16]Engine.Event = undefined;
        const remote = for (setup.pair.events(setup.pair.server, &events)) |event| {
            if (event == .stream_opened) break event.stream_opened;
        } else return error.TestUnexpectedResult;
        var buffer: [5120]u8 = undefined;
        var output: [1]rr.ReqResp.Event = undefined;
        if (case == .rejected or case == .stopped or case == .confirmed) {
            // The peer can decide from the offer alone while the send window is full.
            if (case == .stopped) setup.pair.server.shutdown(remote, .read, 1);
            const reply = if (case == .confirmed) hello else "\x13/multistream/1.0.0\n\x03na\n";
            try std.testing.expectEqual(reply.len, try setup.pair.server.write(remote, reply, case != .confirmed));
            try setup.pair.pump();
            const result = try setup.turn(&setup.client, .{ .application = &output });
            if (case != .confirmed) {
                try std.testing.expectEqual(1, result.counts.application);
                try std.testing.expect(output[0].failed.reason == .negotiation_rejected);
                try std.testing.expectEqual(0, setup.client.protocols.reqresp.pendingCounts().outbound);
                continue;
            }
            try std.testing.expectEqual(0, result.counts.application);
            try std.testing.expectEqual(.request, setup.client.protocols.reqresp.outbound[handle.index].phase);
        }
        const first = try setup.pair.server.read(remote, &buffer);
        try std.testing.expect(!first.fin);
        try std.testing.expectEqual(if (advertised) @as(usize, window) else hello.len, first.len);
        try std.testing.expectEqualSlices(u8, expected[0..first.len], buffer[0..first.len]);
        if (advertised) {
            // Reading grants more QUIC credit. Only the confirmed case has a protocol reply.
            try setup.pair.pump();
            _ = try setup.turn(&setup.client, .{});
            try setup.pair.pump();
            const last = try setup.pair.server.read(remote, &buffer);
            try std.testing.expect(last.fin);
            try std.testing.expectEqualSlices(u8, expected[first.len .. hello.len + body.len], buffer[0..last.len]);
        }
        try std.testing.expect(setup.client.cancelRequest(handle, setup.pair.now));
        const result = try setup.turn(&setup.client, .{ .application = &output });
        try std.testing.expectEqual(1, result.counts.application);
        try std.testing.expect(output[0].failed.reason == .cancelled);
        try std.testing.expectEqual(0, setup.client.protocols.reqresp.pendingCounts().outbound);
        try std.testing.expectEqual(0, setup.client.protocols.router.negotiator.negotiatingCount());
    }
}
