const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const message = @import("wire/message.zig");
const constants = @import("wire/constants.zig");
const types = @import("types.zig");
const test_support = @import("test_support.zig");

const fakeEndpoint = test_support.fakeEndpoint;

test "one active call per peer uses stale-safe handles" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const ping = pingRequest(1);
    const first = try begin(&table, peer, &ping, 10);
    try std.testing.expectError(error.PeerBusy, begin(&table, peer, &ping, 10));
    var moved_peer = peer;
    moved_peer.address.ip4.port = 9_101;
    try std.testing.expectError(
        error.PeerBusy,
        begin(&table, moved_peer, &ping, 10),
    );
    try std.testing.expect(table.cancel(first));
    const second = try begin(&table, peer, &ping, 10);
    try std.testing.expect(first.generation != second.generation);
    try std.testing.expect(table.requestBytes(first) == null);
    try std.testing.expect(!table.cancel(first));
}

test "active calls own encoded request bytes and track challenge nonce" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    var portal_protocol = [_]u8{ 'p', 'o', 'r', 't', 'a', 'l' };
    var payload = [_]u8{ 1, 2, 3 };
    const request = message.Message{ .talk_request = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .protocol = &portal_protocol,
        .request = &payload,
    } };
    const nonce = @as([12]u8, @splat(0x11));
    const handle = try begin(&table, peer, &request, 10);
    @memset(&portal_protocol, 0);
    @memset(&payload, 0);
    var scratch: message.DecodeScratch = .{};
    const stored = try message.Message.decode(table.requestBytes(handle).?, &scratch);
    try std.testing.expectEqualSlices(u8, "portal", stored.talk_request.protocol);
    try std.testing.expectEqualSlices(u8, &.{ 1, 2, 3 }, stored.talk_request.request);
    table.markSent(handle, &nonce);
    try std.testing.expectEqual(
        handle,
        (try table.matchChallenge(peer.address, &nonce, 9)).?,
    );
    try std.testing.expectEqual(
        handle,
        (try table.matchChallenge(peer.address, &nonce, 9)).?,
    );
    try std.testing.expectEqual(
        handle,
        (try table.acceptChallenge(peer.address, &nonce, 9, 20)).?,
    );
    try std.testing.expectEqual(@as(?u64, 20), table.nextDeadlineMs());
    try std.testing.expectError(
        error.HandshakeAttempted,
        table.matchChallenge(peer.address, &nonce, 9),
    );
    try std.testing.expectError(
        error.HandshakeAttempted,
        table.acceptChallenge(peer.address, &nonce, 9, 25),
    );
    try std.testing.expectError(
        error.HandshakeAttempted,
        table.acceptChallenge(peer.address, &nonce, 19, 25),
    );
    try std.testing.expect((try table.acceptChallenge(peer.address, &nonce, 20, 25)) == null);
    try std.testing.expectEqual(@as(?u64, 20), table.nextDeadlineMs());
}

test "active calls reject zero and excessive configured capacities" {
    var table: ActiveCalls = undefined;
    try std.testing.expectError(
        error.InvalidCapacity,
        table.init(std.testing.allocator, 0),
    );
    try std.testing.expectError(
        error.InvalidCapacity,
        table.init(std.testing.allocator, ActiveCalls.capacity_max + 1),
    );
}

test "response matching validates request ID and NODES packet count before mutation" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const nonce = @as([12]u8, @splat(0x11));
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &nonce);
    const wrong_id = nodesResponse(2, 2);
    try std.testing.expectError(
        error.RequestIdMismatch,
        accept(&table, peer, &wrong_id, 99, &.{}),
    );

    const first = nodesResponse(1, 2);
    const first_result = try accept(&table, peer, &first, 98, &.{});
    try std.testing.expectEqual(handle, first_result.handle);
    try std.testing.expect(!first_result.terminal);
    const inconsistent = nodesResponse(1, 3);
    try std.testing.expectError(
        error.InvalidResponseCount,
        accept(&table, peer, &inconsistent, 99, &.{}),
    );
    const second = nodesResponse(1, 2);
    const second_result = try accept(&table, peer, &second, 99, &.{});
    try std.testing.expect(second_result.terminal);
    try std.testing.expectEqual(@as(usize, 0), table.count());
}

test "a NODES total of zero is one response" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));
    const only = try accept(&table, peer, &nodesResponse(1, 0), 1, &.{});
    try std.testing.expect(only.terminal);
    try std.testing.expectEqual(@as(usize, 0), table.count());
}

test "a NODES total above the packet cap is clamped to the cap" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));
    const first = try accept(&table, peer, &nodesResponse(1, types.findnode_response_packets_max + 1), 1, &.{});
    try std.testing.expect(!first.terminal);
    try std.testing.expectError(
        error.InvalidResponseCount,
        accept(&table, peer, &nodesResponse(1, types.findnode_response_packets_max - 1), 2, &.{}),
    );
    try std.testing.expectError(error.InvalidResponseCount, accept(&table, peer, &nodesResponse(1, 0), 2, &.{}));
    for (2..types.findnode_response_packets_max + 1) |fragment| {
        try std.testing.expectEqual(@as(usize, 1), table.count());
        const result = try accept(&table, peer, &nodesResponse(1, std.math.maxInt(u64)), fragment, &.{});
        try std.testing.expectEqual(fragment == types.findnode_response_packets_max, result.terminal);
    }
    try std.testing.expectEqual(@as(usize, 0), table.count());
}

test "expiry is bounded by caller output and removes exact generations" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 2);
    defer table.deinit(std.testing.allocator);
    const ping = pingRequest(1);
    const first = try begin(&table, fakeEndpoint(1, 9_001), &ping, 10);
    _ = try begin(&table, fakeEndpoint(2, 9_002), &ping, 10);
    var expired: [1]ActiveCalls.Expired = undefined;
    try std.testing.expectEqual(@as(usize, 1), table.expire(10, &expired));
    try std.testing.expectEqual(first, expired[0].handle);
    try std.testing.expectEqual(ActiveCalls.Source.direct, expired[0].source);
    try std.testing.expectEqual(@as(usize, 1), table.count());
    try std.testing.expectEqual(@as(?u64, 10), table.nextDeadlineMs());
    try std.testing.expectEqual(@as(usize, 1), table.expire(10, &expired));
    try std.testing.expectEqual(ActiveCalls.Source.direct, expired[0].source);
    try std.testing.expectEqual(@as(usize, 0), table.count());
    try std.testing.expectEqual(@as(?u64, null), table.nextDeadlineMs());
}

test "expected endpoints and cached deadlines follow call lifetimes" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const ping = pingRequest(1);
    const handle = try begin(&table, peer, &ping, 150);
    table.markSent(handle, &(@as([12]u8, @splat(1))));
    try std.testing.expectEqual(@as(?u64, 150), table.nextDeadlineMs());
    try std.testing.expect(table.expectsResponseFrom(&peer.address, 149));
    var other_port = peer.address;
    other_port.ip4.port += 1;
    try std.testing.expect(!table.expectsResponseFrom(&other_port, 149));
    try std.testing.expect(!table.expectsResponseFrom(&peer.address, 150));

    const second = try begin(&table, fakeEndpoint(2, 9_002), &ping, 120);
    try std.testing.expectEqual(@as(?u64, 120), table.nextDeadlineMs());
    try std.testing.expect(table.cancel(second));
    try std.testing.expectEqual(@as(?u64, 150), table.nextDeadlineMs());
    try std.testing.expect(table.cancel(handle));
    try std.testing.expect(!table.expectsResponseFrom(&peer.address, 149));
    try std.testing.expect(table.nextDeadlineMs() == null);
}

test "FINDNODE caps the records of one exchange" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(0, 9_001);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));

    var node_ids: [types.findnode_result_max]types.NodeId = undefined;
    for (&node_ids, 0..) |*node_id, index| {
        node_id.* = @as([32]u8, @splat(0));
        node_id[0] = 0x80;
        node_id[31] = @intCast(index);
        try std.testing.expect(table.wantsNode(handle, node_id, node_ids[0..index]));
    }
    var extra_id = @as([32]u8, @splat(0));
    extra_id[0] = 0x80;
    extra_id[31] = types.findnode_result_max;
    try std.testing.expect(!table.wantsNode(handle, &extra_id, &node_ids));

    var raw: [types.findnode_result_max][]const u8 = undefined;
    @memset(&raw, &.{});
    const response = message.Message{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 2,
        .enrs = &raw,
    } };
    const result = try accept(&table, peer, &response, 99, &node_ids);
    try std.testing.expect(result.terminal);
    try std.testing.expectEqual(@as(usize, 0), table.count());
}

test "FINDNODE filters unsolicited and duplicate node IDs" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(0, 9_001);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));
    const valid = [_]u8{0x80} ++ (@as([31]u8, @splat(0)));
    const second_valid = [_]u8{0x80} ++ (@as([30]u8, @splat(0))) ++ [_]u8{1};
    const unsolicited = [_]u8{0x40} ++ (@as([31]u8, @splat(0)));
    try std.testing.expect(table.wantsNode(handle, &valid, &.{}));
    try std.testing.expect(!table.wantsNode(handle, &unsolicited, &.{}));
    try std.testing.expect(!table.wantsNode(handle, &valid, &.{valid}));

    const raw = [_][]const u8{&.{}};
    const response = message.Message{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 2,
        .enrs = &raw,
    } };
    const first = try accept(&table, peer, &response, 98, &.{valid});
    try std.testing.expect(!first.terminal);
    try std.testing.expect(!table.wantsNode(handle, &valid, &.{}));
    try std.testing.expect(table.wantsNode(handle, &second_valid, &.{}));
}

test "match rejects duplicate NODES response nonce" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(0, 9_001);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &.{256},
    } };
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));
    const response = nodesResponse(1, 2);
    const duplicate_nonce = @as([12]u8, @splat(0x22));
    const matched = try table.match(peer, &response, &duplicate_nonce, 98);
    const first = table.accept(matched, &response, &.{}, &duplicate_nonce);
    try std.testing.expect(!first.terminal);
    try std.testing.expectError(
        error.DuplicateResponse,
        table.match(peer, &response, &duplicate_nonce, 99),
    );
}

test "begin refuses a message that is not a request" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const pong = message.Message{ .pong = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .enr_sequence = 1,
        .recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } },
        .recipient_port = 9_001,
    } };
    try std.testing.expectError(
        error.InvalidRequest,
        begin(&table, fakeEndpoint(1, 9_001), &pong, 10),
    );
}

test "responses at the deadline are not published" {
    var table: ActiveCalls = undefined;
    try table.init(std.testing.allocator, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const request = pingRequest(1);
    const handle = try begin(&table, peer, &request, 100);
    table.markSent(handle, &(@as([12]u8, @splat(0x11))));
    const response = message.Message{ .pong = .{
        .request_id = request.ping.request_id,
        .enr_sequence = 1,
        .recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } },
        .recipient_port = 9_001,
    } };
    try std.testing.expectError(
        error.CallExpired,
        accept(&table, peer, &response, 100, &.{}),
    );
    try std.testing.expectEqual(@as(usize, 1), table.count());
}

fn begin(
    table: *ActiveCalls,
    peer: types.Endpoint,
    request: *const message.Message,
    deadline_ms: u64,
) !ActiveCalls.Handle {
    const remote_record = test_support.fakeRecord(peer.node_id, peer.address, 1);
    return table.begin(
        .direct,
        peer,
        &remote_record,
        request,
        deadline_ms,
        constants.ordinary_plaintext_size_max,
    );
}

fn accept(
    table: *ActiveCalls,
    peer: types.Endpoint,
    response: *const message.Message,
    now_ms: u64,
    node_ids: []const types.NodeId,
) !ActiveCalls.Matched {
    var nonce = @as([12]u8, @splat(0));
    std.mem.writeInt(u64, nonce[0..8], now_ms, .big);
    const handle = try table.match(peer, response, &nonce, now_ms);
    return table.accept(handle, response, node_ids, &nonce);
}

fn pingRequest(id: u8) message.Message {
    return .{ .ping = .{
        .request_id = message.RequestId.init(&.{id}) catch unreachable,
        .enr_sequence = 1,
    } };
}

fn nodesResponse(id: u8, total: u64) message.Message {
    return .{ .nodes = .{
        .request_id = message.RequestId.init(&.{id}) catch unreachable,
        .total = total,
        .enrs = &.{},
    } };
}
