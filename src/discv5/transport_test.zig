const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const Transport = @import("Transport.zig");
const Maintenance = @import("Maintenance.zig");
const Lookup = @import("Lookup.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const test_support = @import("test_support.zig");
const Pair = @import("transport_test_support.zig").Pair;
const types = @import("types.zig");
const address4 = test_support.address4;
const endpoint = test_support.endpoint;
const driver = @import("driver.zig");
const fault_io = @import("fault_io");
const SocketPair = @import("udp").SocketPair;

test "transport inbound PING refreshes ENR through FINDNODE zero even while maintenance is busy" {
    const enr = @import("identity/enr.zig");
    for ([_]bool{ false, true }) |busy| {
        var pair: Pair = undefined;
        try pair.init(std.testing.io, 1_000, true);
        defer pair.deinit();
        const now = Transport.monotonicMilliseconds(std.testing.io);
        var controller: Maintenance = undefined;
        try controller.init(now - 10, .{ .probe_interval_ms = 1, .stale_after_ms = 300_000, .retry_interval_ms = 1 }, .ip4);
        defer controller.cancel(&pair.transport_a.engine);
        var out: [1280]u8 = undefined;
        var occupied: ?ActiveCalls.Handle = null;
        if (busy) {
            const other_key = try test_support.keyPair(3);
            const other = try enr.Record.initTrusted(&other_key, 1, address4(203, 3, 1, 1, 9000));
            _ = try pair.transport_a.engine.routing.addKnown(&endpoint(&other), &other);
            const call = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{1}), now)).?;
            occupied = call.call.handle;
        }
        _ = try pair.transport_a.engine.routing.upsertContact(&endpoint(&pair.record_b), &pair.record_b);
        const key_b = try test_support.keyPair(0x22);
        const updated = try enr.Record.initTrusted(&key_b, 2, pair.record_b.endpoint().?);
        try pair.transport_b.engine.channel.updateLocalRecord(&updated);
        const ping: message.Message = .{ .ping = .{ .request_id = try .init(&.{2}), .enr_sequence = 2 } };
        const ping_handle = try pair.transport_b.startCall(std.testing.io, endpoint(&pair.record_a), &pair.record_a, &ping, now);
        var expired: [4]ActiveCalls.Expired = undefined;
        const answered = try driver.step(&pair.transport_a, std.testing.io, &expired, .{ .wait_max = .fromMilliseconds(100) });
        try std.testing.expectEqual(@as(u8, 1), answered.datagram.accepted.answered);
        try std.testing.expectEqual(@as(?u64, null), pair.transport_a.engine.routing.get(&pair.record_b.node_id).?.last_verified_ms);
        const pong = try driver.step(&pair.transport_b, std.testing.io, &expired, .{ .wait_max = .fromMilliseconds(100) });
        try std.testing.expectEqual(ping_handle, pong.datagram.accepted.response.matched.handle);
        try std.testing.expect(pong.datagram.accepted.response.matched.response == .pong);
        var fetch_ms = pong.now_ms;
        if (occupied) |handle| {
            try std.testing.expect((try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{3}), pong.now_ms)) == null);
            try std.testing.expect(controller.onFailure(&pair.transport_a.engine, handle, pong.now_ms, .local));
            fetch_ms += controller.config.retry_interval_ms;
            const retry = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{5}), fetch_ms)).?;
            try std.testing.expect(controller.onFailure(&pair.transport_a.engine, retry.call.handle, fetch_ms, .local));
        }
        const fetch = try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{4}), fetch_ms);
        try std.testing.expect(fetch != null);
        var decode: message.DecodeScratch = .{};
        const request = try message.Message.decode(pair.transport_a.engine.calls.requestBytes(fetch.?.call.handle).?, &decode);
        try std.testing.expect(request == .find_node);
        try std.testing.expectEqualSlices(u16, &.{0}, request.find_node.distances);
        try pair.transport_a.transmit(std.testing.io, fetch.?.peer.address, null, out[0..fetch.?.call.packet_length]);
        const nodes_sent = try driver.step(&pair.transport_b, std.testing.io, &expired, .{ .wait_max = .fromMilliseconds(100) });
        try std.testing.expectEqual(@as(u8, 1), nodes_sent.datagram.accepted.answered);
        const nodes = try driver.step(&pair.transport_a, std.testing.io, &expired, .{ .wait_max = .fromMilliseconds(100) });
        try std.testing.expectEqual(fetch.?.call.handle, nodes.datagram.accepted.response.matched.handle);
        try std.testing.expect(controller.onResponse(&pair.transport_a.engine, &nodes.datagram.accepted.response, nodes.now_ms).consumed);
        const retained = pair.transport_a.engine.routing.get(&pair.record_b.node_id).?;
        try std.testing.expectEqual(@as(u64, 2), retained.record.sequence);
        try std.testing.expectEqualSlices(u8, updated.slice(), retained.record.slice());
        try std.testing.expectEqual(@as(?u64, nodes.now_ms), retained.last_verified_ms);
        try std.testing.expectEqual(.incoming, retained.direction);
    }
}

test "transport rejects missing expiry storage before advancing" {
    var instance: Transport = undefined;
    try std.testing.expectError(error.MissingExpiryStorage, instance.advance(undefined, 0, &.{}, null));
}

test "transport refuses exhausted packet admission" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, false);
    defer pair.deinit();
    const limits = @import("Admission.zig");
    for (0..limits.packet_global_quota.burst) |i| {
        const source = address4(192, 0, 2, @intCast(i), 9_000);
        try std.testing.expect(pair.transport_a.engine.admission.allow(.packet, &source, 0));
    }
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = &(@as([63]u8, @splat(0))) };
    var host = fault_io{ .base = setup_io.io() };
    var expired: [4]ActiveCalls.Expired = undefined;
    const result = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(result.failure == null);
    try std.testing.expectEqual(types.RejectReason.admission_limited, result.datagram.rejected);
    try std.testing.expectEqual(@as(usize, 0), host.send_calls);
}

test "transport authenticates ordinary traffic before admission" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    const limits = @import("Admission.zig");
    const request: message.Message = .{ .talk_request = .{ .request_id = try .init(&.{1}), .protocol = "test", .request = "hello" } };
    var plaintext: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var raw: [1_280]u8 = undefined;
    const sealed = try pair.transport_b.engine.channel.sealEstablished(&raw, endpoint(&pair.record_a), try request.encode(&plaintext), pair.transport_b.engine.csprng.random(), 0);
    var expired: [4]ActiveCalls.Expired = undefined;
    for (0..limits.packet_global_quota.burst) |i| {
        setup_io.datagram = .{
            .from = address4(192, 0, 2, @intCast(i / limits.packet_source_quota.burst), 9_000),
            .bytes = raw[0..sealed.packet_length],
        };
        const junk = try driver.step(&pair.transport_a, setup_io.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
        try std.testing.expect(junk.failure == null);
        try std.testing.expect(junk.datagram.accepted == .handshake);
    }
    const credit = pair.transport_a.engine.admission.global;
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..sealed.packet_length] };
    var host = fault_io{ .base = setup_io.io() };
    const received = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(received.failure == null);
    const talk = received.datagram.accepted.talk_request;
    try std.testing.expectEqualStrings("hello", talk.message.request);
    try std.testing.expectEqual(pair.record_b.node_id, talk.peer.node_id);
    try std.testing.expectEqualDeep(pair.transport_a.sockets.localAddress(), talk.to);
    try std.testing.expectEqualDeep(credit, pair.transport_a.engine.admission.global);
    try std.testing.expectEqual(@as(usize, 0), host.send_calls);

    raw[sealed.packet_length - 1] ^= 1;
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..sealed.packet_length] };
    const wrong_tag = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(wrong_tag.failure == null);
    try std.testing.expectEqual(types.RejectReason.admission_limited, wrong_tag.datagram.rejected);
    try std.testing.expectEqual(@as(usize, 0), host.send_calls);
}

test "transport reports no packets for a standard request it fails to answer" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    const request: message.Message = .{ .ping = .{ .request_id = try .init(&.{1}), .enr_sequence = pair.record_b.sequence } };
    var plaintext: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var raw: [1_280]u8 = undefined;
    const sealed = try pair.transport_b.engine.channel.sealEstablished(&raw, endpoint(&pair.record_a), try request.encode(&plaintext), pair.transport_b.engine.csprng.random(), 0);
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..sealed.packet_length] };
    var host = fault_io{ .base = setup_io.io(), .send = .{}, .send_failure = error.SystemResources };
    var expired: [4]ActiveCalls.Expired = undefined;
    const result = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(error.SystemResources, result.failure.?.cause);
    try std.testing.expectEqual(Transport.FailureStage.process, result.failure.?.stage);
    try std.testing.expectEqual(@as(u8, 0), result.datagram.accepted.answered);
}

test "transport settles authenticated responses despite spoofed response exhaustion" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    const limits = @import("Admission.zig");
    const ping: message.Message = .{ .ping = .{ .request_id = try .init(&.{1}), .enr_sequence = pair.record_a.sequence } };
    var raw: [1_280]u8 = undefined;
    const started = try pair.transport_a.engine.startCall(endpoint(&pair.record_b), &pair.record_b, &ping, 1, &raw);
    const pong: message.Message = .{ .pong = .{
        .request_id = ping.ping.request_id,
        .enr_sequence = pair.record_b.sequence,
        .recipient_ip = .{ .ip4 = pair.transport_a.sockets.localAddress().ip4.octets },
        .recipient_port = pair.transport_a.sockets.localAddress().ip4.port,
    } };
    const length = try pair.transport_b.engine.sendResponse(&raw, endpoint(&pair.record_a), &pong, 2);
    raw[length - 1] ^= 1;
    setup_io.now_ms = 2;
    var expired: [4]ActiveCalls.Expired = undefined;
    for (0..limits.packet_source_quota.burst) |_| {
        setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..length] };
        const spoof = try driver.step(&pair.transport_a, setup_io.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
        try std.testing.expect(spoof.failure == null);
        try std.testing.expect(spoof.datagram.accepted == .handshake);
    }
    const credit = pair.transport_a.engine.admission.global;
    var host = fault_io{ .base = setup_io.io() };
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..length] };
    const denied = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(denied.failure == null);
    try std.testing.expectEqual(types.RejectReason.admission_limited, denied.datagram.rejected);
    raw[length - 1] ^= 1;
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..length] };
    const received = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(received.failure == null);
    try std.testing.expectEqual(started.handle, received.datagram.accepted.response.matched.handle);
    try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
    // Authenticated protocol errors remain normalized peer rejections, not local failures.
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = raw[0..length] };
    const replay = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(replay.failure == null);
    try std.testing.expectEqual(types.RejectReason.unsolicited_response, replay.datagram.rejected);
    try std.testing.expectEqualDeep(credit, pair.transport_a.engine.admission.global);
    try std.testing.expectEqual(@as(usize, 0), host.send_calls);
}

test "maintenance bounds local replacement probe retries without blocking transport receive" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    try pair.fillBucket();
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .ip4);
    defer controller.cancel(&pair.transport_a.engine);
    var out: [1_280]u8 = undefined;
    const started = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{1}), 0)).?;
    try std.testing.expect(controller.onFailure(&pair.transport_a.engine, started.call.handle, 0, .local));
    try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
    try std.testing.expectEqual(@as(usize, 1), test_support.pendingCount(&pair.transport_a.engine.routing));
    for (0..32) |_| try std.testing.expect((try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{2}), 999)) == null);
    setup_io.now_ms = 999;
    setup_io.datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = &.{0xff}, .truncated = true };
    var expired: [4]ActiveCalls.Expired = undefined;
    const received = try driver.step(&pair.transport_a, setup_io.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(types.RejectReason.oversized_datagram, received.datagram.rejected);
    try std.testing.expect(received.failure == null);
    const retry = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{2}), 1_000)).?;
    try std.testing.expect(controller.onFailure(&pair.transport_a.engine, retry.call.handle, 1_000, .local));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(@as(usize, 0), test_support.pendingCount(&pair.transport_a.engine.routing));
    try std.testing.expect(pair.transport_a.engine.routing.contains(&started.peer.node_id));
    try std.testing.expect(!pair.transport_a.engine.routing.contains(&pair.candidate_id));
    try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
}

test "maintenance keeps the incumbent when one replacement probe failed locally and one expired" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    try pair.fillBucket();
    var controller: Maintenance = undefined;
    try controller.init(0, .{}, .ip4);
    defer controller.cancel(&pair.transport_a.engine);
    var out: [1_280]u8 = undefined;
    const started = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{1}), 0)).?;
    try std.testing.expect(controller.onFailure(&pair.transport_a.engine, started.call.handle, 0, .local));
    const retry = (try controller.startNext(&pair.transport_a.engine, &out, try .init(&.{2}), 1_000)).?;
    try std.testing.expect(controller.onFailure(&pair.transport_a.engine, retry.call.handle, 2_000, .expired));
    try std.testing.expect(controller.pending == null);
    try std.testing.expectEqual(@as(usize, 0), test_support.pendingCount(&pair.transport_a.engine.routing));
    try std.testing.expect(pair.transport_a.engine.routing.contains(&started.peer.node_id));
    try std.testing.expect(!pair.transport_a.engine.routing.contains(&pair.candidate_id));
}

test "transport reports truncation alongside already produced expiries" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{0x45}),
        .enr_sequence = pair.record_a.sequence,
    } };
    var output: [1_280]u8 = undefined;
    const started = try pair.transport_a.engine.startCall(
        endpoint(&pair.record_b),
        &pair.record_b,
        &request,
        0,
        &output,
    );
    var host: test_support.ManualIo = .{
        .now_ms = 1_000,
        .datagram = .{ .from = pair.transport_b.sockets.localAddress(), .bytes = &.{0xff}, .truncated = true },
    };
    var expired: [4]ActiveCalls.Expired = undefined;
    const result = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(@as(?Transport.Failure, null), result.failure);
    try std.testing.expect(result.datagram == .rejected);
    try std.testing.expectEqual(@as(usize, 1), result.expired_calls.len);
    try std.testing.expectEqual(started.handle, expired[0].handle);
    const next = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(@as(usize, 0), next.expired_calls.len);
}

test "transport preserves expiry delivery when the host cannot receive" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 100, true);
    defer pair.deinit();
    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{0x46}),
        .enr_sequence = pair.record_a.sequence,
    } };
    var output: [1_280]u8 = undefined;
    const started = try pair.transport_a.engine.startCall(
        endpoint(&pair.record_b),
        &pair.record_b,
        &request,
        0,
        &output,
    );
    var host: test_support.ManualIo = .{ .now_ms = 100, .receive_failure = error.ConcurrencyUnavailable };
    var expired: [4]ActiveCalls.Expired = undefined;
    const result = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(error.ConcurrencyUnavailable, result.failure.?.cause);
    try std.testing.expectEqual(Transport.FailureStage.receive, result.failure.?.stage);
    try std.testing.expectEqual(@as(usize, 1), result.expired_calls.len);
    try std.testing.expectEqual(started.handle, expired[0].handle);
    const next = try driver.step(&pair.transport_a, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqual(@as(usize, 0), next.expired_calls.len);
}

test "transport cancels a discovery call dropped by local pressure without recording a remote timeout" {
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, false);
    defer pair.deinit();
    var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = error.SystemResources };
    const request: message.Message = .{ .ping = .{ .request_id = try .init(&.{1}), .enr_sequence = pair.record_a.sequence } };
    try std.testing.expectError(error.SystemResources, pair.transport_a.startCall(faults.io(), endpoint(&pair.record_b), &pair.record_b, &request, Transport.monotonicMilliseconds(faults.io())));
    try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
    try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
    const pressure = @backingInt(SocketPair.SendDrops.Reason.system_resources);
    try std.testing.expectEqual(@as(u64, 1), pair.transport_a.send_drops.datagrams[pressure]);
    try std.testing.expect(pair.transport_a.send_drops.bytes[pressure] > 0);
    var expired: [4]ActiveCalls.Expired = undefined;
    try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.expire(2_000, &expired));
}

test "transport send failure releases lookup call ownership" {
    for ([_]std.Io.net.Socket.SendError{ error.SystemResources, error.AddressFamilyUnsupported }) |send_failure| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1_000, true);
        defer pair.deinit();
        _ = try pair.transport_a.engine.confirmPeer(&endpoint(&pair.record_b), &pair.record_b, 0);
        const seed = pair.transport_a.engine.routing.get(&pair.record_b.node_id).?;
        var candidates: Lookup.Candidates = undefined;
        var lookup: Lookup = undefined;
        try lookup.init(&candidates, pair.record_a.node_id, pair.record_b.node_id, &.{seed}, .ip4);
        defer lookup.cancel(&pair.transport_a.engine);
        var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = send_failure };
        const result = try pair.transport_a.startLookup(faults.io(), &lookup, 1);
        try std.testing.expect(result.started);
        try std.testing.expectEqual(if (send_failure == error.SystemResources) error.SystemResources else error.DestinationUnreachable, result.failure.?);
        try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
        try std.testing.expectEqual(@as(usize, 0), lookup.waitingCount());
        try std.testing.expectEqual(send_failure != error.SystemResources, candidates[0].state == .failed);
        try std.testing.expectEqual(send_failure == error.SystemResources, candidates[0].state == .unqueried);
        try std.testing.expect(!pair.transport_a.engine.calls.isPeerBusy(&pair.record_b.node_id));
        var expired: [4]ActiveCalls.Expired = undefined;
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.expire(2_000, &expired));
    }
}

test "transport send failure releases maintenance call ownership" {
    for ([_]std.Io.net.Socket.SendError{ error.SystemResources, error.AddressFamilyUnsupported }) |send_failure| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1_000, true);
        defer pair.deinit();
        _ = try pair.transport_a.engine.confirmPeer(&endpoint(&pair.record_b), &pair.record_b, 0);
        var maintenance: Maintenance = undefined;
        try maintenance.init(0, .{ .probe_interval_ms = 1, .stale_after_ms = 1 }, .ip4);
        defer maintenance.cancel(&pair.transport_a.engine);
        var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = send_failure };
        const result = try pair.transport_a.startMaintenance(faults.io(), &maintenance, 1);
        try std.testing.expect(result.started);
        try std.testing.expectEqual(if (send_failure == error.SystemResources) error.SystemResources else error.DestinationUnreachable, result.failure.?);
        try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
        try std.testing.expect(maintenance.pending == null);
        try std.testing.expect(!pair.transport_a.engine.calls.isPeerBusy(&pair.record_b.node_id));
        try std.testing.expectEqual(@as(?u64, 0), pair.transport_a.engine.routing.get(&pair.record_b.node_id).?.last_verified_ms);
        var expired: [4]ActiveCalls.Expired = undefined;
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.expire(2_000, &expired));
    }
}

test "transport advance expires at supplied time without reading the host clock" {
    var host: test_support.ManualIo = .{ .now_ms = 9999 };
    var pair: Pair = undefined;
    try pair.init(host.io(), 100, true);
    defer pair.deinit();
    var output: [1280]u8 = undefined;
    const started = try pair.transport_a.engine.startCall(endpoint(&pair.record_b), &pair.record_b, &.{ .ping = .{
        .request_id = try .init(&.{1}),
        .enr_sequence = 1,
    } }, 0, &output);
    var faults: fault_io = .{ .base = host.io(), .clock = .{} };
    var expired: [1]ActiveCalls.Expired = undefined;
    const before = try pair.transport_a.advance(faults.io(), 99, &expired, null);
    try std.testing.expectEqual(@as(usize, 0), before.expired_calls.len);
    const due = try pair.transport_a.advance(faults.io(), 100, &expired, error.Canceled);
    try std.testing.expectEqual(@as(u64, 100), due.now_ms);
    try std.testing.expectEqual(@as(usize, 1), due.expired_calls.len);
    try std.testing.expectEqual(started.handle, expired[0].handle);
    try std.testing.expectEqual(error.Canceled, due.failure.?.cause);
    try std.testing.expectEqual(Transport.FailureStage.receive, due.failure.?.stage);
    try std.testing.expectEqual(@as(usize, 0), faults.clock_calls);
}

test "a local send failure after an endpoint move is retried on the retry interval" {
    const enr = @import("identity/enr.zig");
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, true);
    defer pair.deinit();
    const core = &pair.transport_a.engine;
    _ = try core.confirmPeer(&endpoint(&pair.record_b), &pair.record_b, 0);
    var moved_address = pair.record_b.endpoint().?;
    moved_address.ip4.port = if (moved_address.ip4.port == 65_535) 65_534 else moved_address.ip4.port + 1;
    const moved = try enr.Record.initTrusted(&try test_support.keyPair(0x22), 2, moved_address);
    _ = try core.routing.upsertContact(&endpoint(&moved), &moved);
    try std.testing.expectEqual(@as(?u64, null), core.routing.get(&moved.node_id).?.last_verified_ms);

    var maintenance: Maintenance = undefined;
    try maintenance.init(0, .{}, .ip4);
    defer maintenance.cancel(core);
    var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = error.SystemResources };
    const refused = try pair.transport_a.startMaintenance(faults.io(), &maintenance, 1_000);
    try std.testing.expect(refused.started);
    try std.testing.expectEqual(@as(?Transport.Error, error.SystemResources), refused.failure);
    try std.testing.expectEqual(@as(u64, 0), core.routing.get(&moved.node_id).?.probe_after_ms);

    const retry_ms = 1_000 + maintenance.config.retry_interval_ms;
    try std.testing.expect(!(try pair.transport_a.startMaintenance(setup_io.io(), &maintenance, retry_ms - 1)).started);
    const retried = try pair.transport_a.startMaintenance(setup_io.io(), &maintenance, retry_ms);
    try std.testing.expect(retried.started);
    try std.testing.expectEqual(@as(?Transport.Error, null), retried.failure);
    try std.testing.expectEqual(endpoint(&moved), maintenance.pending.?.entry.peer);
}

test "transport preserves challenge resends, admission, and handshake delivery" {
    const Engine = @import("Engine.zig");
    const packet = @import("wire/packet.zig");
    var setup_io: test_support.ManualIo = .{};
    var pair: Pair = undefined;
    try pair.init(setup_io.io(), 1_000, false);
    defer pair.deinit();
    var expired: [4]ActiveCalls.Expired = undefined;
    const talk: message.Message = .{ .talk_request = .{
        .request_id = try .init(&.{1}),
        .protocol = "test",
        .request = "hello",
    } };
    var a_to_b: [1_280]u8 = undefined;
    const started = try pair.transport_a.engine.startCall(
        endpoint(&pair.record_b),
        &pair.record_b,
        &talk,
        1,
        &a_to_b,
    );

    setup_io.now_ms = 2;
    setup_io.datagram = .{ .from = pair.transport_a.sockets.localAddress(), .bytes = a_to_b[0..started.packet_length] };
    var counting = fault_io{ .base = setup_io.io() };
    const first_challenge = try driver.step(&pair.transport_b, counting.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(first_challenge.failure == null);
    try std.testing.expect(first_challenge.datagram == .accepted);
    var whoareyou: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(&whoareyou, pair.transport_b.send_buffer[0..constants.whoareyou_packet_size]);

    var host = fault_io{ .base = setup_io.io() };
    setup_io.datagram = .{ .from = pair.transport_a.sockets.localAddress(), .bytes = &.{} };
    const malformed = try driver.step(&pair.transport_b, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(malformed.failure == null);
    try std.testing.expectEqual(types.RejectReason.malformed_packet, malformed.datagram.rejected);

    setup_io.datagram = .{ .from = pair.transport_a.sockets.localAddress(), .bytes = a_to_b[0..started.packet_length] };
    const resent = try driver.step(&pair.transport_b, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(resent.failure == null);
    try std.testing.expect(resent.datagram == .accepted);
    try std.testing.expectEqualSlices(u8, &whoareyou, pair.transport_b.send_buffer[0..constants.whoareyou_packet_size]);

    const limits = @import("Admission.zig");
    const other_source = address4(198, 51, 100, 1, 9_001);
    for (0..limits.source_quota.burst) |_| {
        try std.testing.expect(pair.transport_b.engine.admission.allowChallenge(.open, &other_source, 2));
    }
    setup_io.datagram = .{ .from = other_source, .bytes = a_to_b[0..started.packet_length] };
    const throttled = try driver.step(&pair.transport_b, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(throttled.failure == null);
    try std.testing.expectEqual(types.RejectReason.admission_limited, throttled.datagram.rejected);

    const challenge_data = packet.whoareyouChallengeData(.{
        .masking_iv = &(@as([constants.masking_iv_size]u8, @splat(0x71))),
        .request_nonce = &(@as([constants.nonce_size]u8, @splat(0x72))),
        .id_nonce = &(@as([constants.id_nonce_size]u8, @splat(0x73))),
        .enr_sequence = 0,
    });
    var unsolicited_whoareyou: [constants.whoareyou_packet_size]u8 = undefined;
    _ = try packet.encodeWhoareyou(&unsolicited_whoareyou, &pair.record_b.node_id, &challenge_data);
    setup_io.datagram = .{ .from = pair.transport_a.sockets.localAddress(), .bytes = &unsolicited_whoareyou };
    const unexpected = try driver.step(&pair.transport_b, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(unexpected.failure == null);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, unexpected.datagram.rejected);

    var scratch: Engine.Scratch = .{};
    const handshake = try pair.transport_a.engine.receive(
        &whoareyou,
        pair.transport_b.sockets.localAddress(),
        3,
        &scratch,
        &a_to_b,
    );
    try std.testing.expectEqual(@as(?ActiveCalls.Handle, started.handle), handshake.accepted.call);

    setup_io.now_ms = 4;
    setup_io.datagram = .{ .from = pair.transport_a.sockets.localAddress(), .bytes = a_to_b[0..handshake.accepted.packet_length] };
    const authenticated = try driver.step(&pair.transport_b, host.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(authenticated.failure == null);
    try std.testing.expectEqualStrings("hello", authenticated.datagram.accepted.talk_request.message.request);
}

test "transport seeds once and leaves sockets with the caller if seeding fails" {
    const enr = @import("identity/enr.zig");
    var setup_io: test_support.ManualIo = .{};
    const key = try test_support.keyPair(1);
    var sockets = try SocketPair.bind(setup_io.io(), .single(.{ .ip4 = .loopback(0) }));
    var owned = true;
    defer if (owned) sockets.close(setup_io.io());
    const record = try enr.Record.initTrusted(&key, 1, sockets.localAddress());
    var transport: Transport = undefined;
    var failure = fault_io{ .base = setup_io.io(), .entropy = .{} };
    try std.testing.expectError(error.EntropyUnavailable, transport.init(std.testing.allocator, failure.io(), sockets, key, record, .{}));
    try std.testing.expectEqual(@as(usize, 1), failure.entropy_calls);
    try std.testing.expect(setup_io.sockets[0]);
    var success = fault_io{ .base = setup_io.io() };
    try transport.init(std.testing.allocator, success.io(), sockets, key, record, .{});
    owned = false;
    defer transport.deinit(std.testing.allocator, setup_io.io());
    try std.testing.expectEqual(@as(usize, 1), success.entropy_calls);
    const remote_key = try test_support.keyPair(2);
    const remote = try enr.Record.initTrusted(&remote_key, 1, address4(203, 2, 1, 1, 9000));
    const call = try transport.startCall(success.io(), endpoint(&remote), &remote, &.{ .ping = .{ .request_id = try .init(&.{1}), .enr_sequence = record.sequence } }, 0);
    try std.testing.expectEqual(@as(usize, 1), success.entropy_calls);
    try std.testing.expectEqual(call, transport.engine.failCall(call, error.HandshakeUnsent).handle);
}

test "transport handshake send failure releases its call" {
    const Engine = @import("Engine.zig");
    for ([_]std.Io.net.Socket.SendError{ error.SystemResources, error.AddressFamilyUnsupported }) |send_failure| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1_000, false);
        defer pair.deinit();
        const request: message.Message = .{ .talk_request = .{ .request_id = try .init(&.{1}), .protocol = "test", .request = "hello" } };
        var cold: [1_280]u8 = undefined;
        var challenge: [1_280]u8 = undefined;
        const started = try pair.transport_a.engine.startCall(endpoint(&pair.record_b), &pair.record_b, &request, 0, &cold);
        var scratch: Engine.Scratch = .{};
        const received = try pair.transport_b.engine.receive(cold[0..started.packet_length], pair.record_a.endpoint().?, 1, &scratch, &challenge);
        setup_io.now_ms = 2;
        setup_io.datagram = .{ .from = pair.record_b.endpoint().?, .bytes = challenge[0..received.accepted.packet_length] };
        var faults = fault_io{ .base = setup_io.io(), .send = .{}, .send_failure = send_failure };
        var expired: [4]ActiveCalls.Expired = undefined;
        const result = try driver.step(&pair.transport_a, faults.io(), &expired, .{ .wait_max = .fromMilliseconds(10) });
        const failed = result.datagram.accepted.call_failed;
        try std.testing.expectEqual(started.handle, failed.handle);
        try std.testing.expectEqual(error.HandshakeUnsent, failed.reason);
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
        try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
        if (send_failure == error.SystemResources) {
            try std.testing.expectEqual(error.SystemResources, result.failure.?.cause);
            try std.testing.expectEqual(Transport.FailureStage.process, result.failure.?.stage);
        } else try std.testing.expect(result.failure == null);
    }
}
