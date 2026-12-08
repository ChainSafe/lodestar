const std = @import("std");
const CallTable = @import("CallTable.zig");
const Engine = @import("Engine.zig");
const enr = @import("identity/enr.zig");
const Lookup = @import("Lookup.zig");
const Maintenance = @import("Maintenance.zig");
const message = @import("wire/message.zig");
const PendingResponse = @import("PendingResponse.zig");
const test_support = @import("test_support.zig");
const RoutingTable = @import("RoutingTable.zig");
const crypto = @import("identity/crypto.zig");

const sealEntropy = test_support.sealEntropy;

test "maintenance promptly probes unverified contacts and retries failed seeds or peers at a bounded cadence" {
    const Origin = enum { seed, incoming, responsive };
    for ([_]Origin{ .seed, .incoming, .responsive }) |origin| {
        var core = try initEngine();
        defer core.deinit(std.testing.allocator);
        const remote = try record(2, 1);
        const peer = test_support.endpoint(&remote);
        switch (origin) {
            .incoming => _ = try core.routing.upsertContact(&peer, &remote),
            .seed => _ = try core.routing.addKnown(&peer, &remote),
            .responsive => _ = try core.confirmPeer(&peer, &remote, 0),
        }
        var controller: Maintenance = undefined;
        try controller.init(0, testConfig(), .dual);
        defer controller.cancel(&core);
        var out: [1280]u8 = undefined;
        const first = try start(&controller, &core, &out, 1, 10);
        try std.testing.expect(first != null);
        try std.testing.expectEqual(peer, first.?.peer);
        try std.testing.expect(controller.onFailure(&core, first.?.call.handle, 110, .expired));
        try std.testing.expectEqual(@as(?u64, null), core.routing.get(&peer.node_id).?.last_verified_ms);
        for ([_]u64{ 111, 1000, 300_109 }) |now_ms| {
            try std.testing.expect((try start(&controller, &core, &out, 3, now_ms)) == null);
        }
        const later = try start(&controller, &core, &out, 4, 300_119);
        try std.testing.expect(later != null);
        try std.testing.expectEqual(peer, later.?.peer);
        try std.testing.expectEqual(@as(usize, 1), core.routing.count());
    }
}

test "maintenance stale failure cannot erase newly verified seed liveness" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.routing.addKnown(&peer, &remote);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    const first = try start(&controller, &core, &out, 1, 10);
    try std.testing.expect(first != null);
    _ = try core.confirmPeer(&peer, &remote, 11);
    try std.testing.expect(controller.onFailure(&core, first.?.call.handle, 110, .expired));
    try std.testing.expectEqual(@as(?u64, 11), core.routing.get(&peer.node_id).?.last_verified_ms);
    try std.testing.expectEqual(@as(u64, 0), core.routing.get(&peer.node_id).?.probe_after_ms);
    try std.testing.expect(controller.pending == null);
}

test "maintenance retries a local seed failure within the attempt bound before backing off" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.routing.addKnown(&peer, &remote);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    var now_ms: u64 = 10;
    for (0..Maintenance.probe_attempts_max) |attempt| {
        const probe = (try start(&controller, &core, &out, @intCast(attempt + 1), now_ms)).?;
        try std.testing.expectEqual(peer, probe.peer);
        try std.testing.expect(controller.onFailure(&core, probe.call.handle, now_ms + 1, .local));
        try std.testing.expectEqual(attempt + 1 < Maintenance.probe_attempts_max, controller.pending != null);
        now_ms += 1 + controller.config.retry_interval_ms;
        if (controller.pending != null) try std.testing.expectEqual(@as(?u64, now_ms), controller.next_start_ms);
    }
    const deferred = core.routing.get(&peer.node_id).?;
    try std.testing.expectEqual(@as(?u64, null), deferred.last_verified_ms);
    try std.testing.expectEqual(now_ms - controller.config.retry_interval_ms + controller.config.reprobe_interval_ms, deferred.probe_after_ms);
    try std.testing.expect((try start(&controller, &core, &out, 3, 1000)) == null);
    try std.testing.expect((try start(&controller, &core, &out, 4, deferred.probe_after_ms)) != null);
}

test "a local failure defers a verified entry without a retry and keeps its liveness" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    const first = (try start(&controller, &core, &out, 1, 10)).?;
    try std.testing.expect(controller.onFailure(&core, first.call.handle, 11, .local));
    try std.testing.expect(controller.pending == null);
    const deferred = core.routing.get(&peer.node_id).?;
    try std.testing.expectEqual(@as(?u64, 0), deferred.last_verified_ms);
    try std.testing.expectEqual(11 + controller.config.reprobe_interval_ms, deferred.probe_after_ms);
    try std.testing.expect((try start(&controller, &core, &out, 2, 1000)) == null);
}

test "maintenance probes a quiet partial table on its explicit timer and does not resend a timed-out probe" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    try std.testing.expectEqual(@as(?u64, 10), controller.nextDeadlineMs(&core));
    try std.testing.expect((try controller.startNext(
        &core,
        &out,
        try message.RequestId.init(&.{1}),
        9,
        &sealEntropy(1),
    )) == null);
    const first = (try controller.startNext(
        &core,
        &out,
        try message.RequestId.init(&.{1}),
        10,
        &sealEntropy(1),
    )).?;
    try std.testing.expectEqual(peer, first.peer);
    try std.testing.expectEqual(@as(usize, 1), core.calls.count());
    var expired: [4]CallTable.Expired = undefined;
    const tick = core.expire(110, &expired);
    try std.testing.expectEqual(@as(usize, 1), tick.calls);
    try std.testing.expect(controller.onFailure(&core, expired[0].handle, 110, .expired));
    try std.testing.expectEqual(@as(usize, 1), core.routing.count());
    try std.testing.expect(core.routing.get(&peer.node_id).?.last_verified_ms == null);
    try std.testing.expect((try start(&controller, &core, &out, 3, 1000)) == null);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());

    const candidates = try std.testing.allocator.create(Lookup.Candidates);
    defer std.testing.allocator.destroy(candidates);

    var seeds: [Lookup.result_max]RoutingTable.Entry = undefined;
    const closest = core.routing.closest(&peer.node_id, &seeds);
    var lookup: Lookup = undefined;
    try lookup.init(candidates, core.localRecord().node_id, peer.node_id, closest, .dual);
    defer lookup.cancel(&core);
    const next = (try lookup.startNext(&core, &out, try .init(&.{4}), 1001, &sealEntropy(4))).?;
    try std.testing.expectEqual(peer, next.peer);
}

test "maintenance preserves unrelated failures and local send failure retains peer" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const first = (try controller.startNext(
        &core,
        &out,
        try message.RequestId.init(&.{1}),
        10,
        &sealEntropy(1),
    )).?;
    var unrelated = first.call.handle;
    unrelated.generation += 1;
    try std.testing.expect(!controller.onFailure(&core, unrelated, 11, .expired));
    try std.testing.expect(controller.onFailure(&core, first.call.handle, 11, .local));
    try std.testing.expectEqual(@as(usize, 1), core.routing.count());
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

fn testConfig() Maintenance.Config {
    return .{
        .probe_interval_ms = 10,
        .stale_after_ms = 10,
        .retry_interval_ms = 5,
    };
}

fn record(seed: u8, sequence: u64) !enr.Record {
    const key = try test_support.keyPair(seed);
    return enr.Record.initTrusted(
        &key,
        sequence,
        test_support.address4(203, seed, 1, 1, 9_000 + @as(u16, seed)),
    );
}

fn initEngine() !Engine {
    const key = try test_support.keyPair(1);
    const local_record = try record(1, 1);
    var core: Engine = undefined;
    try core.init(std.testing.allocator, key, local_record, test_support.engineConfig());
    return core;
}

test "PING hints retain the highest sequence across a fetch and coalesce equal or lower advertisements" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const original = try record(2, 1);
    const updated = try record(2, 2);
    const latest = try record(2, 3);
    const peer = test_support.endpoint(&original);
    _ = try core.confirmPeer(&peer, &original, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, .{ .probe_interval_ms = 1, .retry_interval_ms = 1, .stale_after_ms = 1000, .reprobe_interval_ms = 100 }, .ip4);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    try receivePingHint(&core, &original, 2, 1, 10);
    const first = try start(&controller, &core, &out, 1, 1);
    try std.testing.expect(first != null);
    try expectEnrFetch(&core, first.?.call.handle);
    try receivePingHint(&core, &original, 3, 2, 11);
    try receivePingHint(&core, &original, 2, 3, 12);
    const nodes: message.Message = .{ .nodes = .{ .request_id = try .init(&.{1}), .total = 1, .enrs = &.{updated.slice()} } };
    try respond(&core, &controller, &original, &nodes, 4, 20);
    try std.testing.expectEqual(@as(u64, 2), core.routing.get(&peer.node_id).?.record.sequence);
    try std.testing.expect((try start(&controller, &core, &out, 2, 100)) == null);
    const second = try start(&controller, &core, &out, 2, 101);
    try std.testing.expect(second != null);
    try expectEnrFetch(&core, second.?.call.handle);
    const latest_nodes: message.Message = .{ .nodes = .{ .request_id = try .init(&.{2}), .total = 1, .enrs = &.{latest.slice()} } };
    try respond(&core, &controller, &original, &latest_nodes, 102, 21);
    try receivePingHint(&core, &original, 3, 103, 13);
    try receivePingHint(&core, &original, 2, 104, 14);
    try std.testing.expect((try start(&controller, &core, &out, 3, 202)) == null);
    try std.testing.expectEqual(@as(u64, 3), core.routing.get(&peer.node_id).?.record.sequence);
}

test "PING refresh failures retain hints with cooldown and do not erase liveness" {
    for ([_]Maintenance.Failure{ .expired, .local }) |failure| {
        var core = try initEngine();
        defer core.deinit(std.testing.allocator);
        const original = try record(2, 1);
        const peer = test_support.endpoint(&original);
        _ = try core.confirmPeer(&peer, &original, 0);
        test_support.installSession(&core, peer, 0x55);
        var controller: Maintenance = undefined;
        try controller.init(0, .{ .probe_interval_ms = 1, .retry_interval_ms = 1, .stale_after_ms = 1000, .reprobe_interval_ms = 100 }, .ip4);
        defer controller.cancel(&core);
        var out: [1280]u8 = undefined;
        try receivePingHint(&core, &original, 2, 1, 10);
        const first = try start(&controller, &core, &out, 1, 1);
        try std.testing.expect(first != null);
        try expectEnrFetch(&core, first.?.call.handle);
        try std.testing.expect(controller.onFailure(&core, first.?.call.handle, 2, failure));
        try receivePingHint(&core, &original, 3, 3, 11);
        try std.testing.expect((try start(&controller, &core, &out, 2, 100)) == null);
        const retry = try start(&controller, &core, &out, 2, 101);
        try std.testing.expect(retry != null);
        try expectEnrFetch(&core, retry.?.call.handle);
        try std.testing.expectEqual(@as(?u64, 0), core.routing.get(&peer.node_id).?.last_verified_ms);
    }
}

test "PING hints require an existing record and the recorded endpoint" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const original = try record(2, 1);
    const peer = test_support.endpoint(&original);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .ip4);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    try receivePingHint(&core, &original, 2, 1, 10);
    try std.testing.expectEqual(@as(usize, 0), core.routing.count());
    try std.testing.expect((try start(&controller, &core, &out, 1, 1000)) == null);
    _ = try core.confirmPeer(&peer, &original, 1000);
    const key = try test_support.keyPair(2);
    const moved = try enr.Record.initTrusted(&key, 2, test_support.address4(198, 1, 2, 3, 9000));
    test_support.installSession(&core, test_support.endpoint(&moved), 0x55);
    try receivePingHint(&core, &moved, 2, 1001, 11);
    try std.testing.expect((try start(&controller, &core, &out, 2, 2000)) == null);
    try std.testing.expectEqual(peer, core.routing.get(&peer.node_id).?.peer);
    try std.testing.expectEqual(@as(u64, 1), core.routing.get(&peer.node_id).?.record.sequence);
}

fn expectEnrFetch(core: *Engine, handle: CallTable.Handle) !void {
    var scratch: message.DecodeScratch = .{};
    const request = try message.Message.decode(core.calls.requestBytes(handle).?, &scratch);
    try std.testing.expect(request == .find_node);
    try std.testing.expectEqualSlices(u16, &.{0}, request.find_node.distances);
}

fn receivePingHint(core: *Engine, remote_record: *const enr.Record, sequence: u64, now_ms: u64, seed: u8) !void {
    var remote: Engine = undefined;
    try remote.init(std.testing.allocator, try test_support.keyPair(2), remote_record.*, test_support.engineConfig());
    defer remote.deinit(std.testing.allocator);
    const peer = test_support.endpoint(core.localRecord());
    test_support.installSession(&remote, peer, 0x55);
    var packet: [1280]u8 = undefined;
    const request: message.Message = .{ .ping = .{ .request_id = try .init(&.{seed}), .enr_sequence = sequence } };
    const call = try remote.startCall(peer, core.localRecord(), &request, now_ms, &sealEntropy(seed), &packet);
    var out: [1280]u8 = undefined;
    var scratch: Engine.Scratch = .{};
    const result = try core.receive(&out, packet[0..call.packet_length], remote_record.endpoint().?, test_support.receiveArgs(now_ms, seed), &scratch);
    try std.testing.expect(result == .accepted);
    try std.testing.expect(result.accepted.event == .request);
}

test "maintenance retrieves a newer self ENR from authenticated PONG through FINDNODE zero" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old_record = try record(2, 1);
    const newer_record = try record(2, 2);
    const peer = test_support.endpoint(&old_record);
    _ = try core.confirmPeer(&peer, &old_record, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const ping_id = try message.RequestId.init(&.{1});
    _ = (try controller.startNext(&core, &out, ping_id, 10, &sealEntropy(1))).?;
    const pong = message.Message{ .pong = .{
        .request_id = ping_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &newer_record, &pong, 11, 20);
    const nodes_id = try message.RequestId.init(&.{2});
    const fetch = (try controller.startNext(&core, &out, nodes_id, 11, &sealEntropy(2))).?;
    var decode_scratch: message.DecodeScratch = .{};
    const request = try message.Message.decode(
        core.calls.requestBytes(fetch.call.handle).?,
        &decode_scratch,
    );
    try std.testing.expectEqualSlices(u16, &.{0}, request.find_node.distances);
    const raw = [_][]const u8{newer_record.slice()};
    const nodes = message.Message{ .nodes = .{ .request_id = nodes_id, .total = 1, .enrs = &raw } };
    try respond(&core, &controller, &newer_record, &nodes, 12, 21);
    try std.testing.expectEqual(@as(u64, 2), core.routing.get(&peer.node_id).?.record.sequence);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

fn observeResponse(
    core: *Engine,
    controller: *Maintenance,
    remote_record: *const enr.Record,
    response: *const message.Message,
    now_ms: u64,
    entropy_seed: u8,
) !bool {
    const remote_key = try test_support.keyPair(2);
    var remote: Engine = undefined;
    try remote.init(
        std.testing.allocator,
        remote_key,
        remote_record.*,
        test_support.engineConfig(),
    );
    defer remote.deinit(std.testing.allocator);
    const local_peer = test_support.endpoint(core.localRecord());
    test_support.installSession(&remote, local_peer, 0x55);
    var packet: [1_280]u8 = undefined;
    const length = try remote.sendResponse(
        &packet,
        local_peer,
        response,
        now_ms,
        &sealEntropy(entropy_seed),
    );
    var out: [1_280]u8 = undefined;
    var scratch: Engine.Scratch = .{};
    const outcome = try core.receive(
        &out,
        packet[0..length],
        remote_record.endpoint().?,
        test_support.receiveArgs(now_ms, entropy_seed),
        &scratch,
    );
    try std.testing.expect(outcome == .accepted);
    const consumed = controller.onEvent(core, &outcome.accepted.event, now_ms);
    if (consumed.consumed and outcome.accepted.event.response.matched.terminal) {
        try std.testing.expectEqual(remote_record.node_id, consumed.responder.?.node_id);
    } else try std.testing.expect(consumed.responder == null);
    return consumed.consumed;
}

test "maintenance ENR refresh rejects an advertised endpoint that did not authenticate" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old_record = try record(2, 1);
    const peer = test_support.endpoint(&old_record);
    const remote_key = try test_support.keyPair(2);
    const moved_record = try enr.Record.initTrusted(
        &remote_key,
        2,
        test_support.address4(198, 1, 2, 3, 9_999),
    );
    _ = try core.confirmPeer(&peer, &old_record, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const ping_id = try message.RequestId.init(&.{1});
    _ = (try controller.startNext(&core, &out, ping_id, 10, &sealEntropy(1))).?;
    const pong = message.Message{ .pong = .{
        .request_id = ping_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &old_record, &pong, 11, 20);
    const nodes_id = try message.RequestId.init(&.{2});
    _ = (try controller.startNext(&core, &out, nodes_id, 11, &sealEntropy(2))).?;
    const raw = [_][]const u8{moved_record.slice()};
    const nodes = message.Message{ .nodes = .{ .request_id = nodes_id, .total = 1, .enrs = &raw } };
    try respond(&core, &controller, &old_record, &nodes, 12, 21);
    const retained = core.routing.get(&peer.node_id).?;
    try std.testing.expectEqual(@as(u64, 1), retained.record.sequence);
    try std.testing.expectEqual(peer, retained.peer);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

test "maintenance configuration and cancellation stay bounded" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    var controller: Maintenance = undefined;
    var config = testConfig();
    config.retry_interval_ms = 0;
    try std.testing.expectError(error.InvalidConfig, controller.init(0, config, .dual));
    try controller.init(0, testConfig(), .dual);
    var out: [1280]u8 = undefined;
    _ = (try start(&controller, &core, &out, 1, 10)).?;
    try std.testing.expect((try start(&controller, &core, &out, 2, 11)) == null);
    try std.testing.expectEqual(@as(usize, 1), core.calls.count());
    controller.cancel(&core);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
    try std.testing.expect(controller.nextDeadlineMs(&core) == null);
    try std.testing.expect((try start(&controller, &core, &out, 3, 12)) == null);
    try controller.init(std.math.maxInt(u64), testConfig(), .dual);
    try std.testing.expectEqual(@as(?u64, std.math.maxInt(u64)), controller.nextDeadlineMs(&core));
}

test "maintenance preserves unrelated events and does not monopolize a busy peer" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const first_record = try record(2, 1);
    const second_record = try record(3, 1);
    const first_peer = test_support.endpoint(&first_record);
    const second_peer = test_support.endpoint(&second_record);
    _ = try core.confirmPeer(&first_peer, &first_record, 0);
    _ = try core.confirmPeer(&second_peer, &second_record, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{99}),
        .enr_sequence = 1,
    } };
    var cursor: usize = 0;
    const target = core.routing.maintenanceTarget(&cursor, 10, 10).?;
    const unrelated = try core.startCall(
        target.peer,
        &target.record,
        &request,
        1,
        &sealEntropy(99),
        &out,
    );
    try std.testing.expect((try start(&controller, &core, &out, 1, 10)) == null);
    const started = (try start(&controller, &core, &out, 2, 20)).?;
    try std.testing.expect(!std.mem.eql(u8, &target.peer.node_id, &started.peer.node_id));
    const unrelated_event = Engine.Event{ .failed = .{
        .handle = unrelated.handle,
        .peer = target.peer,
        .reason = error.SessionRequired,
    } };
    try std.testing.expect(!controller.onEvent(&core, &unrelated_event, 21).consumed);
    try std.testing.expect(core.cancelCall(unrelated.handle));
    const owned_event = Engine.Event{ .failed = .{
        .handle = started.call.handle,
        .peer = started.peer,
        .reason = error.SessionRequired,
    } };
    try std.testing.expect(controller.onEvent(&core, &owned_event, 21).consumed);
    try std.testing.expectEqual(@as(usize, 2), core.routing.count());
}

test "maintenance backs off on shared call capacity without dropping a live operation" {
    const key = try test_support.keyPair(1);
    var core: Engine = undefined;
    var config = test_support.engineConfig();
    config.call_capacity = 1;
    try core.init(std.testing.allocator, key, try record(1, 1), config);
    defer core.deinit(std.testing.allocator);
    for (2..4) |seed| {
        const remote = try record(@intCast(seed), 1);
        _ = try core.confirmPeer(&test_support.endpoint(&remote), &remote, 0);
    }
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    const remote = try record(4, 1);
    const request = message.Message{ .ping = .{ .request_id = try message.RequestId.init(&.{99}), .enr_sequence = 1 } };
    var out: [1280]u8 = undefined;
    const occupied = try core.startCall(test_support.endpoint(&remote), &remote, &request, 0, &sealEntropy(99), &out);
    try std.testing.expect((try start(&controller, &core, &out, 1, 10)) == null);
    try std.testing.expectEqual(@as(?u64, 15), controller.nextDeadlineMs(&core));
    try std.testing.expect(core.calls.endpoint(occupied.handle) != null);
    try std.testing.expect(core.cancelCall(occupied.handle));
    const active = (try start(&controller, &core, &out, 2, 15)).?;
    try std.testing.expectEqual(@as(usize, 1), core.calls.count());
    try std.testing.expect((try start(&controller, &core, &out, 3, 16)) == null);
    try std.testing.expect(controller.onFailure(&core, active.call.handle, 17, .local));
}

fn start(
    controller: *Maintenance,
    core: *Engine,
    out: []u8,
    id: u8,
    now_ms: u64,
) !?Engine.OutboundCall {
    return controller.startNext(
        core,
        out,
        try message.RequestId.init(&.{id}),
        now_ms,
        &sealEntropy(id),
    );
}

fn respond(
    core: *Engine,
    controller: *Maintenance,
    remote_record: *const enr.Record,
    response: *const message.Message,
    now_ms: u64,
    entropy_seed: u8,
) !void {
    try std.testing.expect(try observeResponse(
        core,
        controller,
        remote_record,
        response,
        now_ms,
        entropy_seed,
    ));
}

test "maintenance observes unrelated authenticated PONG without consuming the caller event" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const original = try record(2, 1);
    const updated = try record(2, 2);
    const peer = test_support.endpoint(&original);
    _ = try core.confirmPeer(&peer, &original, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const request_id = try message.RequestId.init(&.{1});
    const request = message.Message{ .ping = .{
        .request_id = request_id,
        .enr_sequence = 1,
    } };
    _ = try core.startCall(peer, &original, &request, 0, &sealEntropy(1), &out);
    const pong = message.Message{ .pong = .{
        .request_id = request_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try std.testing.expect(!try observeResponse(&core, &controller, &original, &pong, 1, 20));
    try std.testing.expectEqual(@as(?u64, 1), controller.nextDeadlineMs(&core));
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
    const fetch = (try start(&controller, &core, &out, 2, 1)).?;
    var scratch: message.DecodeScratch = .{};
    const fetch_request = try message.Message.decode(
        core.calls.requestBytes(fetch.call.handle).?,
        &scratch,
    );
    try std.testing.expectEqualSlices(u16, &.{0}, fetch_request.find_node.distances);
    const raw = [_][]const u8{updated.slice()};
    const nodes = message.Message{ .nodes = .{
        .request_id = try message.RequestId.init(&.{2}),
        .total = 1,
        .enrs = &raw,
    } };
    try respond(&core, &controller, &original, &nodes, 2, 21);
    try std.testing.expectEqual(@as(u64, 2), core.routing.get(&peer.node_id).?.record.sequence);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

test "maintenance PONG hints preserve occupied and cancelled controller state" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const bootstrap = try record(3, 1);
    const peer = test_support.endpoint(&remote);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    _ = try core.confirmPeer(&test_support.endpoint(&bootstrap), &bootstrap, 0);
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    _ = (try start(&controller, &core, &out, 1, 10)).?;
    _ = try core.confirmPeer(&peer, &remote, 0);
    const occupied = controller.pending.?.entry.peer;
    for (2..4) |id_number| {
        const id: u8 = @intCast(id_number);
        const request_id = try message.RequestId.init(&.{id});
        const request = message.Message{ .ping = .{
            .request_id = request_id,
            .enr_sequence = 1,
        } };
        _ = try core.startCall(peer, &remote, &request, 10 + id, &sealEntropy(id), &out);
        const pong = message.Message{ .pong = .{
            .request_id = request_id,
            .enr_sequence = 2,
            .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
            .recipient_port = 9_001,
        } };
        try std.testing.expect(!try observeResponse(
            &core,
            &controller,
            &remote,
            &pong,
            11 + id,
            id + 20,
        ));
        if (id == 2) {
            try std.testing.expectEqual(occupied, controller.pending.?.entry.peer);
            controller.cancel(&core);
        } else {
            try std.testing.expect(controller.pending == null);
            try std.testing.expect(controller.nextDeadlineMs(&core) == null);
        }
    }
}

test "maintenance ignores unrelated PONG hints from an unconfirmed endpoint" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const original = try record(2, 1);
    const original_peer = test_support.endpoint(&original);
    const key = try test_support.keyPair(2);
    const moved = try enr.Record.initTrusted(&key, 2, test_support.address4(198, 1, 2, 3, 9_999));
    const moved_peer = test_support.endpoint(&moved);
    _ = try core.confirmPeer(&original_peer, &original, 0);
    test_support.installSession(&core, moved_peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const request_id = try message.RequestId.init(&.{1});
    const request = message.Message{ .ping = .{
        .request_id = request_id,
        .enr_sequence = 1,
    } };
    _ = try core.startCall(moved_peer, &moved, &request, 0, &sealEntropy(1), &out);
    const pong = message.Message{ .pong = .{
        .request_id = request_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try std.testing.expect(!try observeResponse(&core, &controller, &moved, &pong, 1, 20));
    try std.testing.expectEqual(@as(?u64, 10), controller.nextDeadlineMs(&core));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(original_peer, core.routing.get(&original.node_id).?.peer);
}

test "maintenance abandons an unstarted probe that becomes busy after capacity backoff" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    var out: [1_280]u8 = undefined;
    var occupied: [4]CallTable.Handle = undefined;
    for (&occupied, 4..) |*handle, seed_number| {
        const seed: u8 = @intCast(seed_number);
        const remote = try record(seed, 1);
        const request = message.Message{ .ping = .{
            .request_id = try message.RequestId.init(&.{seed}),
            .enr_sequence = 1,
        } };
        const call = try core.startCall(
            test_support.endpoint(&remote),
            &remote,
            &request,
            0,
            &sealEntropy(seed),
            &out,
        );
        handle.* = call.handle;
    }
    const seeds = [_]enr.Record{ try record(2, 1), try record(3, 1) };
    var controller: Maintenance = undefined;
    for (&seeds) |*seed| _ = try core.confirmPeer(&test_support.endpoint(seed), seed, 0);
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var cursor: usize = 0;
    const first = core.routing.maintenanceTarget(&cursor, 10, 10).?;
    try std.testing.expect((try start(&controller, &core, &out, 1, 10)) == null);
    try std.testing.expectEqual(first.peer.node_id, controller.pending.?.entry.peer.node_id);
    try std.testing.expect(controller.pending.?.handle == null);
    for (occupied) |handle| try std.testing.expect(core.cancelCall(handle));
    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{99}),
        .enr_sequence = 1,
    } };
    const caller = try core.startCall(
        first.peer,
        &first.record,
        &request,
        11,
        &sealEntropy(99),
        &out,
    );
    defer _ = core.cancelCall(caller.handle);
    const next = try start(&controller, &core, &out, 2, 15);
    try std.testing.expect(next != null);
    try std.testing.expect(!std.mem.eql(u8, &first.peer.node_id, &next.?.peer.node_id));
    try std.testing.expect(core.isPeerBusy(&first.peer.node_id));
    try std.testing.expectEqual(@as(usize, 2), core.calls.count());
}

test "maintenance defers an unstarted ENR hint when a caller reuses the peer" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const request_id = try message.RequestId.init(&.{1});
    var request = message.Message{ .ping = .{
        .request_id = request_id,
        .enr_sequence = 1,
    } };
    _ = try core.startCall(peer, &remote, &request, 0, &sealEntropy(1), &out);
    const pong = message.Message{ .pong = .{
        .request_id = request_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try std.testing.expect(!try observeResponse(&core, &controller, &remote, &pong, 1, 20));
    try std.testing.expect(controller.pending.?.kind == .enr);
    request.ping.request_id = try message.RequestId.init(&.{99});
    const caller = try core.startCall(peer, &remote, &request, 1, &sealEntropy(99), &out);
    defer _ = core.cancelCall(caller.handle);
    try std.testing.expect((try start(&controller, &core, &out, 2, 1)) == null);
    try std.testing.expect(controller.pending == null);
    try std.testing.expect(core.isPeerBusy(&peer.node_id));
    try std.testing.expectEqual(@as(usize, 1), core.calls.count());
    try std.testing.expect(core.cancelCall(caller.handle));
    const deferred = try start(&controller, &core, &out, 3, 2);
    try std.testing.expect(deferred != null);
    try expectEnrFetch(&core, deferred.?.call.handle);
}

test "observation incoming-only table cannot establish a quorum even after ping-back verification" {
    const Votes = @import("AddressVotes.zig");
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    // Synthetic IDs spread the fixture across buckets; this makes no claim about ID grinding cost.
    for (0..Votes.quorum) |i| {
        var id = core.localRecord().node_id;
        id[i / 8] ^= @as(u8, 0x80) >> @as(u3, @intCast(i % 8));
        const remote = test_support.fakeRecord(id, test_support.address4(203, @intCast(i + 1), 1, 1, 9000), 1);
        const peer = test_support.endpoint(&remote);
        _ = try core.routing.upsertContact(&peer, &remote);
        _ = try core.confirmPeer(&peer, &remote, 0);
    }
    try std.testing.expectEqual(@as(usize, Votes.quorum), core.routing.count());
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .ip4);
    controller.observations = &votes;
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    for (1..2 * Votes.quorum + 1) |i| {
        const now_ms = i * Votes.probe_interval_ms;
        if (try start(&controller, &core, &out, @intCast(i), now_ms)) |call| {
            const pong: message.Pong = .{ .request_id = try .init(&.{1}), .enr_sequence = 1, .recipient_ip = .{ .ip4 = .{ 203, 200, 1, 1 } }, .recipient_port = 9000 };
            try std.testing.expect(votes.observe(&call.peer, call.call.handle, &pong, now_ms) == null);
            try std.testing.expect(controller.onFailure(&core, call.call.handle, now_ms, .local));
        }
    }
    try std.testing.expectEqual(@as(usize, 0), votes.count(0, 20_000));
}

test "observation entropy starts select different routing slots rather than a fixed low slot" {
    const Votes = @import("AddressVotes.zig");
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remotes = [_]enr.Record{ try record(2, 1), try record(3, 1) };
    for (&remotes) |*remote| _ = try core.confirmPeer(&test_support.endpoint(remote), remote, 0);
    for (&remotes, 0..) |*remote, i| {
        const slot = outer: for (core.routing.counts, 0..) |count, bucket| {
            for (0..count) |position| {
                const slot = bucket * RoutingTable.bucket_size + position;
                if (std.mem.eql(u8, &core.routing.entries[slot].peer.node_id, &remote.node_id)) break :outer slot;
            }
        } else unreachable;
        var entropy = sealEntropy(@intCast(i + 1));
        std.mem.writeInt(u64, entropy.masking_iv[0..8], @intCast(slot), .little);
        var votes: Votes = .{};
        votes.init(.{ .{ .enabled = true }, .{} });
        var controller: Maintenance = undefined;
        try controller.init(0, .{}, .ip4);
        controller.observations = &votes;
        defer controller.cancel(&core);
        var out: [1280]u8 = undefined;
        const selected = try controller.startNext(&core, &out, try .init(&.{1}), 1000, &entropy);
        try std.testing.expect(selected != null);
        try std.testing.expectEqual(remote.node_id, selected.?.peer.node_id);
    }
}

test "observation probes bypass fresh liveness, alternate families, and never punish a healthy endpoint" {
    const Votes = @import("AddressVotes.zig");
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const key = try test_support.keyPair(2);
    const public_key = crypto.compressedPublicKey(&key);
    const ip4 = [_]u8{ 203, 2, 1, 1 };
    const ip6 = [_]u8{ 0x20, 1, 0xd, 0xb8 } ++ @as([11]u8, @splat(0)) ++ .{1};
    const remote = try enr.Record.initFieldsTrusted(&key, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &ip4 } },
        .{ .key = "ip6", .value = .{ .bytes = &ip6 } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9000 } },
        .{ .key = "udp6", .value = .{ .uint = 9001 } },
    });
    const primary = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&primary, &remote, 0);
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .dual);
    controller.observations = &votes;
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    const first = (try start(&controller, &core, &out, 1, 1000)).?;
    try std.testing.expect(first.peer.address == .ip4);
    try std.testing.expect(controller.onFailure(&core, first.call.handle, 1001, .expired));
    _ = try core.confirmPeer(&primary, &remote, 1002);
    try std.testing.expect((try start(&controller, &core, &out, 2, 1999)) == null);
    const second = (try start(&controller, &core, &out, 2, 2001)).?;
    try std.testing.expect(second.peer.address == .ip6);
    try std.testing.expectEqual(@as(u16, 9001), second.peer.address.port());
    try std.testing.expect(controller.onFailure(&core, second.call.handle, 2100, .expired));
    try std.testing.expectEqual(@as(?u64, 1002), core.routing.get(&primary.node_id).?.last_verified_ms);
    try std.testing.expectEqual(primary, core.routing.get(&primary.node_id).?.peer);
    try std.testing.expect((try start(&controller, &core, &out, 3, 4000)) == null);
    _ = try core.confirmPeer(&primary, &remote, Votes.lifetime_ms);
    const refreshed = (try start(&controller, &core, &out, 4, Votes.lifetime_ms + 1000)).?;
    try std.testing.expect(refreshed.peer.address == .ip4);
    try std.testing.expect(controller.onFailure(&core, refreshed.call.handle, Votes.lifetime_ms + 1001, .local));
    try std.testing.expect(votes.canProbe(&primary, Votes.lifetime_ms + 1001));
}

test "observation family rotation survives intervening routing probes" {
    const Votes = @import("AddressVotes.zig");
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const ip6 = [_]u8{ 0x20, 1, 0xd, 0xb8 } ++ @as([11]u8, @splat(0)) ++ .{1};
    const key = try test_support.keyPair(2);
    const public_key = crypto.compressedPublicKey(&key);
    const remote = try enr.Record.initFieldsTrusted(&key, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 203, 2, 1, 1 } } },
        .{ .key = "ip6", .value = .{ .bytes = &ip6 } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9000 } },
    });
    _ = try core.confirmPeer(&test_support.endpoint(&remote), &remote, 1000);
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
    var controller: Maintenance = undefined;
    try controller.init(0, .{ .stale_after_ms = 1, .probe_interval_ms = 1, .retry_interval_ms = 1, .reprobe_interval_ms = 1 }, .dual);
    controller.observations = &votes;
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    const first = (try start(&controller, &core, &out, 1, 1000)).?;
    try std.testing.expect(first.peer.address == .ip4);
    try std.testing.expect(controller.onFailure(&core, first.call.handle, 1001, .local));
    for (0..3) |i| {
        const now: u64 = 1100 + 100 * i;
        const routing = (try start(&controller, &core, &out, @intCast(2 + i), now)).?;
        try std.testing.expect(routing.peer.address == .ip4);
        try std.testing.expect(controller.onFailure(&core, routing.call.handle, now + 1, .local));
    }
    const ipv6 = (try start(&controller, &core, &out, 5, 2000)).?;
    try std.testing.expect(ipv6.peer.address == .ip6);
}

test "maintenance replaces a silent incumbent that moves before first expiry" {
    try expectReplacementEndpointMove(false);
}

test "maintenance replaces a silent incumbent that moves before second expiry" {
    try expectReplacementEndpointMove(true);
}

fn expectReplacementEndpointMove(retry_first: bool) !void {
    const Pair = @import("transport_test_support.zig").Pair;
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1, true);
    defer pair.deinit();
    try pair.fillBucket();
    const core = &pair.transport_a.engine;
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .ip4);
    defer controller.cancel(core);
    var out: [1_280]u8 = undefined;
    const first = (try start(&controller, core, &out, 1, 0)).?;
    try std.testing.expectEqual(test_support.endpoint(&pair.record_b), first.peer);
    try std.testing.expect(controller.pending.?.origin == .replacement);
    var expired: [4]CallTable.Expired = undefined;
    var expiry_ms: u64 = 1;
    if (retry_first) {
        try std.testing.expectEqual(@as(usize, 1), core.expire(expiry_ms, &expired).calls);
        try std.testing.expect(controller.onFailure(core, expired[0].handle, expiry_ms, .expired));
        try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&core.routing));
        const retry_ms = controller.next_start_ms.?;
        const retry = (try start(&controller, core, &out, 2, retry_ms)).?;
        try std.testing.expectEqual(first.peer, retry.peer);
        expiry_ms = retry_ms + 1;
    }

    // A newer authenticated inbound contact changes the endpoint and clears liveness.
    const key = try test_support.keyPair(0x22);
    var moved_address = first.peer.address;
    moved_address.ip4.port = 9_003;
    const moved = try enr.Record.initTrusted(&key, 2, moved_address);
    const moved_peer = test_support.endpoint(&moved);
    try std.testing.expect(!first.peer.eql(&moved_peer));
    try std.testing.expectEqual(RoutingTable.PutResult.updated, try core.routing.upsertContact(&moved_peer, &moved));
    try std.testing.expectEqual(moved_peer, core.routing.get(&moved.node_id).?.peer);
    try std.testing.expectEqual(@as(?u64, null), core.routing.get(&moved.node_id).?.last_verified_ms);
    try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&core.routing));
    try std.testing.expectEqual(first.peer, controller.pending.?.entry.peer);

    var probes: u8 = if (retry_first) 2 else 1;
    for (0..Maintenance.probe_attempts_max + 1) |_| {
        try std.testing.expectEqual(@as(usize, 1), core.expire(expiry_ms, &expired).calls);
        try std.testing.expect(controller.onFailure(core, expired[0].handle, expiry_ms, .expired));
        if (controller.pending == null) break;
        try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&core.routing));
        const retry_ms = controller.next_start_ms.?;
        const retry = (try start(&controller, core, &out, 3 + probes, retry_ms)).?;
        try std.testing.expectEqual(moved_peer, retry.peer);
        probes += 1;
        expiry_ms = retry_ms + 1;
    }
    try std.testing.expectEqual(Maintenance.probe_attempts_max + 1, probes);
    try std.testing.expect(!core.routing.contains(&moved.node_id));
    try std.testing.expect(core.routing.contains(&pair.candidate_id));
    try std.testing.expectEqual(RoutingTable.bucket_size, core.routing.count());
    try std.testing.expectEqual(@as(usize, 0), test_support.pendingCount(&core.routing));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

test "a peer that moves on every probe and never answers is unresponsive within two probes" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const key = try test_support.keyPair(2);
    var remote = try record(2, 1);
    _ = try core.confirmPeer(&test_support.endpoint(&remote), &remote, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 10;
    var probes: u8 = 0;
    for (0..2 * Maintenance.probe_attempts_max) |_| {
        const probe = (try start(&controller, &core, &out, probes + 1, now_ms)) orelse break;
        probes += 1;
        try std.testing.expectEqual(test_support.endpoint(&remote), probe.peer);
        remote = try enr.Record.initTrusted(&key, remote.sequence + 1, test_support.address4(203, 2, 1, 1, 9_100 + @as(u16, probes)));
        _ = try core.routing.upsertContact(&test_support.endpoint(&remote), &remote);
        try std.testing.expectEqual(@as(?u64, null), core.routing.get(&remote.node_id).?.last_verified_ms);
        try std.testing.expect(controller.onFailure(&core, probe.call.handle, now_ms + 100, .expired));
        now_ms = controller.next_start_ms.?;
    }
    try std.testing.expectEqual(@as(u8, 2), probes);
    const failed = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(@as(?u64, null), failed.last_verified_ms);
    try std.testing.expectEqual(now_ms + controller.config.reprobe_interval_ms, failed.probe_after_ms);
    remote = try enr.Record.initTrusted(&key, remote.sequence + 1, test_support.address4(203, 2, 1, 1, 9_200));
    _ = try core.routing.upsertContact(&test_support.endpoint(&remote), &remote);
    try std.testing.expectEqual(failed.probe_after_ms, core.routing.get(&remote.node_id).?.probe_after_ms);
    try std.testing.expect((try start(&controller, &core, &out, 9, now_ms + 1_000)) == null);
}

test "a peer that moves during a probe and answers at its new endpoint stays verified" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    _ = try core.confirmPeer(&test_support.endpoint(&old), &old, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const first = (try start(&controller, &core, &out, 1, 10)).?;
    const moved = try enr.Record.initTrusted(&try test_support.keyPair(2), 2, test_support.address4(203, 2, 1, 1, 9_100));
    const moved_peer = test_support.endpoint(&moved);
    _ = try core.routing.upsertContact(&moved_peer, &moved);
    test_support.installSession(&core, moved_peer, 0x55);
    try std.testing.expect(controller.onFailure(&core, first.call.handle, 110, .expired));
    try std.testing.expectEqual(@as(?u64, 110 + testConfig().retry_interval_ms), controller.next_start_ms);
    const ping_id = try message.RequestId.init(&.{2});
    const retry = (try controller.startNext(&core, &out, ping_id, 115, &sealEntropy(2))).?;
    try std.testing.expectEqual(moved_peer, retry.peer);
    const pong = message.Message{ .pong = .{
        .request_id = ping_id,
        .enr_sequence = 2,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &moved, &pong, 116, 20);
    const kept = core.routing.get(&moved.node_id).?;
    try std.testing.expectEqual(moved_peer, kept.peer);
    try std.testing.expectEqual(@as(?u64, 116), kept.last_verified_ms);
    try std.testing.expect(controller.pending == null);
}

test "a peer that moves away and back during a probe still earns one more attempt" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const home = try record(2, 1);
    const home_peer = test_support.endpoint(&home);
    _ = try core.confirmPeer(&home_peer, &home, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 10;
    var probes: u8 = 0;
    for (0..2 * Maintenance.probe_attempts_max) |_| {
        const probe = (try start(&controller, &core, &out, probes + 1, now_ms)) orelse break;
        probes += 1;
        try std.testing.expectEqual(home_peer, probe.peer);
        if (probes == 1) {
            const away = try enr.Record.initTrusted(&try test_support.keyPair(2), 2, test_support.address4(203, 2, 1, 1, 9_100));
            _ = try core.routing.upsertContact(&test_support.endpoint(&away), &away);
            const back = try record(2, 3);
            _ = try core.routing.upsertContact(&home_peer, &back);
            try std.testing.expectEqual(home_peer, core.routing.get(&home.node_id).?.peer);
            try std.testing.expectEqual(@as(?u64, null), core.routing.get(&home.node_id).?.last_verified_ms);
        }
        try std.testing.expect(controller.onFailure(&core, probe.call.handle, now_ms + 100, .expired));
        now_ms = controller.next_start_ms.?;
    }
    try std.testing.expectEqual(@as(u8, 2), probes);
    try std.testing.expectEqual(now_ms + controller.config.reprobe_interval_ms, core.routing.get(&home.node_id).?.probe_after_ms);
}

fn dualRecord(sequence: u64) !enr.Record {
    const key = try test_support.keyPair(2);
    const public_key = crypto.compressedPublicKey(&key);
    return enr.Record.initFieldsTrusted(&key, sequence, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 203, 2, 1, 1 } } },
        .{ .key = "ip6", .value = .{ .bytes = &(.{ 0x26, 6, 0x47, 0 } ++ @as([11]u8, @splat(0)) ++ .{2}) } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9_002 } },
        .{ .key = "udp6", .value = .{ .uint = 9_003 } },
    });
}

test "a silent dual-stack peer cannot keep or regain liveness by sending requests from its other address" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try dualRecord(1);
    const stored = test_support.endpoint(&remote);
    var other = stored;
    other.address = remote.endpointFor(.ip6).?;
    _ = try core.confirmPeer(&stored, &remote, 0);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 10;
    var probes: u8 = 0;
    for (0..2 * Maintenance.probe_attempts_max) |_| {
        const probe = (try start(&controller, &core, &out, probes + 1, now_ms)) orelse break;
        probes += 1;
        try std.testing.expectEqual(stored, probe.peer);
        _ = try core.routing.upsertContact(&other, &remote);
        try std.testing.expectEqual(@as(?u64, 0), core.routing.get(&remote.node_id).?.last_verified_ms);
        try std.testing.expect(controller.onFailure(&core, probe.call.handle, now_ms + 100, .expired));
        now_ms = controller.next_start_ms.?;
    }
    try std.testing.expectEqual(@as(u8, 1), probes);
    const failed = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(stored, failed.peer);
    try std.testing.expectEqual(@as(?u64, null), failed.last_verified_ms);
    try std.testing.expectEqual(now_ms + controller.config.reprobe_interval_ms, failed.probe_after_ms);

    _ = try core.routing.upsertContact(&other, &remote);
    const moved = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(other, moved.peer);
    try std.testing.expectEqual(@as(?u64, null), moved.last_verified_ms);
    try std.testing.expectEqual(failed.probe_after_ms, moved.probe_after_ms);
    try std.testing.expect((try start(&controller, &core, &out, 9, now_ms + 1_000)) == null);

    now_ms = failed.probe_after_ms;
    probes = 0;
    var target = other;
    var away = stored;
    for (0..2 * Maintenance.probe_attempts_max) |_| {
        const probe = (try start(&controller, &core, &out, probes + 10, now_ms)) orelse break;
        probes += 1;
        try std.testing.expectEqual(target, probe.peer);
        std.mem.swap(@TypeOf(target), &target, &away);
        _ = try core.routing.upsertContact(&target, &remote);
        try std.testing.expect(controller.onFailure(&core, probe.call.handle, now_ms + 100, .expired));
        now_ms = controller.next_start_ms.?;
    }
    try std.testing.expectEqual(@as(u8, 2), probes);
    const silent = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(@as(?u64, null), silent.last_verified_ms);
    try std.testing.expectEqual(now_ms + controller.config.reprobe_interval_ms, silent.probe_after_ms);
}

test "a dual-stack peer whose verified endpoint died is verified at its other endpoint once probed there" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try dualRecord(1);
    const alive = test_support.endpoint(&remote);
    var dead = alive;
    dead.address = remote.endpointFor(.ip6).?;
    _ = try core.confirmPeer(&dead, &remote, 0);
    test_support.installSession(&core, alive, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, .{ .probe_interval_ms = 10, .stale_after_ms = 10, .retry_interval_ms = 5, .reprobe_interval_ms = 1_000 }, .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const stale = (try start(&controller, &core, &out, 1, 10)).?;
    try std.testing.expectEqual(dead, stale.peer);
    _ = try core.routing.upsertContact(&alive, &remote);
    try std.testing.expectEqual(dead, core.routing.get(&remote.node_id).?.peer);
    try std.testing.expect(controller.onFailure(&core, stale.call.handle, 110, .expired));
    const lost = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(dead, lost.peer);
    try std.testing.expectEqual(@as(?u64, null), lost.last_verified_ms);

    _ = try core.routing.upsertContact(&alive, &remote);
    try std.testing.expectEqual(alive, core.routing.get(&remote.node_id).?.peer);
    try std.testing.expect((try start(&controller, &core, &out, 8, lost.probe_after_ms - 100)) == null);
    const ping_id = try message.RequestId.init(&.{9});
    const probe = (try controller.startNext(&core, &out, ping_id, lost.probe_after_ms, &sealEntropy(9))).?;
    try std.testing.expectEqual(alive, probe.peer);
    const pong = message.Message{ .pong = .{
        .request_id = ping_id,
        .enr_sequence = 1,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &remote, &pong, lost.probe_after_ms + 1, 20);
    const back = core.routing.get(&remote.node_id).?;
    try std.testing.expectEqual(alive, back.peer);
    try std.testing.expectEqual(@as(?u64, lost.probe_after_ms + 1), back.last_verified_ms);
}

test "maintenance replaces an expired incumbent but preserves later authenticated liveness" {
    const Pair = @import("transport_test_support.zig").Pair;
    for ([_]bool{ false, true }) |authenticated_later| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1, true);
        defer pair.deinit();
        try pair.fillBucket();
        var controller: Maintenance = undefined;
        try controller.init(0, .{}, .ip4);
        defer controller.cancel(&pair.transport_a.engine);
        var out: [1_280]u8 = undefined;
        const started = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{1}), 0, &test_support.sealEntropy(10))).?;
        if (authenticated_later) _ = try pair.transport_a.engine.confirmPeer(&started.peer, &pair.record_b, std.math.maxInt(u64));
        var expired: [4]CallTable.Expired = undefined;
        const result = pair.transport_a.engine.expire(1, &expired);
        try std.testing.expectEqual(@as(usize, 1), result.calls);
        try std.testing.expect(controller.onFailure(&pair.transport_a.engine, expired[0].handle, 1, .expired));
        if (!authenticated_later) {
            try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&pair.transport_a.engine.routing));
            const retry_ms = controller.next_start_ms.?;
            const retried = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{2}), retry_ms, &test_support.sealEntropy(11))).?;
            try std.testing.expect(started.peer.eql(&retried.peer));
            const retried_expiry = pair.transport_a.engine.expire(retry_ms + 1, &expired);
            try std.testing.expectEqual(@as(usize, 1), retried_expiry.calls);
            try std.testing.expect(controller.onFailure(&pair.transport_a.engine, expired[0].handle, retry_ms + 1, .expired));
        }
        try std.testing.expectEqual(@as(usize, 0), test_support.pendingCount(&pair.transport_a.engine.routing));
        try std.testing.expectEqual(authenticated_later, pair.transport_a.engine.routing.contains(&pair.record_b.node_id));
        try std.testing.expectEqual(!authenticated_later, pair.transport_a.engine.routing.contains(&pair.candidate_id));
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
    }
}

test "maintenance keeps its PING interval while other responses refresh liveness" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    const peer = test_support.endpoint(&remote);
    _ = try core.confirmPeer(&peer, &remote, 0);
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, .{ .probe_interval_ms = 1, .retry_interval_ms = 1, .stale_after_ms = 100, .reprobe_interval_ms = 100 }, .ip4);
    defer controller.cancel(&core);
    var out: [1280]u8 = undefined;
    _ = try core.confirmPeer(&peer, &remote, 90);
    try std.testing.expect((try start(&controller, &core, &out, 1, 99)) == null);
    try std.testing.expect((try start(&controller, &core, &out, 2, 100)) != null);
    const pong: message.Message = .{ .pong = .{
        .request_id = try .init(&.{2}),
        .enr_sequence = 1,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &remote, &pong, 101, 20);
    _ = try core.confirmPeer(&peer, &remote, 190);
    try std.testing.expect((try start(&controller, &core, &out, 3, 199)) == null);
    try std.testing.expect((try start(&controller, &core, &out, 4, 200)) != null);
}

const Swarm = struct {
    const size = 4;
    const step_ms = 100;
    const lookup_interval_ms = 30_000;

    const Node = struct {
        record: enr.Record,
        core: Engine,
        maintenance: Maintenance,
        lookup: ?Lookup,
        lookup_due_ms: u64,
        candidates: Lookup.Candidates,
        scratch: Engine.Scratch,
        response: PendingResponse,
    };
    const Datagram = struct { from: usize, to: usize, length: u16, bytes: [1_280]u8 };

    nodes: [size]Node,
    initialized: usize,
    queue: [256]Datagram,
    queued: usize,
    prng: std.Random.DefaultPrng,
    now_ms: u64,

    fn init(self: *Swarm) !void {
        self.initialized = 0;
        self.queued = 0;
        self.prng = .init(0x5eed);
        self.now_ms = 0;
        errdefer self.deinit();
        for (&self.nodes, 1..) |*node, seed| {
            node.record = try record(@intCast(seed), 1);
            try node.core.init(std.testing.allocator, try test_support.keyPair(@intCast(seed)), node.record, .{});
            self.initialized += 1;
            try node.maintenance.init(0, .{}, .ip4);
            node.lookup = null;
            node.lookup_due_ms = 0;
            node.scratch = .{};
            node.response = .{};
        }
        for (&self.nodes) |*node| for (&self.nodes) |*other| {
            if (node == other) continue;
            try std.testing.expect(try node.core.routing.addKnown(&test_support.endpoint(&other.record), &other.record));
        };
    }

    fn deinit(self: *Swarm) void {
        for (self.nodes[0..self.initialized]) |*node| node.core.deinit(std.testing.allocator);
    }

    fn raiseSequence(self: *Swarm, index: usize, sequence: u64) !void {
        const node = &self.nodes[index];
        node.record = try record(@intCast(index + 1), sequence);
        try node.core.updateLocalRecord(&node.record);
    }

    fn run(self: *Swarm, until_ms: u64) !void {
        std.debug.assert(until_ms <= 3_600_000);
        while (self.now_ms < until_ms) : (self.now_ms += step_ms) {
            for (0..size) |index| try self.start(index);
            try self.deliver();
        }
    }

    fn start(self: *Swarm, index: usize) !void {
        const node = &self.nodes[index];
        var expired: [64]CallTable.Expired = undefined;
        for (expired[0..node.core.expire(self.now_ms, &expired).calls]) |call| {
            const owned = if (node.lookup) |*lookup| lookup.onFailure(&node.core, call.handle) else false;
            if (!owned) _ = node.maintenance.onFailure(&node.core, call.handle, self.now_ms, .expired);
        }
        if (node.maintenance.nextDeadlineMs(&node.core)) |deadline| if (self.now_ms >= deadline) {
            const call = try node.maintenance.startNext(&node.core, &self.queue[self.queued].bytes, self.requestId(), self.now_ms, &self.entropy(Engine.StartEntropy));
            if (call) |started| self.sent(index, started);
        };
        if (node.lookup == null and self.now_ms >= node.lookup_due_ms) {
            node.lookup_due_ms = self.now_ms + lookup_interval_ms;
            var target: [32]u8 = undefined;
            self.prng.random().bytes(&target);
            var seeds: [Lookup.result_max]RoutingTable.Entry = undefined;
            node.lookup = @as(Lookup, undefined);
            try node.lookup.?.init(&node.candidates, node.record.node_id, target, node.core.routing.closest(&target, &seeds), .ip4);
        }
        if (node.lookup) |*lookup| {
            for (0..Lookup.parallelism) |_| {
                const call = try lookup.startNext(&node.core, &self.queue[self.queued].bytes, self.requestId(), self.now_ms, &self.entropy(Engine.StartEntropy)) orelse break;
                self.sent(index, call);
            }
            if (lookup.isFinished()) node.lookup = null;
        }
    }

    fn deliver(self: *Swarm) !void {
        var next: usize = 0;
        while (next < self.queued) : (next += 1) {
            const datagram = &self.queue[next];
            const node = &self.nodes[datagram.to];
            const from = self.nodes[datagram.from].record.endpoint().?;
            var out: [1_280]u8 = undefined;
            const outcome = try node.core.receive(&out, datagram.bytes[0..datagram.length], from, .{
                .now_ms = self.now_ms,
                .entropy = self.entropy(Engine.ReceiveEntropy),
            }, &node.scratch);
            const accepted = switch (outcome) {
                .accepted => |accepted| accepted,
                .rejected => continue,
            };
            if (accepted.packet_length > 0) self.reply(datagram, out[0..accepted.packet_length]);
            switch (accepted.event) {
                .none => {},
                .request => |*request| {
                    try node.core.prepareStandardResponse(request, &node.response);
                    for (0..16) |_| {
                        const length = try node.core.encodeNextStandardResponse(&out, &node.response, self.now_ms, &self.entropy(Engine.StartEntropy)) orelse break;
                        self.reply(datagram, out[0..length]);
                    }
                },
                .response, .failed => {
                    var consumption: Engine.Event.Consumption = .{};
                    if (node.lookup) |*lookup| consumption = try lookup.onEvent(&node.core, &accepted.event, self.now_ms);
                    if (!consumption.consumed) _ = node.maintenance.onEvent(&node.core, &accepted.event, self.now_ms);
                },
            }
        }
        self.queued = 0;
    }

    fn sent(self: *Swarm, from: usize, call: Engine.OutboundCall) void {
        const to = for (&self.nodes, 0..) |*node, index| {
            if (node.record.endpoint().?.eql(call.peer.address)) break index;
        } else unreachable;
        self.queue[self.queued].from = from;
        self.queue[self.queued].to = to;
        self.queue[self.queued].length = call.call.packet_length;
        self.queued += 1;
    }

    fn reply(self: *Swarm, request: *const Datagram, bytes: []const u8) void {
        const datagram = &self.queue[self.queued];
        datagram.* = .{ .from = request.to, .to = request.from, .length = @intCast(bytes.len), .bytes = undefined };
        @memcpy(datagram.bytes[0..bytes.len], bytes);
        self.queued += 1;
    }

    fn requestId(self: *Swarm) message.RequestId {
        var bytes: [8]u8 = undefined;
        self.prng.random().bytes(&bytes);
        return message.RequestId.init(&bytes) catch unreachable;
    }

    fn entropy(self: *Swarm, comptime T: type) T {
        var value: T = undefined;
        self.prng.random().bytes(std.mem.asBytes(&value));
        return value;
    }
};

test "peers obtain a raised ENR sequence while lookups keep every routing entry verified" {
    const swarm = try std.testing.allocator.create(Swarm);
    defer std.testing.allocator.destroy(swarm);
    try swarm.init();
    defer swarm.deinit();
    const raised_ms = 60_000;
    try swarm.run(raised_ms);
    for (&swarm.nodes) |*node| try std.testing.expectEqual(@as(usize, Swarm.size - 1), node.core.routing.count());
    try swarm.raiseSequence(0, 2);
    const settle_ms = 10_000;
    try swarm.run(raised_ms + (Maintenance.Config{}).stale_after_ms + settle_ms);
    for (swarm.nodes[1..]) |*node| {
        const entry = node.core.routing.get(&swarm.nodes[0].record.node_id).?;
        try std.testing.expect(swarm.now_ms - entry.last_verified_ms.? < Swarm.lookup_interval_ms + 2_000);
        try std.testing.expectEqual(@as(u64, 2), entry.record.sequence);
    }
}

test "a PONG to a probe in flight does not bring back an entry its newer record superseded" {
    for ([_]u64{ 1, 2 }) |advertised_sequence| {
        var core = try initEngine();
        defer core.deinit(std.testing.allocator);
        const key = try test_support.keyPair(2);
        const old = try record(2, 1);
        const old_peer = test_support.endpoint(&old);
        const local_peer = test_support.endpoint(core.localRecord());
        try std.testing.expectEqual(RoutingTable.PutResult.inserted, try core.routing.upsertContact(&old_peer, &old));
        for (1..RoutingTable.bucket_subnet_limit + 1) |salt| {
            var id = old.node_id;
            id[31] ^= @intCast(salt);
            const address = test_support.address4(198, 51, 100, @intCast(salt), 9_000);
            _ = try core.routing.upsertVerified(&.{ .node_id = id, .address = address }, &test_support.fakeRecord(id, address, 1), 10, .outgoing);
        }
        test_support.installSession(&core, old_peer, 0x55);

        var controller: Maintenance = undefined;
        try controller.init(0, .{ .probe_interval_ms = 10, .stale_after_ms = 100_000, .retry_interval_ms = 5 }, .dual);
        defer controller.cancel(&core);
        var out: [1_280]u8 = undefined;
        const ping_id = try message.RequestId.init(&.{1});
        const probe = (try controller.startNext(&core, &out, ping_id, 10, &sealEntropy(1))).?;
        try std.testing.expectEqual(old_peer, probe.peer);

        const new_address = test_support.address4(198, 51, 100, 9, 9_500);
        const moved = try enr.Record.initTrusted(&key, 2, new_address);
        var remote: Engine = undefined;
        try remote.init(std.testing.allocator, key, moved, test_support.engineConfig());
        defer remote.deinit(std.testing.allocator);
        var to_core: [1_280]u8 = undefined;
        var to_remote: [1_280]u8 = undefined;
        var scratch: Engine.Scratch = .{};
        var remote_scratch: Engine.Scratch = .{};
        const request: message.Message = .{ .ping = .{ .request_id = try .init(&.{7}), .enr_sequence = 2 } };
        const cold = try remote.startCall(local_peer, core.localRecord(), &request, 11, &sealEntropy(0x10), &to_core);
        const challenge = try core.receive(&to_remote, to_core[0..cold.packet_length], new_address, test_support.receiveArgs(11, 0x30), &scratch);
        const handshake = try remote.receive(&to_core, to_remote[0..challenge.accepted.packet_length], local_peer.address, test_support.receiveArgs(12, 0x40), &remote_scratch);
        const inbound = try core.receive(&to_remote, to_core[0..handshake.accepted.packet_length], new_address, test_support.receiveArgs(13, 0x50), &scratch);
        try std.testing.expect(inbound.accepted.event == .request);
        try std.testing.expect(!core.routing.contains(&old.node_id));

        const pong = message.Message{ .pong = .{
            .request_id = ping_id,
            .enr_sequence = advertised_sequence,
            .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
            .recipient_port = 9_001,
        } };
        try respond(&core, &controller, &old, &pong, 14, 20);
        try std.testing.expect(!core.routing.contains(&old.node_id));
        try std.testing.expect(controller.pending == null);
        try std.testing.expectEqual(@as(usize, 0), core.calls.count());
    }
}

test "NODES to an ENR fetch in flight does not bring back an entry its newer record superseded" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    const peer = test_support.endpoint(&old);
    _ = try core.confirmPeer(&peer, &old, 0);
    for (1..RoutingTable.bucket_subnet_limit + 1) |salt| {
        var id = old.node_id;
        id[31] ^= @intCast(salt);
        const address = test_support.address4(198, 51, 100, @intCast(salt), 9_000);
        _ = try core.routing.upsertVerified(&.{ .node_id = id, .address = address }, &test_support.fakeRecord(id, address, 1), 5, .outgoing);
    }
    test_support.installSession(&core, peer, 0x55);
    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const ping_id = try message.RequestId.init(&.{1});
    const probe = (try controller.startNext(&core, &out, ping_id, 10, &sealEntropy(1))).?;
    try std.testing.expectEqual(peer, probe.peer);
    const pong = message.Message{ .pong = .{
        .request_id = ping_id,
        .enr_sequence = 3,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
    try respond(&core, &controller, &old, &pong, 11, 20);
    const nodes_id = try message.RequestId.init(&.{2});
    const fetch = (try controller.startNext(&core, &out, nodes_id, 11, &sealEntropy(2))).?;
    try std.testing.expectEqual(peer, fetch.peer);

    const full = test_support.address4(198, 51, 100, 9, 9_500);
    try std.testing.expectError(error.AddressLimit, core.routing.upsertContact(&.{ .node_id = old.node_id, .address = full }, &test_support.fakeRecord(old.node_id, full, 2)));
    try std.testing.expect(!core.routing.contains(&old.node_id));

    const returned = try record(2, 3);
    const raw = [_][]const u8{returned.slice()};
    const nodes = message.Message{ .nodes = .{ .request_id = nodes_id, .total = 1, .enrs = &raw } };
    try respond(&core, &controller, &returned, &nodes, 12, 21);
    try std.testing.expect(!core.routing.contains(&old.node_id));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

test "a replacement probe ends when a newer record supersedes its incumbent" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    const old_peer = test_support.endpoint(&old);
    for (1..RoutingTable.bucket_size) |salt| {
        var id = old.node_id;
        id[31] ^= @intCast(salt);
        const address = if (salt <= RoutingTable.bucket_subnet_limit)
            test_support.address4(198, 51, 100, @intCast(salt), 9_000)
        else
            test_support.address4(10, @intCast(salt), 0, 1, 9_000);
        _ = try core.routing.upsertVerified(&.{ .node_id = id, .address = address }, &test_support.fakeRecord(id, address, 1), 5, .outgoing);
    }
    try std.testing.expectEqual(RoutingTable.PutResult.inserted, try core.routing.upsertContact(&old_peer, &old));
    var candidate_id = old.node_id;
    candidate_id[31] ^= RoutingTable.bucket_size;
    const candidate_address = test_support.address4(10, 200, 0, 1, 9_000);
    _ = try core.routing.upsertVerified(&.{ .node_id = candidate_id, .address = candidate_address }, &test_support.fakeRecord(candidate_id, candidate_address, 1), 6, .outgoing);
    try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&core.routing));

    var controller: Maintenance = undefined;
    try controller.init(0, testConfig(), .dual);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    const probe = (try start(&controller, &core, &out, 1, 10)).?;
    try std.testing.expectEqual(old_peer, probe.peer);
    try std.testing.expect(controller.pending.?.origin == .replacement);

    const full = test_support.address4(198, 51, 100, 9, 9_500);
    try std.testing.expectError(error.AddressLimit, core.routing.upsertContact(&.{ .node_id = old.node_id, .address = full }, &test_support.fakeRecord(old.node_id, full, 2)));
    try std.testing.expect(!core.routing.contains(&old.node_id));
    try std.testing.expect(core.routing.contains(&candidate_id));

    try std.testing.expect(controller.onFailure(&core, probe.call.handle, 11, .expired));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}
