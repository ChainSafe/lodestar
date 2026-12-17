const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const Engine = @import("Engine.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const RoutingTable = @import("RoutingTable.zig");
const crypto = @import("identity/crypto.zig");
const enr = @import("identity/enr.zig");
const message = @import("wire/message.zig");
const packet = @import("wire/packet.zig");
const engine_session = @import("SessionStore.zig");
const test_support = @import("test_support.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const Admission = @import("Admission.zig");
const AddressPrefix = @import("udp").AddressPrefix;

const engineConfig = test_support.engineConfig;
const keyPair = test_support.keyPair;
const loopback = test_support.loopback;

const Pair = struct {
    address_a: types.Address,
    address_b: types.Address,
    record_a: enr.Record,
    record_b: enr.Record,
    node_a: Engine,
    node_b: Engine,
    a_to_b: [1_280]u8,
    b_to_a: [1_280]u8,
    scratch_a: Engine.Scratch,
    scratch_b: Engine.Scratch,

    const Recovery = struct {
        started: Engine.StartResult,
        handshake_length: u16,
    };

    fn init(self: *Pair) !void {
        self.address_a = loopback(1, 9_001);
        self.address_b = loopback(2, 9_002);
        const key_a = try keyPair(0x11);
        const key_b = try keyPair(0x22);
        self.record_a = try enr.Record.initTrusted(&key_a, 1, self.address_a);
        self.record_b = try enr.Record.initTrusted(&key_b, 1, self.address_b);
        try self.node_a.init(std.testing.allocator, key_a, self.record_a, engineConfig(), &test_support.seed(1));
        errdefer self.node_a.deinit(std.testing.allocator);
        try self.node_b.init(std.testing.allocator, key_b, self.record_b, engineConfig(), &test_support.seed(2));
        self.scratch_a = .{};
        self.scratch_b = .{};
    }

    fn deinit(self: *Pair) void {
        self.node_b.deinit(std.testing.allocator);
        self.node_a.deinit(std.testing.allocator);
    }

    fn beginRecovery(self: *Pair) !Recovery {
        const ping_message = self.ping(1);
        var too_small: [1]u8 = undefined;
        try std.testing.expectError(error.BufferTooSmall, self.node_a.startCall(
            self.peerB(),
            &self.record_b,
            &ping_message,
            1,
            &too_small,
        ));
        try std.testing.expectEqual(@as(usize, 0), self.node_a.calls.count());
        const started = try self.node_a.startCall(
            self.peerB(),
            &self.record_b,
            &ping_message,
            1,
            &self.a_to_b,
        );
        try std.testing.expectError(error.PeerBusy, self.node_a.startCall(
            self.peerB(),
            &self.record_b,
            &ping_message,
            1,
            &self.a_to_b,
        ));
        const challenge = try self.node_b.receive(self.a_to_b[0..started.packet_length], self.address_a, 2, &self.scratch_b, &self.b_to_a);
        try std.testing.expectEqual(@as(u16, 63), challenge.accepted.packet_length);
        const response = try self.node_a.receive(self.b_to_a[0..challenge.accepted.packet_length], self.address_b, 3, &self.scratch_a, &self.a_to_b);
        try std.testing.expect(response.accepted.packet_length > 63);
        const handshake_packet = try packet.decode(
            self.a_to_b[0..response.accepted.packet_length],
            &self.record_b.node_id,
            &self.scratch_b.channel.packet_decode,
        );
        try std.testing.expectEqualSlices(
            u8,
            &.{ 0, 0, 0, 1 },
            handshake_packet.static_header.nonce[0..4],
        );
        return .{ .started = started, .handshake_length = response.accepted.packet_length };
    }

    fn authenticate(self: *Pair, handshake_length: u16) !Engine.AuthenticatedRequest {
        const authenticated = try self.node_b.receive(self.a_to_b[0..handshake_length], self.address_a, 5, &self.scratch_b, &self.b_to_a);
        try std.testing.expect(authenticated.accepted.event == .request);
        try std.testing.expect(authenticated.accepted.event.request.record != null);
        try std.testing.expectEqual(
            self.record_a.node_id,
            authenticated.accepted.event.request.record.?.node_id,
        );
        try std.testing.expect(self.node_b.routing.contains(&self.record_a.node_id));
        try std.testing.expectEqual(@as(usize, 1), self.node_b.channel.sessions.sessions.count());
        try std.testing.expectEqual(@as(usize, 0), self.node_b.channel.sessions.challenges.items.len);
        return authenticated.accepted.event.request;
    }

    fn completePong(
        self: *Pair,
        started: Engine.StartResult,
        request: *const Engine.AuthenticatedRequest,
    ) !void {
        var response: OutboundResponse = .{};
        try self.node_b.prepareResponse(request, &response);
        var too_small: [1]u8 = undefined;
        try std.testing.expectError(
            error.BufferTooSmall,
            self.node_b.encodeNextResponse(
                &too_small,
                &response,
                6,
            ),
        );
        try std.testing.expect(!response.complete());
        const length = (try self.node_b.encodeNextResponse(
            &self.b_to_a,
            &response,
            6,
        )).?;
        const response_packet = try packet.decode(
            self.b_to_a[0..length],
            &self.record_a.node_id,
            &self.scratch_a.channel.packet_decode,
        );
        try std.testing.expectEqualSlices(
            u8,
            &.{ 0, 0, 0, 1 },
            response_packet.static_header.nonce[0..4],
        );
        try std.testing.expect(response.complete());
        try std.testing.expect((try self.node_b.encodeNextResponse(
            &self.b_to_a,
            &response,
            6,
        )) == null);
        const completed = try self.node_a.receive(self.b_to_a[0..length], self.address_b, 7, &self.scratch_a, &self.a_to_b);
        try std.testing.expect(completed.accepted.event == .response);
        try std.testing.expect(completed.accepted.event.response.matched.terminal);
        try std.testing.expectEqual(
            started.handle,
            completed.accepted.event.response.matched.handle,
        );
        const pong = completed.accepted.event.response.matched.response.pong;
        try std.testing.expectEqual(self.record_b.sequence, pong.enr_sequence);
        try std.testing.expectEqual(self.address_a.ip4.octets, pong.recipient_ip.ip4);
        try std.testing.expectEqual(self.address_a.ip4.port, pong.recipient_port);
        try std.testing.expect(self.node_a.routing.contains(&self.record_b.node_id));
        try std.testing.expectEqual(@as(?u64, 7), self.node_a.routing.get(&self.record_b.node_id).?.last_verified_ms);

        var records: [2]enr.Record = undefined;
        const distance = types.logDistance(&self.record_a.node_id, &self.record_b.node_id);
        const selected = try self.node_a.routing.findNodes(self.node_a.localRecord(), self.address_b, &.{ 0, distance }, &records);
        try std.testing.expectEqual(@as(usize, 2), selected.len);
        try std.testing.expectEqual(self.record_a.node_id, selected[0].node_id);
        try std.testing.expectEqual(self.record_b.node_id, selected[1].node_id);
    }

    fn ping(self: *const Pair, id: u8) message.Message {
        return .{ .ping = .{
            .request_id = message.RequestId.init(&.{id}) catch unreachable,
            .enr_sequence = self.record_a.sequence,
        } };
    }

    fn peerA(self: *const Pair) types.Endpoint {
        return .{ .node_id = self.record_a.node_id, .address = self.address_a };
    }

    fn peerB(self: *const Pair) types.Endpoint {
        return .{ .node_id = self.record_b.node_id, .address = self.address_b };
    }
};

test "NODES with only malformed ENRs completes without publishing records" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{256} } };
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    const received = try receiveMalformedNodes(&pair);
    try std.testing.expect(received == .accepted);
    try std.testing.expectEqual(started.handle, received.accepted.event.response.matched.handle);
    try std.testing.expect(received.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 0), received.accepted.event.response.node_records.len);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    try std.testing.expect(!pair.node_a.calls.cancel(started.handle));
}

test "NODES skips invalid records without hiding later valid identities" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const distance = types.logDistance(&pair.record_b.node_id, &pair.record_a.node_id);
    const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{ 0, distance } } };
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);

    var corrupt = pair.record_b.bytes;
    corrupt[10] ^= 1;
    const bad_signature = corrupt[0..pair.record_b.length];
    try std.testing.expectEqual(pair.record_b.node_id, try enr.Record.unverifiedNodeId(bad_signature));
    try std.testing.expectError(error.InvalidSignature, enr.Record.init(bad_signature));
    // Keep the RLP framing intact but encode the UDP port with a leading zero.
    // This remains invalid to the strict identity parser, not a valid ENR we publish.
    var noncanonical = pair.record_b.bytes;
    noncanonical[pair.record_b.length - 2] = 0;
    noncanonical[pair.record_b.length - 1] = 80;
    const bad_port = noncanonical[0..pair.record_b.length];
    try std.testing.expectError(error.InvalidRecord, enr.Record.unverifiedNodeId(bad_port));
    try std.testing.expectError(error.InvalidRecord, enr.Record.init(bad_port));

    const response: message.Message = .{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 2,
        .enrs = &.{ &.{0xc0}, bad_port, bad_signature, pair.record_b.slice(), pair.record_b.slice(), pair.record_a.slice() },
    } };
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const sealed = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), try response.encode(&plaintext_buffer), pair.node_b.csprng.random(), 2);
    const length = sealed.packet_length;
    const first = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(first == .accepted);
    const accepted = first.accepted.event.response;
    try std.testing.expectEqual(started.handle, accepted.matched.handle);
    try std.testing.expect(!accepted.matched.terminal);
    try std.testing.expectEqual(@as(usize, 2), accepted.node_records.len);
    try std.testing.expectEqual(pair.record_b.node_id, accepted.node_records[0].node_id);
    try std.testing.expectEqual(pair.record_a.node_id, accepted.node_records[1].node_id);
    try std.testing.expectEqual(@as(usize, 2), accepted.matched.response.nodes.enrs.len);
    try std.testing.expectEqualSlices(u8, pair.record_b.slice(), accepted.matched.response.nodes.enrs[0]);
    try std.testing.expectEqualSlices(u8, pair.record_a.slice(), accepted.matched.response.nodes.enrs[1]);
    const record_stage = @backingInt(Admission.Stage.record);
    // The bad signature is charged, but malformed identities and duplicates are not.
    const charged = 3 + 3 * Admission.record_global_quota.interval_ms;
    try std.testing.expectEqual(@as(u64, charged), pair.node_a.admission.global[record_stage].charged_until_ms);
    const replay = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 4, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.duplicate_response, replay.rejected);
    try std.testing.expectEqual(@as(u64, charged), pair.node_a.admission.global[record_stage].charged_until_ms);

    // A fresh fragment with no usable records still finishes the two-packet response.
    const last_response: message.Message = .{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 2,
        .enrs = &.{ &.{0xc0}, bad_port, bad_signature, pair.record_b.slice() },
    } };
    const last_sealed = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), try last_response.encode(&plaintext_buffer), pair.node_b.csprng.random(), 5);
    const last_length = last_sealed.packet_length;
    const last = try pair.node_a.receive(pair.b_to_a[0..last_length], pair.address_b, 6, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(last == .accepted);
    try std.testing.expect(last.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 0), last.accepted.event.response.node_records.len);
    try std.testing.expectEqual(@as(usize, 0), last.accepted.event.response.matched.response.nodes.enrs.len);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    try std.testing.expectEqual(@as(u64, charged), pair.node_a.admission.global[record_stage].charged_until_ms);
}

test "unsolicited NODES fails before record validation" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const received = try receiveMalformedNodes(&pair);
    try std.testing.expectEqual(types.RejectReason.unsolicited_response, received.rejected);
    const record_stage = @backingInt(Admission.Stage.record);
    try std.testing.expectEqual(@as(u64, 0), pair.node_a.admission.global[record_stage].charged_until_ms);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
}

fn receiveMalformedNodes(pair: *Pair) !Engine.Outcome {
    const response: message.Message = .{ .nodes = .{
        .request_id = try .init(&.{1}),
        .total = 1,
        .enrs = &.{&.{0xc0}},
    } };
    var buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const plaintext = try response.encode(&buffer);
    const sealed = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), plaintext, pair.node_b.csprng.random(), 2);
    return pair.node_a.receive(pair.b_to_a[0..sealed.packet_length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
}

test "inbound authentication retains contacts without verifying liveness or changing selection origin" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const request = try pair.authenticate(recovery.handshake_length);
    const incoming = pair.node_b.routing.get(&pair.record_a.node_id).?;
    try std.testing.expectEqual(@as(?u64, null), incoming.last_verified_ms);
    try std.testing.expectEqual(.incoming, incoming.direction);
    var records: [1]enr.Record = undefined;
    const distance = types.logDistance(&pair.record_b.node_id, &pair.record_a.node_id);
    try std.testing.expectEqual(@as(usize, 0), (try pair.node_b.routing.findNodes(pair.node_b.localRecord(), pair.address_a, &.{distance}, &records)).len);
    try pair.completePong(recovery.started, &request);

    // Pinging back verifies liveness, not independent outgoing selection.
    const ping = pair.ping(2);
    const started = try pair.node_b.startCall(pair.peerA(), &pair.record_a, &ping, 8, &pair.b_to_a);
    const received = try pair.node_a.receive(pair.b_to_a[0..started.packet_length], pair.address_b, 9, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(received.accepted.event == .request);
    try std.testing.expectEqual(@as(?u64, 7), pair.node_a.routing.get(&pair.record_b.node_id).?.last_verified_ms);
    var response: OutboundResponse = .{};
    try pair.node_a.prepareResponse(&received.accepted.event.request, &response);
    const length = (try pair.node_a.encodeNextResponse(&pair.a_to_b, &response, 10)).?;
    const completed = try pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 11, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(started.handle, completed.accepted.event.response.matched.handle);
    const verified = pair.node_b.routing.get(&pair.record_a.node_id).?;
    try std.testing.expectEqual(@as(?u64, 11), verified.last_verified_ms);
    try std.testing.expectEqual(.incoming, verified.direction);
    try std.testing.expectEqual(@as(usize, 1), (try pair.node_b.routing.findNodes(pair.node_b.localRecord(), pair.address_a, &.{distance}, &records)).len);
}

test "paired engines recover a session and complete one call without queues" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &request);
}

test "paired engines return the local record for FINDNODE distance zero" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const handshake_request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &handshake_request);

    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x04}),
        .distances = &.{0},
    } };
    const started = try pair.node_b.startCall(
        pair.peerA(),
        &pair.record_a,
        &request,
        8,
        &pair.b_to_a,
    );
    const received = try pair.node_a.receive(pair.b_to_a[0..started.packet_length], pair.address_b, 9, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(received.accepted.event == .request);
    var response: OutboundResponse = .{};
    try pair.node_a.prepareResponse(
        &received.accepted.event.request,
        &response,
    );
    const response_length = (try pair.node_a.encodeNextResponse(
        &pair.a_to_b,
        &response,
        10,
    )).?;
    try std.testing.expect(response.complete());
    const completed = try pair.node_b.receive(pair.a_to_b[0..response_length], pair.address_a, 11, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(completed.accepted.event == .response);
    try std.testing.expectEqual(
        started.handle,
        completed.accepted.event.response.matched.handle,
    );
    try std.testing.expectEqual(
        @as(usize, 1),
        completed.accepted.event.response.node_records.len,
    );
    try std.testing.expectEqual(
        pair.record_a.node_id,
        completed.accepted.event.response.node_records[0].node_id,
    );
}

test "paired engines answer FINDNODE after skipping invalid distances" {
    for ([_]struct { plaintext: []const u8, distances: []const u16 }{
        .{ .plaintext = &.{ 0x03, 0xc7, 0x01, 0xc5, 0x82, 0x01, 0x01, 0x80, 0x80 }, .distances = &.{0} },
        .{ .plaintext = &.{ 0x03, 0xc9, 0x01, 0xc7, 0x82, 0x01, 0x01, 0x83, 0x01, 0x00, 0x00 }, .distances = &.{} },
    }) |case| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
        test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
        const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{0} } };
        const started = try pair.node_b.startCall(pair.peerA(), &pair.record_a, &request, 1, &pair.b_to_a);
        // Bypass strict local construction to model a remote request with invalid values.
        const sealed = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), case.plaintext, pair.node_b.csprng.random(), 2);
        const received = try pair.node_a.receive(pair.b_to_a[0..sealed.packet_length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
        try std.testing.expect(received == .accepted);
        try std.testing.expectEqualSlices(u16, case.distances, received.accepted.event.request.message.find_node.distances);
        var response: OutboundResponse = .{};
        try pair.node_a.prepareResponse(&received.accepted.event.request, &response);
        const length = (try pair.node_a.encodeNextResponse(&pair.a_to_b, &response, 4)).?;
        try std.testing.expect(response.complete());
        const completed = try pair.node_b.receive(pair.a_to_b[0..length], pair.address_a, 5, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expect(completed == .accepted);
        const result = completed.accepted.event.response;
        try std.testing.expectEqual(started.handle, result.matched.handle);
        try std.testing.expect(result.matched.terminal);
        try std.testing.expectEqual(@as(u64, 1), result.matched.response.nodes.total);
        try std.testing.expectEqual(case.distances.len, result.node_records.len);
        try std.testing.expectEqual(case.distances.len, result.matched.response.nodes.enrs.len);
        if (case.distances.len != 0) try std.testing.expectEqual(pair.record_a.node_id, result.node_records[0].node_id);
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.calls.count());
    }
}

test "paired engines filter NODES records by the requested distance" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const handshake_request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &handshake_request);

    const requested_distance = types.logDistance(
        &pair.record_b.node_id,
        &pair.record_a.node_id,
    );
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x03}),
        .distances = &.{requested_distance},
    } };
    const started = try pair.node_a.startCall(
        pair.peerB(),
        &pair.record_b,
        &request,
        12,
        &pair.a_to_b,
    );
    const received = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 13, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(received.accepted.event == .request);

    const raw_records = [_][]const u8{ pair.record_a.slice(), pair.record_b.slice() };
    const response = message.Message{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 1,
        .enrs = &raw_records,
    } };
    const response_length = try pair.node_b.encodeResponse(
        &pair.b_to_a,
        pair.peerA(),
        &response,
        14,
    );
    const completed = try pair.node_a.receive(pair.b_to_a[0..response_length], pair.address_b, 15, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(completed.accepted.event == .response);
    try std.testing.expectEqual(
        @as(usize, 1),
        completed.accepted.event.response.node_records.len,
    );
    try std.testing.expectEqual(
        pair.record_a.node_id,
        completed.accepted.event.response.node_records[0].node_id,
    );
    try std.testing.expectEqual(
        @as(usize, 1),
        completed.accepted.event.response.matched.response.nodes.enrs.len,
    );
}

test "paired engines expire an unanswered call over an established session" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const handshake_request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &handshake_request);

    const ping_message = pair.ping(2);
    const started = try pair.node_a.startCall(
        pair.peerB(),
        &pair.record_b,
        &ping_message,
        16,
        &pair.a_to_b,
    );
    const direct_packet = try packet.decode(
        pair.a_to_b[0..started.packet_length],
        &pair.record_b.node_id,
        &pair.scratch_b.channel.packet_decode,
    );
    try std.testing.expectEqualSlices(
        u8,
        &.{ 0, 0, 0, 2 },
        direct_packet.static_header.nonce[0..4],
    );
    const received = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 17, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, 0), received.accepted.packet_length);
    try std.testing.expect(received.accepted.event == .request);
    try std.testing.expect(received.accepted.event.request.record == null);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.expire(116));
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
}

test "engine reports source admission pressure without a local failure" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const sealed = try pair.node_a.channel.seal(&pair.a_to_b, pair.peerB(), "ping", pair.node_a.csprng.random(), 0);
    var source = pair.address_a;
    for (0..Admission.source_quota.burst) |i| {
        source.ip4.port = @intCast(9_000 + i);
        const outcome = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], source, 0, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(@as(u16, 63), outcome.accepted.packet_length);
    }
    source.ip4.port += 1;
    const limited = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], source, 249, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
    const recovered = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], source, 250, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, 63), recovered.accepted.packet_length);
}

test "sources other than a routing entry's recorded endpoint cannot spend the challenge share kept for routing entries" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const peer_a = pair.peerA();
    try std.testing.expect(try pair.node_b.routing.addKnown(&peer_a, &pair.record_a));
    const sealed = try pair.node_a.channel.seal(&pair.a_to_b, pair.peerB(), "ping", pair.node_a.csprng.random(), 0);
    const cold = pair.a_to_b[0..sealed.packet_length];
    var challenged: usize = 0;
    for (0..Admission.global_quota.burst + 1) |i| {
        const spoofed = test_support.address4(192, 0, 2, @intCast(i + 1), 9_001);
        const outcome = try pair.node_b.receive(cold, spoofed, 0, &pair.scratch_b, &pair.b_to_a);
        challenged += @intFromBool(outcome == .accepted);
    }
    try std.testing.expectEqual(@as(usize, Admission.global_quota.burst / 2), challenged);
    const known = try pair.node_b.receive(cold, pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), known.accepted.packet_length);
}

test "engine limits malformed packets without touching reply output" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    for (0..Admission.packet_source_quota.burst) |_| {
        const result = try pair.node_b.receive(&.{}, pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.malformed_packet, result.rejected);
    }
    @memset(&pair.b_to_a, 0xaa);
    @memset(&pair.scratch_b.channel.packet_decode.associated_data, 0xbb);
    const result = try pair.node_b.receive(&.{}, pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, result.rejected);
    try std.testing.expect(std.mem.allEqual(u8, &pair.b_to_a, 0xaa));
    try std.testing.expect(std.mem.allEqual(u8, &pair.scratch_b.channel.packet_decode.associated_data, 0xbb));
}

test "authenticated PING and FINDNODE do not spend packet credit after global exhaustion" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const ping = pair.ping(1);
    const sealed = try pair.node_a.channel.sealEstablished(&pair.a_to_b, pair.peerB(), try ping.encode(&plaintext_buffer), pair.node_a.csprng.random(), 10);
    // Four spoofed endpoints exhaust the global burst with real ordinary packets. None
    // matches the installed endpoint, so each must take the admitted challenge path.
    for (0..Admission.packet_global_quota.burst) |i| {
        const from = test_support.address4(192, 0, 2, @intCast(i / Admission.packet_source_quota.burst), 9_000);
        const outcome = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], from, 10, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expect(outcome == .accepted);
        try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), outcome.accepted.packet_length);
        try std.testing.expect(outcome.accepted.event == .none);
    }
    const unknown = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], loopback(3, 9_003), 10, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, unknown.rejected);
    var wrong_port = pair.address_a;
    wrong_port.ip4.port += 1;
    const moved = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], wrong_port, 10, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, moved.rejected);
    // Even a valid tag under a known key does not let another node id use this session.
    var unknown_id_packet: [1_280]u8 = undefined;
    const unknown_id = try packet.encodeOrdinary(&unknown_id_packet, .{
        .packet = .{
            .masking_iv = &(@as([16]u8, @splat(0x20))),
            .recipient_id = &pair.record_b.node_id,
            .nonce = &(@as([12]u8, @splat(0x30))),
            .write_key = &(@as([16]u8, @splat(0x55))),
            .plaintext = try ping.encode(&plaintext_buffer),
        },
        .source_id = &(@as([32]u8, @splat(0x77))),
    });
    const wrong_id = try pair.node_b.receive(unknown_id, pair.address_a, 10, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, wrong_id.rejected);
    const credit = pair.node_b.admission.global;
    const sources = pair.node_b.admission.sources.count();
    const find_node: message.Message = .{ .find_node = .{ .request_id = try .init(&.{2}), .distances = &.{0} } };
    var last_length: u16 = 0;
    for ([_]message.Message{ ping, find_node }) |request| {
        const ordinary = try pair.node_a.channel.sealEstablished(&pair.a_to_b, pair.peerB(), try request.encode(&plaintext_buffer), pair.node_a.csprng.random(), 10);
        last_length = ordinary.packet_length;
        const received = try pair.node_b.receive(pair.a_to_b[0..ordinary.packet_length], pair.address_a, 10, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expect(received == .accepted);
        try std.testing.expectEqual(@as(u16, 0), received.accepted.packet_length);
        try std.testing.expect(received.accepted.event == .request);
        try std.testing.expectEqual(pair.record_a.node_id, received.accepted.event.request.peer.node_id);
        try std.testing.expect(switch (request) {
            .ping => received.accepted.event.request.message == .ping,
            .find_node => received.accepted.event.request.message == .find_node,
            else => false,
        });
        try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
        try std.testing.expectEqual(sources, pair.node_b.admission.sources.count());
    }
    // Authentication is not freshness: captured request bytes still pass, now without
    // packet credit. The response matching/deduplication tests cover the other direction.
    const replay = try pair.node_b.receive(pair.a_to_b[0..last_length], pair.address_a, 11, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(replay == .accepted);
    try std.testing.expect(replay.accepted.event == .request);
    try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.expireSessions(1_010));
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.channel.sessions.expireSessions(1_011));
}

test "engine admits fragmented expected responses through unsolicited packet exhaustion" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request = message.Message{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{256} } };
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    _ = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    for (0..Admission.packet_global_quota.burst) |i| {
        const from = test_support.address4(192, 0, 2, @intCast(i), 9_000);
        const result = try pair.node_a.receive(&.{}, from, 3, &pair.scratch_a, &pair.a_to_b);
        try std.testing.expectEqual(types.RejectReason.malformed_packet, result.rejected);
    }
    var wrong_port = pair.address_b;
    wrong_port.ip4.port += 1;
    const wrong = try pair.node_a.receive(&.{}, wrong_port, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.admission_limited, wrong.rejected);
    const response = message.Message{ .nodes = .{ .request_id = request.find_node.request_id, .total = types.findnode_response_packets_max, .enrs = &.{} } };
    for (0..types.findnode_response_packets_max) |i| {
        const length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &response, 3);
        const received = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
        try std.testing.expectEqual(started.handle, received.accepted.event.response.matched.handle);
        try std.testing.expectEqual(i + 1 == types.findnode_response_packets_max, received.accepted.event.response.matched.terminal);
    }
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    const late = try pair.node_a.receive(&.{}, pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.admission_limited, late.rejected);
}

test "authenticated response settles after spoofed peer traffic exhausts response credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    const pong: message.Message = .{ .pong = .{
        .request_id = request.ping.request_id,
        .enr_sequence = pair.record_b.sequence,
        .recipient_ip = .{ .ip4 = pair.address_a.ip4.octets },
        .recipient_port = pair.address_a.ip4.port,
    } };
    const length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &pong, 2);
    pair.b_to_a[length - 1] ^= 1;
    for (0..Admission.packet_source_quota.burst) |_| {
        const spoof = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
        try std.testing.expect(spoof == .accepted);
        try std.testing.expect(spoof.accepted.event == .none);
        try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), spoof.accepted.packet_length);
    }
    const denied = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.admission_limited, denied.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.calls.count());
    const credit = pair.node_a.admission.global;
    try std.testing.expectEqual(@as(u64, 2 + Admission.packet_source_quota.burst * Admission.packet_global_quota.interval_ms), credit[@backingInt(Admission.Stage.response)].charged_until_ms);
    pair.b_to_a[length - 1] ^= 1;
    const response = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(response == .accepted);
    try std.testing.expect(response.accepted.event == .response);
    try std.testing.expectEqual(started.handle, response.accepted.event.response.matched.handle);
    try std.testing.expect(response.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    try std.testing.expectEqualDeep(credit, pair.node_a.admission.global);
    const replay = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.unsolicited_response, replay.rejected);
    try std.testing.expectEqualDeep(credit, pair.node_a.admission.global);
}

test "wrong tags from an established peer stay capped without refreshing the session" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request = pair.ping(1);
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const plaintext = try request.encode(&plaintext_buffer);
    const sealed = try pair.node_a.channel.sealEstablished(&pair.a_to_b, pair.peerB(), plaintext, pair.node_a.csprng.random(), 0);
    pair.a_to_b[sealed.packet_length - 1] ^= 1;
    for (0..Admission.packet_source_quota.burst) |_| {
        const received = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expect(received == .accepted);
        try std.testing.expect(received.accepted.event == .none);
        try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), received.accepted.packet_length);
    }
    const credit = pair.node_b.admission.global;
    const refused = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 24, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, refused.rejected);
    try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.channel.sessions.challenges.items.len);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.channel.sessions.expireSessions(1_000));
}

test "alternate session read key authenticates without spoofable admission credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    // Simulate simultaneous handshakes: the older key remains the alternate read key.
    test_support.installSession(&pair.node_b, pair.peerA(), 0x66);
    try std.testing.expectEqual(@as([16]u8, @splat(0x55)), pair.node_b.channel.sessions.get(pair.peerA()).?.alternate_read_key.?);
    for (0..Admission.packet_source_quota.burst) |_| {
        const junk = try pair.node_b.receive(&.{}, pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.malformed_packet, junk.rejected);
    }
    const credit = pair.node_b.admission.global;
    var plaintext: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const ping = pair.ping(1);
    const sealed = try pair.node_a.channel.sealEstablished(&pair.a_to_b, pair.peerB(), try ping.encode(&plaintext), pair.node_a.csprng.random(), 0);
    const received = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 0, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(received == .accepted);
    try std.testing.expect(received.accepted.event == .request);
    try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.challenges.items.len);
}

test "engine derives challenge storage from quotas and lifetime within the configured ceiling" {
    const key = try keyPair(0x11);
    const record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    for ([_]struct { config: Engine.Config, expected: usize }{
        .{ .config = .{}, .expected = 40 },
        .{ .config = .{ .challenge_timeout_ms = 1_001 }, .expected = 41 },
        .{ .config = .{ .challenge_capacity = 8 }, .expected = 8 },
    }) |case| {
        var engine: Engine = undefined;
        try engine.init(std.testing.allocator, key, record, case.config, &test_support.seed(1));
        defer engine.deinit(std.testing.allocator);
        try std.testing.expectEqual(case.expected, engine.channel.sessions.challenges.capacity);
    }
}

test "matched NODES consumes record credit before validation and retains the call on refusal" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request = message.Message{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{0} } };
    _ = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    var corrupt = pair.record_b.bytes;
    corrupt[10] ^= 1;
    const response = message.Message{ .nodes = .{ .request_id = request.find_node.request_id, .total = 1, .enrs = &.{corrupt[0..pair.record_b.length]} } };
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const plaintext = try response.encode(&plaintext_buffer);
    const sealed = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), plaintext, pair.node_b.csprng.random(), 1);
    for (0..2) |_| try std.testing.expect(pair.node_a.admission.allowRecords(&pair.address_b, types.findnode_result_max, 0));
    const refused = try pair.node_a.receive(pair.b_to_a[0..sealed.packet_length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.record_admission_limited, refused.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.calls.count());
    const admitted = try pair.node_a.receive(pair.b_to_a[0..sealed.packet_length], pair.address_b, 5, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(admitted == .accepted);
    try std.testing.expect(admitted.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 0), admitted.accepted.event.response.node_records.len);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    try std.testing.expectEqual(@as(u64, 33), pair.node_a.admission.global[@backingInt(Admission.Stage.record)].charged_until_ms);
}

test "authenticated NODES still gates valid ENR verification on record credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{0} } };
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    const nodes: message.Message = .{ .nodes = .{ .request_id = request.find_node.request_id, .total = 1, .enrs = &.{pair.record_b.slice()} } };
    const length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &nodes, 2);
    for (0..2) |_| try std.testing.expect(pair.node_a.admission.allowRecords(&pair.address_b, types.findnode_result_max, 0));
    for (0..Admission.packet_source_quota.burst) |_| try std.testing.expect(pair.node_a.admission.allow(.response, &pair.address_b, 2));
    const credit = pair.node_a.admission.global;
    const denied = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.record_admission_limited, denied.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.calls.count());
    try std.testing.expectEqualDeep(credit, pair.node_a.admission.global);
    // One record credit returns before any response credit does.
    const received = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 5, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(received == .accepted);
    try std.testing.expectEqual(started.handle, received.accepted.event.response.matched.handle);
    try std.testing.expect(received.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 1), received.accepted.event.response.node_records.len);
    try std.testing.expectEqual(pair.record_b.node_id, received.accepted.event.response.node_records[0].node_id);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    const record_stage = @backingInt(Admission.Stage.record);
    try std.testing.expectEqual(credit[record_stage].charged_until_ms + Admission.record_global_quota.interval_ms, pair.node_a.admission.global[record_stage].charged_until_ms);
    inline for (.{ Admission.Stage.packet, Admission.Stage.response, Admission.Stage.challenge, Admission.Stage.handshake }) |stage| {
        try std.testing.expectEqualDeep(credit[@backingInt(stage)], pair.node_a.admission.global[@backingInt(stage)]);
    }
}

test "NODES keeps the records verified before record credit ran out" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const other = try enr.Record.initTrusted(&try keyPair(0x33), 1, loopback(3, 9_003));
    const distance = types.logDistance(&pair.record_b.node_id, &other.node_id);
    const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{ 0, distance } } };
    _ = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    const nodes: message.Message = .{ .nodes = .{ .request_id = request.find_node.request_id, .total = 1, .enrs = &.{ pair.record_b.slice(), other.slice() } } };
    const length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &nodes, 2);
    for (0..2) |_| try std.testing.expect(pair.node_a.admission.allowRecords(&pair.address_b, types.findnode_result_max, 0));
    const received = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 5, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(received == .accepted);
    try std.testing.expect(received.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 1), received.accepted.event.response.node_records.len);
    try std.testing.expectEqual(pair.record_b.node_id, received.accepted.event.response.node_records[0].node_id);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
}

test "an existing session does not exempt valid handshakes from admission" {
    for ([_]Admission.Stage{ .packet, .handshake }) |stage| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        pair.node_b.channel.sessions.challenge_timeout_ms = 1_000;
        const recovery = try pair.beginRecovery();
        test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
        const burst = if (stage == .packet) Admission.packet_source_quota.burst - 1 else Admission.source_quota.burst;
        for (0..burst) |_| try std.testing.expect(pair.node_b.admission.allow(stage, &pair.address_a, 5));
        const credit = pair.node_b.admission.global;
        const challenge = pair.node_b.channel.sessions.findChallenge(pair.peerA()).?.*;
        try std.testing.expectEqual(@as(u8, 3), challenge.attempts_remaining);
        const denied = try pair.node_b.receive(pair.a_to_b[0..recovery.handshake_length], pair.address_a, 5, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.admission_limited, denied.rejected);
        try std.testing.expectEqualDeep(challenge, pair.node_b.channel.sessions.findChallenge(pair.peerA()).?.*);
        try std.testing.expectEqual(@as([16]u8, @splat(0x55)), pair.node_b.channel.sessions.get(pair.peerA()).?.value.read_key);
        try std.testing.expectEqual(credit[@backingInt(Admission.Stage.handshake)].charged_until_ms, pair.node_b.admission.global[@backingInt(Admission.Stage.handshake)].charged_until_ms);
        if (stage == .packet) try std.testing.expectEqualDeep(credit, pair.node_b.admission.global);
        // The unchanged, valid handshake succeeds when admission replenishes.
        const received = try pair.node_b.receive(pair.a_to_b[0..recovery.handshake_length], pair.address_a, 255, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expect(received == .accepted);
        try std.testing.expect(received.accepted.event == .request);
        try std.testing.expect(received.accepted.event.request.record != null);
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.challenges.items.len);
    }
}

test "WHOAREYOU recovery with an existing session still requires response admission" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    const ping = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping, 1, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), challenge.accepted.packet_length);
    for (0..Admission.packet_source_quota.burst) |_| try std.testing.expect(pair.node_a.admission.allow(.response, &pair.address_b, 2));
    const credit = pair.node_a.admission.global;
    const denied = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 2, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.admission_limited, denied.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.calls.count());
    try std.testing.expectEqual(@as([16]u8, @splat(0x55)), pair.node_a.channel.sessions.get(pair.peerB()).?.value.read_key);
    try std.testing.expectEqualDeep(credit, pair.node_a.admission.global);
    const recovered = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 27, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(recovered == .accepted);
    try std.testing.expectEqual(@as(?ActiveCalls.Handle, started.handle), recovered.accepted.call);
    try std.testing.expect(recovered.accepted.packet_length > constants.whoareyou_packet_size);
}

test "engine construction releases all allocations on partial failure" {
    const key = try keyPair(0x11);
    const record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    const Construction = struct {
        fn run(allocator: std.mem.Allocator, local_key: *const crypto.KeyPair, local_record: *const enr.Record) !void {
            var engine: Engine = undefined;
            try engine.init(allocator, local_key.*, local_record.*, engineConfig(), &test_support.seed(1));
            defer engine.deinit(allocator);
        }
    };
    try std.testing.checkAllAllocationFailures(std.testing.allocator, Construction.run, .{ &key, &record });
}

test "a cold packet during a pending challenge receives the same WHOAREYOU" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const ping_message = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 1, &pair.a_to_b);
    const first = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), first.accepted.packet_length);
    var first_challenge: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(&first_challenge, pair.b_to_a[0..constants.whoareyou_packet_size]);
    const challenge_stage = @backingInt(Admission.Stage.challenge);
    const charged_until_ms = pair.node_b.admission.global[challenge_stage].charged_until_ms;

    // A second request must be pointed at the first challenge, whose answer may be in flight.
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const second_ping = try pair.ping(2).encode(&plaintext_buffer);
    const sealed = try pair.node_a.channel.seal(&pair.a_to_b, pair.peerB(), second_ping, pair.node_a.csprng.random(), 3);
    @memset(&pair.b_to_a, 0);
    const second = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 4, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqualSlices(u8, &first_challenge, pair.b_to_a[0..second.accepted.packet_length]);
    try std.testing.expectEqual(charged_until_ms, pair.node_b.admission.global[challenge_stage].charged_until_ms);
    try std.testing.expectEqual(@as(usize, 1), pair.node_b.channel.sessions.challenges.items.len);
}

test "a session does not authenticate packets from another source address" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &request);

    const ping_message = pair.ping(2);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 8, &pair.a_to_b);
    const moved = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], loopback(3, 9_003), 9, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), moved.accepted.packet_length);
    try std.testing.expect(moved.accepted.event == .none);
}

test "TALKREQ and TALKRESP preserve an empty request ID" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const handshake_request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &handshake_request);

    const empty_id = try message.RequestId.init(&.{});
    const talk = message.Message{ .talk_request = .{ .request_id = empty_id, .protocol = "test-protocol", .request = "" } };
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &talk, 8, &pair.a_to_b);
    const received = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 9, &pair.scratch_b, &pair.b_to_a);
    const request = received.accepted.event.request;
    try std.testing.expectEqual(@as(usize, 0), request.message.talk_request.request_id.slice().len);

    const reply = message.Message{ .talk_response = .{ .request_id = empty_id, .response = "" } };
    const reply_length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &reply, 10);
    const completed = try pair.node_a.receive(pair.b_to_a[0..reply_length], pair.address_b, 11, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(started.handle, completed.accepted.event.response.matched.handle);
}

test "engine rejects a local record owned by another key" {
    const key_a = try keyPair(0x11);
    const key_b = try keyPair(0x22);
    const record_b = try enr.Record.initTrusted(&key_b, 1, loopback(2, 9_002));
    var invalid: Engine = undefined;
    try std.testing.expectError(
        error.InvalidLocalRecord,
        invalid.init(std.testing.allocator, key_a, record_b, .{}, &test_support.seed(1)),
    );
}

test "cold oversized requests fail before transmission" {
    const key = try keyPair(0x11);
    const local_record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    var node: Engine = undefined;
    try node.init(std.testing.allocator, key, local_record, engineConfig(), &test_support.seed(1));
    defer node.deinit(std.testing.allocator);
    const remote_key = try keyPair(0x22);
    const remote_record = try enr.Record.initTrusted(&remote_key, 1, loopback(2, 9_002));
    const peer = types.Endpoint{
        .node_id = remote_record.node_id,
        .address = loopback(2, 9_002),
    };
    const payload = @as([1_100]u8, @splat(0x55));
    const request = message.Message{ .talk_request = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .protocol = &.{},
        .request = &payload,
    } };
    var output = @as([1_280]u8, @splat(0xa5));
    const before = output;
    try std.testing.expectError(error.SessionRequired, node.startCall(
        peer,
        &remote_record,
        &request,
        1,
        &output,
    ));
    try std.testing.expectEqualSlices(u8, &before, &output);
    try std.testing.expectEqual(@as(usize, 0), node.calls.count());

    const session_key = @as([16]u8, @splat(0x33));
    const active = engine_session.Session{
        .read_key = session_key,
        .write_key = session_key,
    };
    node.channel.sessions.install(peer, &active, 2);
    const started = try node.startCall(
        peer,
        &remote_record,
        &request,
        3,
        &output,
    );
    try std.testing.expect(started.packet_length > 1_100);
}

test "engine configuration rejects zero retention windows" {
    const key = try keyPair(0x11);
    const local_record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    var node: Engine = undefined;
    var config = engineConfig();
    config.challenge_timeout_ms = 0;
    try std.testing.expectError(
        error.InvalidTimeout,
        node.init(std.testing.allocator, key, local_record, config, &test_support.seed(1)),
    );
}

test "engine configuration rejects a challenge ceiling beyond the store maximum" {
    const key = try keyPair(0x11);
    const local_record = try enr.Record.initTrusted(&key, 1, loopback(1, 9_001));
    var node: Engine = undefined;
    for ([_]usize{ 0, engine_session.challenge_capacity_max + 1 }) |capacity| {
        var config = engineConfig();
        config.challenge_capacity = capacity;
        try std.testing.expectError(
            error.InvalidCapacity,
            node.init(std.testing.allocator, key, local_record, config, &test_support.seed(1)),
        );
    }
}

test "stale session recovery delivers the failed call handle" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    const payload = @as([1_100]u8, @splat(0xaa));
    const request = message.Message{ .talk_request = .{
        .request_id = try message.RequestId.init(&.{1}),
        .protocol = &.{1},
        .request = &payload,
    } };
    const started = try pair.node_a.startCall(
        pair.peerB(),
        &pair.record_b,
        &request,
        1,
        &pair.a_to_b,
    );
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    const result = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(result == .accepted);
    try std.testing.expect(result.accepted.event == .failed);
    try std.testing.expectEqual(started.handle, result.accepted.event.failed.handle);
    try std.testing.expectEqual(error.RequestTooLargeForHandshake, result.accepted.event.failed.reason);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.expire(200));
    try std.testing.expect(!pair.node_a.calls.cancel(started.handle));
}

test "duplicate NODES datagrams do not complete a fragmented response" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
    const request = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{1}),
        .distances = &.{0},
    } };
    const started = try pair.node_a.startCall(
        pair.peerB(),
        &pair.record_b,
        &request,
        1,
        &pair.a_to_b,
    );
    const raw_records = [_][]const u8{pair.record_b.slice()};
    const response = message.Message{ .nodes = .{
        .request_id = request.find_node.request_id,
        .total = 2,
        .enrs = &raw_records,
    } };
    const length = try pair.node_b.encodeResponse(
        &pair.b_to_a,
        pair.peerA(),
        &response,
        2,
    );
    const first = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(!first.accepted.event.response.matched.terminal);
    const duplicate = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 4, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.duplicate_response, duplicate.rejected);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.calls.count());
    const last_length = try pair.node_b.encodeResponse(
        &pair.b_to_a,
        pair.peerA(),
        &response,
        5,
    );
    const last = try pair.node_a.receive(pair.b_to_a[0..last_length], pair.address_b, 6, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(started.handle, last.accepted.event.response.matched.handle);
    try std.testing.expect(last.accepted.event.response.matched.terminal);
    try std.testing.expectEqual(@as(usize, 0), last.accepted.event.response.node_records.len);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
}

test "NODES excludes irrelevant identities before signature verification" {
    for ([_]enum { distance, duplicate, capacity }{ .distance, .duplicate, .capacity }) |filter| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();
        test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
        test_support.installSession(&pair.node_b, pair.peerA(), 0x55);
        const distance: u16 = if (filter == .capacity) 256 else 0;
        const request: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{distance} } };
        _ = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
        var records: [types.findnode_result_max]enr.Record = undefined;
        if (filter == .capacity) {
            var count: usize = 0;
            for (3..255) |scalar| {
                const key = try keyPair(@intCast(scalar));
                const record = try enr.Record.initTrusted(&key, 1, loopback(@intCast(scalar), 9000));
                if (types.logDistance(&pair.record_b.node_id, &record.node_id) != distance) continue;
                records[count] = record;
                count += 1;
                if (count == records.len) break;
            }
            try std.testing.expectEqual(records.len, count);
            for (0..3) |batch| {
                var raw: [5][]const u8 = undefined;
                for (&raw, records[batch * 5 ..][0..5]) |*bytes, *record| bytes.* = record.slice();
                const response: message.Message = .{ .nodes = .{ .request_id = request.find_node.request_id, .total = 4, .enrs = &raw } };
                const length = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &response, 2);
                const received = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
                try std.testing.expect(!received.accepted.event.response.matched.terminal);
                try std.testing.expectEqual(@as(usize, 5), received.accepted.event.response.node_records.len);
            }
        }
        const valid = if (filter == .capacity) &records[records.len - 1] else &pair.record_b;
        const invalid = if (filter == .distance) &pair.record_a else valid;
        var corrupt = invalid.bytes;
        corrupt[10] ^= 1;
        const response: message.Message = .{ .nodes = .{ .request_id = request.find_node.request_id, .total = if (filter == .capacity) 4 else 1, .enrs = &.{ valid.slice(), corrupt[0..invalid.length] } } };
        var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
        const plaintext = try response.encode(&plaintext_buffer);
        const hostile = try pair.node_b.channel.sealEstablished(&pair.b_to_a, pair.peerA(), plaintext, pair.node_b.csprng.random(), 4);
        const received = try pair.node_a.receive(pair.b_to_a[0..hostile.packet_length], pair.address_b, 5, &pair.scratch_a, &pair.a_to_b);
        try std.testing.expect(received.accepted.event.response.matched.terminal);
        try std.testing.expectEqual(@as(usize, 1), received.accepted.event.response.node_records.len);
        try std.testing.expectEqual(valid.node_id, received.accepted.event.response.node_records[0].node_id);
        try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());
    }
}

test "WHOAREYOU without a pending call or replayed after the handshake gets no reply" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    var idle: Engine = undefined;
    try idle.init(std.testing.allocator, try keyPair(0x11), pair.record_a, engineConfig(), &test_support.seed(1));
    defer idle.deinit(std.testing.allocator);
    var idle_scratch: Engine.Scratch = .{};
    const recovery = try pair.beginRecovery();
    var whoareyou: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(&whoareyou, pair.b_to_a[0..constants.whoareyou_packet_size]);

    var reply = @as([1_280]u8, @splat(0xee));
    const unsolicited = try idle.receive(&whoareyou, pair.address_b, 3, &idle_scratch, &reply);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, unsolicited.rejected);
    try std.testing.expect(std.mem.allEqual(u8, &reply, 0xee));

    const request = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &request);
    const replayed = try pair.node_a.receive(&whoareyou, pair.address_b, 8, &pair.scratch_a, &reply);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, replayed.rejected);
    try std.testing.expect(std.mem.allEqual(u8, &reply, 0xee));
}

test "receiver session expiry is recovered by a new handshake that completes the original call" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const recovery = try pair.beginRecovery();
    const first = try pair.authenticate(recovery.handshake_length);
    try pair.completePong(recovery.started, &first);
    _ = pair.node_b.expire(1_006);
    try std.testing.expect(!pair.node_b.channel.sessions.hasSession(pair.peerA()));
    try std.testing.expect(pair.node_a.channel.sessions.hasSession(pair.peerB()));

    const ping = pair.ping(2);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping, 1_006, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 1_007, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), challenge.accepted.packet_length);
    const handshake = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 1_008, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(@as(?ActiveCalls.Handle, started.handle), handshake.accepted.call);
    const received = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, 1_009, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(received.accepted.event == .request);
    try std.testing.expect(pair.node_b.channel.sessions.hasSession(pair.peerA()));
    var response: OutboundResponse = .{};
    try pair.node_b.prepareResponse(&received.accepted.event.request, &response);
    const length = (try pair.node_b.encodeNextResponse(&pair.b_to_a, &response, 1_010)).?;
    const completed = try pair.node_a.receive(pair.b_to_a[0..length], pair.address_b, 1_011, &pair.scratch_a, &pair.a_to_b);
    const matched = completed.accepted.event.response.matched;
    try std.testing.expectEqual(started.handle, matched.handle);
    try std.testing.expect(matched.terminal);
    try std.testing.expect(matched.response == .pong);
}

test "WHOAREYOU requests the ENR sequence of the stored routing entry" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const stored = try enr.Record.initTrusted(&try keyPair(0x11), 7, pair.address_a);
    const peer_a = pair.peerA();
    try std.testing.expect(try pair.node_b.routing.addKnown(&peer_a, &stored));
    const ping = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping, 1, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    const decoded = try packet.decode(pair.b_to_a[0..challenge.accepted.packet_length], &pair.record_a.node_id, &pair.scratch_a.channel.packet_decode);
    try std.testing.expectEqual(@as(u64, 7), decoded.form.whoareyou.enr_sequence);
    try std.testing.expectEqual(@as(u64, 7), pair.node_b.channel.sessions.findChallenge(peer_a).?.known.?.sequence);
}

test "an authenticated request from a peer's other listed address keeps its entry verified and relayed" {
    var pair: Pair = undefined;
    pair.address_a = loopback(1, 9_001);
    pair.address_b = loopback(2, 9_002);
    const key_a = try keyPair(0x11);
    const key_b = try keyPair(0x22);
    const public_a = crypto.compressedPublicKey(&key_a);
    const other_a = test_support.address6(.{ 0x20, 1, 0x0d, 0xb8 } ++ @as([11]u8, @splat(0)) ++ .{1}, 9_003);
    pair.record_a = try enr.Record.initFieldsTrusted(&key_a, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &pair.address_a.ip4.octets } },
        .{ .key = "ip6", .value = .{ .bytes = &other_a.ip6.octets } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_a } },
        .{ .key = "udp", .value = .{ .uint = 9_001 } },
        .{ .key = "udp6", .value = .{ .uint = 9_003 } },
    });
    pair.record_b = try enr.Record.initTrusted(&key_b, 1, pair.address_b);
    try pair.node_a.init(std.testing.allocator, key_a, pair.record_a, engineConfig(), &test_support.seed(1));
    defer pair.node_a.deinit(std.testing.allocator);
    try pair.node_b.init(std.testing.allocator, key_b, pair.record_b, engineConfig(), &test_support.seed(2));
    defer pair.node_b.deinit(std.testing.allocator);
    pair.scratch_a = .{};
    pair.scratch_b = .{};

    _ = try pair.node_b.routing.upsertVerified(&pair.peerA(), &pair.record_a, 1);
    const distance = types.logDistance(&pair.record_a.node_id, &pair.record_b.node_id);
    var records: [2]enr.Record = undefined;
    const requester = loopback(3, 9_009);
    try std.testing.expectEqual(@as(usize, 1), (try pair.node_b.routing.findNodes(pair.node_b.localRecord(), requester, &.{distance}, &records)).len);

    const ping_message = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 2, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], other_a, 2, &pair.scratch_b, &pair.b_to_a);
    const handshake = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    const request = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], other_a, 4, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(request.accepted.event == .request);

    const entry = pair.node_b.routing.get(&pair.record_a.node_id).?;
    try std.testing.expectEqual(pair.peerA(), entry.peer);
    try std.testing.expectEqual(@as(?u64, 1), entry.last_verified_ms);
    try std.testing.expectEqual(@as(usize, 1), (try pair.node_b.routing.findNodes(pair.node_b.localRecord(), requester, &.{distance}, &records)).len);
}

test "receive completes recovery inline and resends the same challenge" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const malformed = try pair.node_b.receive(&.{}, pair.address_a, 1, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.malformed_packet, malformed.rejected);

    const ping_message = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 1, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), challenge.accepted.packet_length);
    var whoareyou: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(&whoareyou, pair.b_to_a[0..constants.whoareyou_packet_size]);

    const resent = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 3, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(resent == .accepted);
    try std.testing.expectEqualSlices(u8, &whoareyou, pair.b_to_a[0..resent.accepted.packet_length]);

    const challenge_data = packet.whoareyouChallengeData(.{
        .masking_iv = &(@as([constants.masking_iv_size]u8, @splat(0x71))),
        .request_nonce = &(@as([constants.nonce_size]u8, @splat(0x72))),
        .id_nonce = &(@as([constants.id_nonce_size]u8, @splat(0x73))),
        .enr_sequence = 0,
    });
    var unsolicited_whoareyou: [constants.whoareyou_packet_size]u8 = undefined;
    _ = try packet.encodeWhoareyou(&unsolicited_whoareyou, &pair.record_b.node_id, &challenge_data);
    const unsolicited = try pair.node_b.receive(&unsolicited_whoareyou, pair.address_a, 3, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, unsolicited.rejected);

    const handshake = try pair.node_a.receive(&whoareyou, pair.address_b, 4, &pair.scratch_a, &pair.a_to_b);
    const repeated = try pair.node_a.receive(&whoareyou, pair.address_b, 4, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, repeated.rejected);
    const handshake_packet = try packet.decode(pair.a_to_b[0..handshake.accepted.packet_length], &pair.record_b.node_id, &pair.scratch_b.channel.packet_decode);
    const second_challenge_data = packet.whoareyouChallengeData(.{
        .masking_iv = &(@as([constants.masking_iv_size]u8, @splat(0x81))),
        .request_nonce = &handshake_packet.static_header.nonce,
        .id_nonce = &(@as([constants.id_nonce_size]u8, @splat(0x83))),
        .enr_sequence = 0,
    });
    var second_challenge: [constants.whoareyou_packet_size]u8 = undefined;
    _ = try packet.encodeWhoareyou(&second_challenge, &pair.record_a.node_id, &second_challenge_data);
    const attempted = try pair.node_a.receive(&second_challenge, pair.address_b, 4, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(types.RejectReason.unexpected_challenge, attempted.rejected);
    try std.testing.expectEqual(@as(?ActiveCalls.Handle, started.handle), handshake.accepted.call);
    try std.testing.expect(handshake.accepted.packet_length > constants.whoareyou_packet_size);

    const authenticated = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, 5, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(authenticated == .accepted);
    try std.testing.expect(authenticated.accepted.event == .request);

    var pending: OutboundResponse = .{};
    try pair.node_b.prepareResponse(&authenticated.accepted.event.request, &pending);
    const pong_len = (try pair.node_b.encodeNextResponse(&pair.b_to_a, &pending, 6)).?;
    const completed = try pair.node_a.receive(pair.b_to_a[0..pong_len], pair.address_b, 7, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(completed == .accepted);
    try std.testing.expectEqual(started.handle, completed.accepted.event.response.matched.handle);
}

/// When the source's handshake credit next replenishes; a verification attempt advances it.
fn handshakeCharge(pair: *const Pair) u64 {
    return pair.node_b.admission.sources.get(AddressPrefix.fromAddress(&pair.address_a)).?.buckets[@backingInt(Admission.Stage.handshake)].charged_until_ms;
}

test "failed handshake attempts charge handshake credit and exhausted retries do not" {
    const header_offset = constants.masking_iv_size + constants.static_header_size;
    const signature_offset = header_offset + constants.handshake_authdata_head_size;
    const record_signature_offset = header_offset + constants.handshake_authdata_size_min + 10;
    for ([_]enum { proof, record, tag }{ .proof, .record, .tag }) |failure| {
        var pair: Pair = undefined;
        try pair.init();
        defer pair.deinit();

        const recovery = try pair.beginRecovery();
        const offset = switch (failure) {
            .proof => signature_offset,
            .record => record_signature_offset,
            .tag => recovery.handshake_length - 1,
        };
        pair.a_to_b[offset] ^= 1;
        for (0..3) |attempt| {
            const now_ms = attempt + 4;
            const charged = handshakeCharge(&pair);
            const invalid = try pair.node_b.receive(pair.a_to_b[0..recovery.handshake_length], pair.address_a, now_ms, &pair.scratch_b, &pair.b_to_a);
            try std.testing.expectEqual(
                if (failure == .record) types.RejectReason.invalid_record else types.RejectReason.invalid_handshake,
                invalid.rejected,
            );
            try std.testing.expectEqual(@max(charged, now_ms) + Admission.source_quota.interval_ms, handshakeCharge(&pair));
        }
        const charged = handshakeCharge(&pair);
        pair.a_to_b[offset] ^= 1;
        for (0..8) |_| {
            const exhausted = try pair.node_b.receive(pair.a_to_b[0..recovery.handshake_length], pair.address_a, 7, &pair.scratch_b, &pair.b_to_a);
            try std.testing.expectEqual(types.RejectReason.unexpected_handshake, exhausted.rejected);
        }
        try std.testing.expectEqual(charged, handshakeCharge(&pair));
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.sessions.count());
    }
}

test "challenge admission shares source credit across ports and node identities" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    var source = pair.address_a;
    var source_id = pair.record_a.node_id;
    var cold_buffer: [1_280]u8 = undefined;
    for (0..Admission.source_quota.burst) |i| {
        source_id[0] = @intCast(i);
        source.ip4.port = @intCast(9_000 + i);
        const cold = try packet.encodeOrdinary(&cold_buffer, .{
            .packet = .{
                .masking_iv = &(@as([16]u8, @splat(@intCast(0x20 + i)))),
                .recipient_id = &pair.record_b.node_id,
                .nonce = &(@as([12]u8, @splat(@intCast(0x30 + i)))),
                .write_key = &(@as([16]u8, @splat(0x40))),
                .plaintext = "ping",
            },
            .source_id = &source_id,
        });
        const outcome = try pair.node_b.receive(cold, source, 0, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), outcome.accepted.packet_length);
    }
    source_id[0] += 1;
    source.ip4.port += 1;
    const extra = try packet.encodeOrdinary(&cold_buffer, .{
        .packet = .{
            .masking_iv = &(@as([16]u8, @splat(0x70))),
            .recipient_id = &pair.record_b.node_id,
            .nonce = &(@as([12]u8, @splat(0x71))),
            .write_key = &(@as([16]u8, @splat(0x40))),
            .plaintext = "ping",
        },
        .source_id = &source_id,
    });
    const limited = try pair.node_b.receive(extra, source, 249, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
    const refilled = try pair.node_b.receive(extra, source, 250, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(@as(u16, constants.whoareyou_packet_size), refilled.accepted.packet_length);
    try std.testing.expectEqual(@as(usize, engineConfig().challenge_capacity), pair.node_b.channel.sessions.challenges.items.len);
}

test "throttled handshake retains its original deadline and can recover after refill" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    for (0..Admission.source_quota.burst) |_|
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 0));
    const ping_message = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 200, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 200, &pair.scratch_b, &pair.b_to_a);
    const handshake = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 200, &pair.scratch_a, &pair.a_to_b);
    for ([_]u64{ 200, 220, 230, 249 }) |now_ms| {
        const limited = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, now_ms, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
        try std.testing.expectEqual(@as(?u64, 300), pair.node_b.channel.sessions.nextDeadlineMs());
        try std.testing.expectEqual(@as(usize, 1), pair.node_b.channel.sessions.challenges.items.len);
        try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.sessions.count());
    }
    const recovered = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, 250, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(recovered == .accepted);
    try std.testing.expect(recovered.accepted.event == .request);
}

test "throttled challenge expires without a timer tick and cannot regain verification credit" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    for (0..Admission.source_quota.burst) |_|
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 0));
    const ping_message = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &ping_message, 1, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 1, &pair.scratch_b, &pair.b_to_a);
    const handshake = try pair.node_a.receive(pair.b_to_a[0..challenge.accepted.packet_length], pair.address_b, 1, &pair.scratch_a, &pair.a_to_b);
    const charged = handshakeCharge(&pair);
    const limited = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, 100, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.admission_limited, limited.rejected);
    try std.testing.expectEqual(@as(?u64, 101), pair.node_b.channel.sessions.nextDeadlineMs());
    for ([_]u64{ 101, 250 }) |now_ms| {
        const expired = try pair.node_b.receive(pair.a_to_b[0..handshake.accepted.packet_length], pair.address_a, now_ms, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.unexpected_handshake, expired.rejected);
    }
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.challenges.items.len);
    try std.testing.expectEqual(charged, handshakeCharge(&pair));
}

test "handshakes for another endpoint or a consumed challenge leave handshake credit untouched" {
    const handshake_stage = @backingInt(Admission.Stage.handshake);
    const source_offset = constants.masking_iv_size + constants.static_header_size;
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const recovery = try pair.beginRecovery();
    const handshake = pair.a_to_b[0..recovery.handshake_length];
    var charged = pair.node_b.admission.global[handshake_stage].charged_until_ms;
    for ([_]enum { ip, port, node }{ .ip, .port, .node }) |mismatch| {
        var from = pair.address_a;
        switch (mismatch) {
            .ip => from.ip4.octets[3] += 1,
            .port => from.ip4.port += 1,
            .node => handshake[source_offset] ^= 1,
        }
        const unexpected = try pair.node_b.receive(handshake, from, 4, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.unexpected_handshake, unexpected.rejected);
        if (mismatch == .node) handshake[source_offset] ^= 1;
    }
    try std.testing.expectEqual(charged, pair.node_b.admission.global[handshake_stage].charged_until_ms);
    _ = try pair.authenticate(recovery.handshake_length);
    charged = pair.node_b.admission.global[handshake_stage].charged_until_ms;
    for (0..8) |_| {
        const replay = try pair.node_b.receive(handshake, pair.address_a, 6, &pair.scratch_b, &pair.b_to_a);
        try std.testing.expectEqual(types.RejectReason.unexpected_handshake, replay.rejected);
    }
    try std.testing.expectEqual(charged, pair.node_b.admission.global[handshake_stage].charged_until_ms);
}

test "a challenge removed by an expiry tick leaves handshake credit untouched" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const recovery = try pair.beginRecovery();
    const handshake_stage = @backingInt(Admission.Stage.handshake);
    const charged = pair.node_b.admission.global[handshake_stage].charged_until_ms;
    _ = pair.node_b.expire(102);
    try std.testing.expectEqual(@as(usize, 0), pair.node_b.channel.sessions.challenges.items.len);
    const late = try pair.node_b.receive(pair.a_to_b[0..recovery.handshake_length], pair.address_a, 102, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expectEqual(types.RejectReason.unexpected_handshake, late.rejected);
    try std.testing.expectEqual(charged, pair.node_b.admission.global[handshake_stage].charged_until_ms);
}

test "established packets work while both discovery admission stages are exhausted" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();

    const recovery = try pair.beginRecovery();
    _ = try pair.authenticate(recovery.handshake_length);
    for (0..Admission.source_quota.burst - 1) |_| {
        try std.testing.expect(pair.node_b.admission.allowChallenge(.open, &pair.address_a, 5));
        try std.testing.expect(pair.node_b.admission.allow(.handshake, &pair.address_a, 5));
    }
    try std.testing.expect(!pair.node_b.admission.allowChallenge(.open, &pair.address_a, 6));
    try std.testing.expect(!pair.node_b.admission.allow(.handshake, &pair.address_a, 6));
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const ping = pair.ping(2);
    const sealed = try pair.node_a.channel.sealEstablished(&pair.a_to_b, pair.peerB(), try ping.encode(&plaintext_buffer), pair.node_a.csprng.random(), 7);
    const received = try pair.node_b.receive(pair.a_to_b[0..sealed.packet_length], pair.address_a, 7, &pair.scratch_b, &pair.b_to_a);
    try std.testing.expect(received == .accepted);
    try std.testing.expect(received == .accepted);
    try std.testing.expect(received.accepted.event == .request);
}

test "fixed Engine seeds replay recovery packets and terminal outcomes" {
    var first: Pair = undefined;
    try first.init();
    defer first.deinit();
    var replay: Pair = undefined;
    try replay.init();
    defer replay.deinit();

    const first_recovery = try first.beginRecovery();
    const replay_recovery = try replay.beginRecovery();
    try std.testing.expectEqualDeep(first_recovery, replay_recovery);
    try std.testing.expectEqualSlices(u8, first.a_to_b[0..first_recovery.handshake_length], replay.a_to_b[0..replay_recovery.handshake_length]);
    try std.testing.expectEqualSlices(u8, first.b_to_a[0..constants.whoareyou_packet_size], replay.b_to_a[0..constants.whoareyou_packet_size]);

    const first_request = try first.authenticate(first_recovery.handshake_length);
    const replay_request = try replay.authenticate(replay_recovery.handshake_length);
    try std.testing.expectEqualDeep(first_request.peer, replay_request.peer);
    try std.testing.expectEqualDeep(first_request.message, replay_request.message);
    try std.testing.expectEqualSlices(u8, first_request.record.?.slice(), replay_request.record.?.slice());
    try first.completePong(first_recovery.started, &first_request);
    try replay.completePong(replay_recovery.started, &replay_request);
    try std.testing.expectEqual(@as(usize, 0), first.node_a.calls.count());
    try std.testing.expectEqual(@as(usize, 0), replay.node_a.calls.count());
}

test "WHOAREYOU clock overflow leaves the handshake attempt pending" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const maximum = std.math.maxInt(u64);
    const request = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, maximum - 100, &pair.a_to_b);
    const challenge = try pair.node_b.receive(pair.a_to_b[0..started.packet_length], pair.address_a, 2, &pair.scratch_b, &pair.b_to_a);
    const whoareyou = pair.b_to_a[0..challenge.accepted.packet_length];

    try std.testing.expectError(error.ClockOverflow, pair.node_a.receive(whoareyou, pair.address_b, maximum - 99, &pair.scratch_a, &pair.a_to_b));
    pair.node_a.config.call_timeout_ms = 1;
    const recovered = try pair.node_a.receive(whoareyou, pair.address_b, maximum - 98, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(@as(?ActiveCalls.Handle, started.handle), recovered.accepted.call);
}

test "a late response from an endpoint dropped by a newer signed ENR does not verify the moved endpoint" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    const key_b = try keyPair(0x22);
    const moved_address = loopback(9, 9_009);
    const moved_record = try enr.Record.initTrusted(&key_b, 2, moved_address);
    const moved_peer = types.Endpoint{ .node_id = moved_record.node_id, .address = moved_address };
    _ = try pair.node_a.routing.upsertVerified(&pair.peerB(), &pair.record_b, 1);
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);

    const request = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 2, &pair.a_to_b);

    // Peer B moves to a new address with a higher ENR sequence and contacts A over a fresh handshake.
    var remote_moved: Engine = undefined;
    try remote_moved.init(std.testing.allocator, key_b, moved_record, engineConfig(), &test_support.seed(3));
    defer remote_moved.deinit(std.testing.allocator);
    var scratch_moved: Engine.Scratch = .{};
    var to_a: [1_280]u8 = undefined;
    var to_moved: [1_280]u8 = undefined;
    const moved_call = try remote_moved.startCall(pair.peerA(), &pair.record_a, &pair.ping(2), 3, &to_a);
    const challenge = try pair.node_a.receive(to_a[0..moved_call.packet_length], moved_address, 3, &pair.scratch_a, &pair.a_to_b);
    const handshake = try remote_moved.receive(pair.a_to_b[0..challenge.accepted.packet_length], pair.address_a, 4, &scratch_moved, &to_moved);
    const inbound = try pair.node_a.receive(to_moved[0..handshake.accepted.packet_length], moved_address, 5, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(inbound.accepted.event == .request);

    const after_move = pair.node_a.routing.get(&moved_record.node_id).?;
    try std.testing.expectEqualDeep(moved_peer, after_move.peer);
    try std.testing.expectEqual(@as(?u64, null), after_move.last_verified_ms);

    // The late PONG from B's dropped old endpoint arrives without a new ENR in the packet.
    const pong = message.Message{ .pong = .{
        .request_id = request.ping.request_id,
        .enr_sequence = 1,
        .recipient_ip = .{ .ip4 = pair.address_a.ip4.octets },
        .recipient_port = pair.address_a.ip4.port,
    } };
    const pong_len = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &pong, 6);
    const late = try pair.node_a.receive(pair.b_to_a[0..pong_len], pair.address_b, 7, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expectEqual(started.handle, late.accepted.event.response.matched.handle);

    const retained = pair.node_a.routing.get(&moved_record.node_id).?;
    try std.testing.expectEqualDeep(moved_peer, retained.peer);
    try std.testing.expectEqual(@as(u64, 2), retained.record.sequence);
    try std.testing.expectEqual(@as(?u64, null), retained.last_verified_ms);
}

test "Engine feeds AddressVotes only from outgoing routing entries on matched PONGs" {
    const Votes = @import("AddressVotes.zig");
    const local_key = try keyPair(0x11);
    const local_address = test_support.address4(203, 0, 113, 1, 9_001);
    const local_record = try enr.Record.initTrusted(&local_key, 1, local_address);
    var config = engineConfig();
    config.session_capacity = 32;
    config.call_capacity = 32;
    config.address_votes = .{ .{ .enabled = true }, .{} };
    var core: Engine = undefined;
    try core.init(std.testing.allocator, local_key, local_record, config, &test_support.seed(1));
    defer core.deinit(std.testing.allocator);
    test_support.pauseRevalidation(&core);

    var out: [1_280]u8 = undefined;
    var scratch: Engine.Scratch = .{};
    const reported_ip = [4]u8{ 198, 51, 100, 77 };

    // An incoming entry must not cast a vote even when we PING it.
    const incoming_key = try keyPair(0x50);
    const incoming_record = try enr.Record.initTrusted(&incoming_key, 1, test_support.address4(198, 51, 100, 1, 9_050));
    const incoming_peer = test_support.endpoint(&incoming_record);
    _ = try core.routing.upsertContact(&incoming_peer, &incoming_record);
    try expectPongVote(&core, &incoming_key, &incoming_record, reported_ip, 9_001, 1, &out, &scratch, null);
    try std.testing.expectEqual(@as(usize, 0), core.votes.?.count(0, 1));

    // Distinct outgoing entries reach quorum on the tenth vote and surface external_address.
    for (0..Votes.quorum) |index| {
        const key = try keyPair(@intCast(0x60 + index));
        const remote = try enr.Record.initTrusted(&key, 1, test_support.address4(203, @intCast(index + 1), 1, 1, 9_100));
        const peer = test_support.endpoint(&remote);
        try std.testing.expect(try core.routing.addKnown(&peer, &remote));
        const expected: ?types.Address = if (index + 1 == Votes.quorum)
            .{ .ip4 = .{ .octets = reported_ip, .port = 9_001 } }
        else
            null;
        try expectPongVote(&core, &key, &remote, reported_ip, 9_001, index + 2, &out, &scratch, expected);
    }
    try std.testing.expectEqual(Votes.quorum, core.votes.?.count(0, Votes.quorum + 1));
}

fn expectPongVote(
    core: *Engine,
    remote_key: *const crypto.KeyPair,
    remote_record: *const enr.Record,
    reported_ip: [4]u8,
    reported_port: u16,
    now_ms: u64,
    out: []u8,
    scratch: *Engine.Scratch,
    expected_address: ?types.Address,
) !void {
    const peer = test_support.endpoint(remote_record);
    test_support.installSession(core, peer, 0x55);
    var remote: Engine = undefined;
    try remote.init(std.testing.allocator, remote_key.*, remote_record.*, engineConfig(), &test_support.seed(2));
    defer remote.deinit(std.testing.allocator);
    test_support.installSession(&remote, test_support.endpoint(core.localRecord()), 0x55);

    const ping_msg = message.Message{ .ping = .{
        .request_id = core.randomRequestId(),
        .enr_sequence = core.localRecord().sequence,
    } };
    _ = try core.startCall(peer, remote_record, &ping_msg, now_ms, out);
    const pong_msg = message.Message{ .pong = .{
        .request_id = ping_msg.ping.request_id,
        .enr_sequence = remote_record.sequence,
        .recipient_ip = .{ .ip4 = reported_ip },
        .recipient_port = reported_port,
    } };
    var response_bytes: [1_280]u8 = undefined;
    const response_len = try remote.encodeResponse(&response_bytes, test_support.endpoint(core.localRecord()), &pong_msg, now_ms);
    const outcome = try core.receive(response_bytes[0..response_len], peer.address, now_ms, scratch, out);
    try std.testing.expectEqualDeep(expected_address, outcome.accepted.event.response.external_address);
}

test "Engine drives lookup lifecycle through startLookup pollOutbound cancelLookup and deadlines" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.pauseRevalidation(&pair.node_a);
    test_support.pauseRevalidation(&pair.node_b);
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);

    try std.testing.expectEqual(@as(usize, 0), try pair.node_a.startLookup(pair.record_b.node_id, null, null));
    try std.testing.expect(pair.node_a.cancelLookup() == null);

    _ = try pair.node_a.routing.upsertVerified(&pair.peerB(), &pair.record_b, 0);
    try std.testing.expectEqual(@as(usize, 1), try pair.node_a.startLookup(pair.record_b.node_id, null, 4));
    try std.testing.expectError(error.LookupActive, pair.node_a.startLookup(pair.record_b.node_id, null, null));
    try std.testing.expectEqual(@as(u64, 0), pair.node_a.nextDeadlineMs());

    const outbound = (try pair.node_a.pollOutbound(1, &pair.a_to_b)).?.call;
    try std.testing.expectEqual(Engine.CallSource.lookup, outbound.source);
    try std.testing.expect(pair.node_a.nextDeadlineMs() > 0);

    const cancelled = pair.node_a.cancelLookup().?;
    try std.testing.expectEqual(.cancelled, cancelled.reason);
    try std.testing.expectEqual(@as(u16, 1), cancelled.queries_started);
    try std.testing.expectEqual(@as(usize, 0), pair.node_a.calls.count());

    try std.testing.expectEqual(@as(usize, 1), try pair.node_a.startLookup(pair.record_b.node_id, null, null));
    const second = (try pair.node_a.pollOutbound(2, &pair.a_to_b)).?.call;
    try std.testing.expect((try pair.node_a.pollOutbound(2, &pair.a_to_b)) == null);
    try std.testing.expectEqual(@as(usize, 1), pair.node_a.expire(102));
    try std.testing.expectEqual(@as(u64, 0), pair.node_a.nextDeadlineMs());
    const finished = (try pair.node_a.pollOutbound(102, &pair.a_to_b)).?.lookup_finished;
    try std.testing.expectEqual(.exhausted, finished.reason);
    try std.testing.expectEqual(@as(u16, 0), finished.succeeded_count);
    _ = second;
}

test "Engine returns responder ENR on matched response even when bucket is full" {
    var pair: Pair = undefined;
    try pair.init();
    defer pair.deinit();
    test_support.pauseRevalidation(&pair.node_a);
    test_support.pauseRevalidation(&pair.node_b);
    test_support.installSession(&pair.node_a, pair.peerB(), 0x55);
    test_support.installSession(&pair.node_b, pair.peerA(), 0x55);

    std.debug.assert(types.logDistance(&pair.record_a.node_id, &pair.record_b.node_id) > 8);
    for (0..RoutingTable.bucket_size) |salt| {
        var id = pair.record_b.node_id;
        id[31] ^= @intCast(salt + 1);
        const addr = loopback(@intCast(10 + salt), 9_000);
        const peer = types.Endpoint{ .node_id = id, .address = addr };
        const rec = test_support.fakeRecord(id, addr, 1);
        try std.testing.expectEqual(RoutingTable.PutResult.inserted, try pair.node_a.routing.upsertVerified(&peer, &rec, 0));
    }

    const request = pair.ping(1);
    const started = try pair.node_a.startCall(pair.peerB(), &pair.record_b, &request, 1, &pair.a_to_b);
    _ = started;
    const pong = message.Message{ .pong = .{
        .request_id = request.ping.request_id,
        .enr_sequence = pair.record_b.sequence,
        .recipient_ip = .{ .ip4 = pair.address_a.ip4.octets },
        .recipient_port = pair.address_a.ip4.port,
    } };
    const pong_len = try pair.node_b.encodeResponse(&pair.b_to_a, pair.peerA(), &pong, 2);
    const outcome = try pair.node_a.receive(pair.b_to_a[0..pong_len], pair.address_b, 3, &pair.scratch_a, &pair.a_to_b);
    try std.testing.expect(pair.node_a.routing.get(&pair.record_b.node_id) == null);
    try std.testing.expectEqualSlices(u8, pair.record_b.slice(), outcome.accepted.event.response.record.slice());
}
