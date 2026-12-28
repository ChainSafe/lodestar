const std = @import("std");
const Transport = @import("Transport.zig");
const enr = @import("identity/enr.zig");
const Engine = @import("Engine.zig");
const Lookup = @import("Lookup.zig");
const RoutingTable = @import("RoutingTable.zig");
const message = @import("wire/message.zig");
const SocketPair = @import("udp").SocketPair;
const test_support = @import("test_support.zig");
const Pair = @import("transport_test_support.zig").Pair;
const types = @import("types.zig");
const endpoint = test_support.endpoint;
const keyPair = test_support.keyPair;
const driver = @import("driver.zig");
const constants = @import("wire/constants.zig");
const fault_io = @import("fault_io");
const waitForDatagram = @import("socket_test_support").waitForDatagram;

test "revalidation passes a member that answers through Transport" {
    var pair: Pair = undefined;
    try pair.init(std.testing.io, 1_000, true);
    defer pair.deinit();
    try pair.transport_a.engine.routing.upsertVerified(&endpoint(&pair.record_b), &pair.record_b, 0);
    pair.transport_a.engine.revalidation = .{};
    const started = try driver.step(&pair.transport_a, std.testing.io, .{});
    try std.testing.expect(started.datagram == .none and started.failure == null);
    try std.testing.expectEqual(@as(usize, 1), test_support.callCount(&pair.transport_a.engine.calls));
    test_support.pauseRevalidation(pair.transport_a.engine);
    try waitForDatagram(pair.transport_b.sockets.primary());
    const answered = try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(answered.datagram.accepted == .request);
    try waitForDatagram(pair.transport_a.sockets.primary());
    const completed = try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(completed.datagram.accepted.response.response == .pong);
    try std.testing.expectEqual(Engine.CallSource.revalidation, completed.datagram.accepted.response.source);
    const entry = pair.transport_a.engine.routing.get(&pair.record_b.node_id).?.*;
    try std.testing.expectEqual(@as(u32, 2), entry.liveness_checks);
    try std.testing.expectEqual(RoutingTable.List.slow, entry.list);
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&pair.transport_a.engine.calls));
}

test "transport completes a cold call through challenge and handshake" {
    var pair: Pair = undefined;
    try pair.init(std.testing.io, 1_000, false);
    defer pair.deinit();

    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{0x42}),
        .enr_sequence = pair.record_a.sequence,
    } };
    try pair.transport_a.startCall(std.testing.io, endpoint(&pair.record_b), &pair.record_b, &request, driver.monotonicMilliseconds(std.testing.io));
    try waitForDatagram(pair.transport_b.sockets.primary());
    try std.testing.expect((try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) })).datagram.accepted == .handshake);
    try waitForDatagram(pair.transport_a.sockets.primary());
    try std.testing.expect((try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) })).datagram.accepted == .handshake);
    try waitForDatagram(pair.transport_b.sockets.primary());
    const request_step = try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(request_step.datagram.accepted == .request);
    try waitForDatagram(pair.transport_a.sockets.primary());
    const response_step = try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(response_step.datagram.accepted.response.response == .pong);
    try std.testing.expectEqualSlices(u8, request.ping.request_id.slice(), response_step.datagram.accepted.response.response.pong.request_id.slice());
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&pair.transport_a.engine.calls));
}

test "transport answers TALKREQ with an empty TALKRESP" {
    var pair: Pair = undefined;
    try pair.init(std.testing.io, 1_000, true);
    defer pair.deinit();

    const request = message.Message{ .talk_request = .{
        .request_id = try .init(&.{0x43}),
        .protocol = "test",
        .request = "request",
    } };
    try pair.transport_a.startCall(std.testing.io, endpoint(&pair.record_b), &pair.record_b, &request, driver.monotonicMilliseconds(std.testing.io));
    const answered = try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(answered.datagram.accepted == .request);
    const completed = try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqualSlices(u8, request.talk_request.request_id.slice(), completed.datagram.accepted.response.response.talk_response.request_id.slice());
    try std.testing.expectEqual(@as(usize, 0), completed.datagram.accepted.response.response.talk_response.response.len);
}

test "transport releases a malformed datagram before the next step" {
    var pair: Pair = undefined;
    try pair.init(std.testing.io, 1_000, true);
    defer pair.deinit();

    try pair.transport_b.sockets.sendTo(
        std.testing.io,
        pair.transport_a.sockets.localAddress(),
        null,
        &.{0xff},
        constants.packet_size_max,
    );
    const rejected = try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(rejected.datagram == .rejected);
    try std.testing.expectEqual(types.RejectReason.malformed_packet, rejected.datagram.rejected);

    const request = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{0x44}),
        .enr_sequence = pair.record_b.sequence,
    } };
    try pair.transport_b.startCall(std.testing.io, endpoint(&pair.record_a), &pair.record_a, &request, driver.monotonicMilliseconds(std.testing.io));
    const answered = try driver.step(&pair.transport_a, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expect(answered.datagram.accepted == .request);
    const completed = try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
    try std.testing.expectEqualSlices(u8, request.ping.request_id.slice(), completed.datagram.accepted.response.response.pong.request_id.slice());
}

test "transport drops replies its destination refuses and keeps the step's expiries" {
    for ([_]bool{ false, true }) |established| {
        var pair: Pair = undefined;
        try pair.init(std.testing.io, 1_000, established);
        defer pair.deinit();
        const request = message.Message{ .ping = .{
            .request_id = try message.RequestId.init(&.{0x48}),
            .enr_sequence = pair.record_a.sequence,
        } };
        var output: [1_280]u8 = undefined;
        _ = try pair.transport_a.engine.startCall(
            endpoint(&pair.record_b),
            &pair.record_b,
            &request,
            0,
            &output,
        );
        try pair.transport_b.startCall(std.testing.io, endpoint(&pair.record_a), &pair.record_a, &request, driver.monotonicMilliseconds(std.testing.io));
        try waitForDatagram(pair.transport_a.sockets.primary());
        // A challenge answers the cold request and a PONG the established one.
        var host = fault_io{ .send = .{ .socket = pair.transport_a.sockets.primary().handle } };
        const result = try driver.step(&pair.transport_a, host.io(), .{ .wait_max = .fromMilliseconds(10) });
        try std.testing.expectEqual(@as(?Transport.Failure, null), result.failure);
        try std.testing.expect(if (established) result.datagram.accepted == .request else result.datagram.accepted == .handshake);
        try std.testing.expectEqual(@as(usize, 1), host.send_calls);
        try std.testing.expectEqual(@as(usize, 1), result.expired_calls);
    }
}

test "transport fails a call whose handshake is not sent and counts a miss only for a refusal" {
    // A refusal fails only the call and counts a miss. Local resource pressure also reports a local
    // step failure and keeps the peer.
    for ([_]std.Io.net.Socket.SendError{ error.AddressFamilyUnsupported, error.SystemResources }) |send_failure| {
        var pair: Pair = undefined;
        try pair.init(std.testing.io, 1_000, false);
        defer pair.deinit();
        try pair.transport_a.engine.routing.upsertVerified(&endpoint(&pair.record_b), &pair.record_b, 0);
        pair.transport_a.engine.revalidation = .{};
        const started = try driver.step(&pair.transport_a, std.testing.io, .{});
        try std.testing.expect(started.datagram == .none and started.failure == null);
        try std.testing.expectEqual(@as(usize, 1), test_support.callCount(&pair.transport_a.engine.calls));
        test_support.pauseRevalidation(pair.transport_a.engine);
        const challenged = try driver.step(&pair.transport_b, std.testing.io, .{ .wait_max = .fromMilliseconds(10) });
        try std.testing.expect(challenged.failure == null and challenged.datagram == .accepted);
        var host = fault_io{ .send = .{ .socket = pair.transport_a.sockets.primary().handle }, .send_failure = send_failure };
        const unsent = try driver.step(&pair.transport_a, host.io(), .{ .wait_max = .fromMilliseconds(10) });
        try std.testing.expectEqual(if (send_failure == error.SystemResources) @as(?Transport.Error, error.SystemResources) else null, @as(?Transport.Error, if (unsent.failure) |failure| failure.cause else null));
        const dropped = &pair.transport_a.send_drops;
        const pressure = @backingInt(SocketPair.SendDrops.Reason.system_resources);
        try std.testing.expectEqual(@as(u64, @intFromBool(send_failure == error.SystemResources)), dropped.datagrams[pressure]);
        try std.testing.expectEqual(send_failure == error.SystemResources, dropped.bytes[pressure] > 0);
        try std.testing.expectEqual(@as(usize, 1), host.send_calls);
        const failed = unsent.datagram.accepted.call_failed;
        try std.testing.expectEqual(endpoint(&pair.record_b), failed.peer);
        try std.testing.expectEqual(Engine.CallSource.revalidation, failed.source);
        try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&pair.transport_a.engine.calls));
        try std.testing.expectEqual(send_failure == error.SystemResources, pair.transport_a.engine.routing.get(&pair.record_b.node_id) != null);
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.expire(unsent.now_ms + 2_000));
    }
}

test "discovery ready steps expire calls with no eligible socket and preserve late arrivals" {
    var pair: Pair = undefined;
    try pair.init(std.testing.io, 1, true);
    defer pair.deinit();
    var output: [1280]u8 = undefined;
    _ = try pair.transport_a.engine.startCall(endpoint(&pair.record_b), &pair.record_b, &.{ .ping = .{
        .request_id = try .init(&.{0x55}),
        .enr_sequence = pair.record_a.sequence,
    } }, 0, &output);
    var faults: fault_io = .{ .receive = .{} };
    var eligible: [2]bool = @splat(false);
    const result = try pair.transport_a.advance(faults.io(), driver.monotonicMilliseconds(faults.io()), pair.transport_a.receive(faults.io(), &eligible));
    try std.testing.expect(result.failure == null);
    try std.testing.expectEqual(@as(usize, 1), result.expired_calls);
    try std.testing.expectEqual(@as(usize, 0), faults.receive_calls);
    try pair.transport_b.sockets.sendTo(std.testing.io, pair.transport_a.sockets.localAddress(), null, &.{0xff}, 1280);
    const late = try pair.transport_a.advance(faults.io(), driver.monotonicMilliseconds(faults.io()), pair.transport_a.receive(faults.io(), &eligible));
    try std.testing.expect(late.datagram == .none and late.failure == null);
    try std.testing.expectEqual(@as(usize, 0), faults.receive_calls);
    try waitForDatagram(pair.transport_a.sockets.primary());
    eligible = .{ true, false };
    const next = try pair.transport_a.advance(std.testing.io, driver.monotonicMilliseconds(std.testing.io), pair.transport_a.receive(std.testing.io, &eligible));
    try std.testing.expect(next.datagram == .rejected and next.failure == null);
    try std.testing.expectEqual(@as(usize, 0), next.expired_calls);
}

test "discovery ready steps retain one family mask through the drain" {
    const key = try keyPair(0x66);
    var sockets = try SocketPair.bind(std.testing.io, .{ .dual = .{ .ip4 = .loopback(0), .ip6 = .loopback(0) } });
    var owned = true;
    defer if (owned) sockets.close(std.testing.io);
    const record = try enr.Record.initTrusted(&key, 1, sockets.localAddress());
    var engine: Engine = undefined;
    try engine.init(std.testing.allocator, key, record, .{ .ip_mode = sockets.mode() }, &test_support.seed(0x66));
    defer engine.deinit(std.testing.allocator);
    var transport: Transport = undefined;
    transport.init(&engine, sockets);
    owned = false;
    defer transport.deinit(std.testing.io);
    const addresses = transport.sockets.localAddresses();
    for (addresses, transport.sockets.values) |address, socket| {
        try transport.sockets.sendTo(std.testing.io, address.?, null, &.{0xff}, 1280);
        try waitForDatagram(socket.?);
    }
    var faults: fault_io = .{ .receive = .{ .socket = transport.sockets.values[1].?.handle } };
    var eligible: [2]bool = .{ true, false };
    const first = try transport.advance(faults.io(), driver.monotonicMilliseconds(faults.io()), transport.receive(faults.io(), &eligible));
    try std.testing.expect(first.datagram == .rejected and first.failure == null);
    const empty = try transport.advance(faults.io(), driver.monotonicMilliseconds(faults.io()), transport.receive(faults.io(), &eligible));
    try std.testing.expect(empty.datagram == .none and empty.failure == null);
    try std.testing.expectEqual([2]bool{ false, false }, eligible);
    const reads = faults.receive_calls;
    _ = try transport.advance(faults.io(), driver.monotonicMilliseconds(faults.io()), transport.receive(faults.io(), &eligible));
    try std.testing.expectEqual(reads, faults.receive_calls);
    eligible = .{ false, true };
    const next = try transport.advance(std.testing.io, driver.monotonicMilliseconds(std.testing.io), transport.receive(std.testing.io, &eligible));
    try std.testing.expect(next.datagram == .rejected and next.failure == null);
}

test "lookup over loopback sockets walks a chain of seeds to its target" {
    const node_count = 5;
    const io = std.testing.io;
    const config = Engine.Config{
        .session_capacity = 4,
        .call_capacity = 4,
        .call_timeout_ms = 1_000,
        .challenge_timeout_ms = 1_000,
        .session_idle_timeout_ms = std.math.maxInt(u64),
    };
    var engines: [node_count]Engine = undefined;
    var transports: [node_count]Transport = undefined;
    var records: [node_count]enr.Record = undefined;
    var initialized: usize = 0;
    defer for (transports[0..initialized], engines[0..initialized]) |*transport, *engine| {
        transport.deinit(io);
        engine.deinit(std.testing.allocator);
    };
    for (&engines, &transports, &records, 0..) |*engine, *transport, *record, index| {
        const key = try keyPair(@intCast(0x31 + index));
        var sockets = try SocketPair.bind(io, .single(.{ .ip4 = .loopback(0) }));
        var owned = true;
        defer if (owned) sockets.close(io);
        record.* = try enr.Record.initTrusted(&key, 1, sockets.localAddress());
        var engine_config = config;
        engine_config.ip_mode = sockets.mode();
        try engine.init(std.testing.allocator, key, record.*, engine_config, &test_support.seed(@intCast(0x31 + index)));
        transport.init(engine, sockets);
        test_support.pauseRevalidation(engine);
        owned = false;
        initialized += 1;
    }
    const target = records[node_count - 1].node_id;
    for (0..node_count - 1) |index| {
        const next = &records[index + 1];
        if (index > 0) {
            const requested = Lookup.requestDistances(&target, &records[index].node_id);
            try std.testing.expect(std.mem.findScalar(u16, &requested, types.logDistance(&records[index].node_id, &next.node_id)) != null);
        }
        _ = try transports[index].engine.routing.upsertVerified(&endpoint(next), next, 0);
    }

    const origin = &transports[0];
    try std.testing.expectEqual(@as(usize, 1), try origin.engine.startLookup(target, null, null));
    var finished: ?Engine.LookupResult = null;
    for (0..200) |_| {
        const stepped = try driver.step(origin, io, .{ .wait_max = .fromMilliseconds(5) });
        try std.testing.expect(stepped.failure == null);
        if (stepped.lookup_finished) |summary| {
            finished = summary;
            break;
        }
        for (transports[1..]) |*transport| {
            const answered = try driver.step(transport, io, .{ .wait_max = .fromMilliseconds(5) });
            try std.testing.expect(answered.failure == null);
        }
    }
    const summary = finished orelse return error.TestUnexpectedResult;
    try std.testing.expectEqual(Lookup.FinishReason.exhausted, summary.reason);
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&origin.engine.calls));
    try std.testing.expectEqual(@as(u16, node_count - 1), summary.candidate_count);
    try std.testing.expectEqual(@as(u16, node_count - 1), summary.succeeded_count);
    for (records[1..]) |*record| {
        try std.testing.expect(origin.engine.routing.get(&record.node_id) != null);
    }
}
