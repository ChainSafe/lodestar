const std = @import("std");
const Engine = @import("Engine.zig");
const enr = @import("identity/enr.zig");
const message = @import("wire/message.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const RoutingTable = @import("RoutingTable.zig");
const test_support = @import("test_support.zig");
const Transport = @import("Transport.zig");
const Pair = @import("transport_test_support.zig").Pair;
const types = @import("types.zig");
const fault_io = @import("fault_io");

test "a member moves to the slow list when it passes and back to the fast list when it misses" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    try addMember(&core, &remote);
    var now_ms: u64 = 0;
    try std.testing.expectEqual(RoutingTable.List.fast, core.routing.get(&remote.node_id).?.list);
    for (0..3) |passes| {
        try pass(&core, &remote, &now_ms);
        const entry = core.routing.get(&remote.node_id).?.*;
        try std.testing.expectEqual(RoutingTable.List.slow, entry.list);
        try std.testing.expectEqual(@as(u32, @intCast(passes + 2)), entry.liveness_checks);
        try expectIdle(&core);
    }
    try miss(&core, &remote, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.fast, core.routing.get(&remote.node_id).?.list);
    try std.testing.expectEqual(@as(u32, 1), core.routing.get(&remote.node_id).?.liveness_checks);
    try pass(&core, &remote, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.slow, core.routing.get(&remote.node_id).?.list);
}

test "a long-lived member survives misses until its liveness count runs out" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    try addMember(&core, &remote);
    var now_ms: u64 = 0;
    for (0..8) |_| try pass(&core, &remote, &now_ms);
    try std.testing.expectEqual(@as(u32, 9), core.routing.get(&remote.node_id).?.liveness_checks);
    for ([_]u32{ 3, 1 }) |remaining| {
        try miss(&core, &remote, &now_ms);
        try std.testing.expectEqual(remaining, core.routing.get(&remote.node_id).?.liveness_checks);
    }
    try miss(&core, &remote, &now_ms);
    try std.testing.expect(core.routing.get(&remote.node_id) == null);
    try std.testing.expectEqual(@as(usize, 0), core.routing.count());
}

test "a dead member gives its seat to a replacement, which must fit the subnet limits to wait" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const base = (try record(2, 1)).node_id;
    for (0..RoutingTable.bucket_size) |salt| {
        const address = if (salt < RoutingTable.bucket_subnet_limit)
            test_support.address4(198, 51, 100, @intCast(salt + 1), 9_000)
        else
            test_support.address4(198, 51, @intCast(salt), 1, 9_000);
        try verify(&core, variant(base, salt), address);
    }
    const dead = variant(base, RoutingTable.bucket_size - 1);
    var cursor: usize = 0;
    var members = core.routing.iterator(&cursor);
    var others: [RoutingTable.bucket_size]types.Endpoint = undefined;
    var other_count: usize = 0;
    while (members.next()) |entry| {
        if (std.mem.eql(u8, &entry.peer.node_id, &dead)) continue;
        others[other_count] = entry.peer;
        other_count += 1;
    }
    for (others[0..other_count]) |*peer| core.routing.passed(peer);

    const fitting = variant(base, RoutingTable.bucket_size);
    const crowded = variant(base, RoutingTable.bucket_size + 1);
    try verify(&core, fitting, test_support.address4(198, 51, 200, 1, 9_000));
    try std.testing.expectError(error.AddressLimit, verify(&core, crowded, test_support.address4(198, 51, 100, 3, 9_000)));
    try std.testing.expectEqual(@as(usize, 1), test_support.replacementCount(&core.routing));

    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 0;
    const call = try nextCall(&core, &out, &now_ms);
    try std.testing.expectEqualSlices(u8, &dead, &call.peer.node_id);
    _ = core.failCall(call.handle, error.HandshakeUnsent, false);
    try std.testing.expect(core.routing.get(&dead) == null);
    try std.testing.expect(core.routing.get(&fitting) != null);
    try std.testing.expect(core.routing.get(&crowded) == null);
    try std.testing.expectEqual(RoutingTable.bucket_size, core.routing.count());
    try std.testing.expectEqual(@as(usize, 0), test_support.replacementCount(&core.routing));
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&core.calls));
}

test "a bootnode that misses its first PING can be added again" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const bootnode = try record(2, 1);
    const peer = test_support.endpoint(&bootnode);
    test_support.installSession(&core, peer, 0x55);
    var now_ms: u64 = 0;
    try std.testing.expect(try core.routing.addKnown(&peer, &bootnode));
    try miss(&core, &bootnode, &now_ms);
    try std.testing.expectEqual(@as(usize, 0), core.routing.count());
    try std.testing.expect(try core.routing.addKnown(&peer, &bootnode));
    try pass(&core, &bootnode, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.slow, core.routing.get(&bootnode.node_id).?.list);
}

test "a PING the destination refuses counts as a miss but a local send fault does not" {
    for ([_]std.Io.net.Socket.SendError{ error.SystemResources, error.AddressFamilyUnsupported }) |send_failure| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1_000, true);
        defer pair.deinit();
        try pair.transport_a.engine.routing.upsertVerified(&test_support.endpoint(&pair.record_b), &pair.record_b, 0);
        pair.transport_a.engine.revalidation = .{};
        var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = send_failure };
        const result = pair.transport_a.advanceWith(faults.io(), 0, null);
        // A refused destination fails only the call; local resource pressure also fails the step.
        const failure: ?Transport.Failure = if (send_failure == error.SystemResources) .{ .stage = .outbound, .cause = error.SystemResources } else null;
        try std.testing.expectEqual(failure, result.failure);
        try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
        try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&pair.transport_a.engine.calls));
        const member = pair.transport_a.engine.routing.get(&pair.record_b.node_id);
        if (send_failure == error.SystemResources) {
            try std.testing.expectEqual(@as(u32, 1), member.?.liveness_checks);
        } else {
            try std.testing.expect(member == null);
        }
    }
}

test "a PONG with a newer ENR sequence is followed by FINDNODE at distance 0" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    const newer = try record(2, 2);
    try addMember(&core, &old);
    var now_ms: u64 = 0;
    try refetch(&core, &old, &newer, &now_ms);
    try std.testing.expectEqual(@as(u64, 2), core.routing.get(&old.node_id).?.record.sequence);
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&core.calls));
    try expectIdle(&core);
}

test "a member on a low port stays verified there when its fetched ENR still lists that endpoint" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const address = test_support.address4(203, 2, 1, 1, 443);
    const old = try enr.Record.initTrusted(&try test_support.keyPair(2), 1, address);
    const newer = try recordAt(2, address);
    try addMember(&core, &old);
    var now_ms: u64 = 0;
    try refetch(&core, &old, &newer, &now_ms);
    const member = core.routing.get(&old.node_id).?;
    try std.testing.expectEqual(test_support.endpoint(&old), member.peer);
    try std.testing.expectEqualSlices(u8, newer.slice(), member.record.slice());
    try std.testing.expect(member.last_verified_ms != null);
}

test "a member whose fetched ENR drops its endpoint moves there and is relayed once that endpoint answers" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    const moved = try recordAt(2, test_support.address4(203, 2, 1, 2, 9_102));
    const requester = test_support.address4(203, 9, 1, 1, 9_009);
    const distances = [_]u16{types.logDistance(&core.localRecord().node_id, &old.node_id)};
    var found: [1]enr.Record = undefined;
    try addMember(&core, &old);
    var now_ms: u64 = 0;
    try refetch(&core, &old, &moved, &now_ms);

    const member = core.routing.get(&old.node_id).?;
    try std.testing.expectEqual(test_support.endpoint(&moved), member.peer);
    try std.testing.expectEqualSlices(u8, moved.slice(), member.record.slice());
    try std.testing.expectEqual(RoutingTable.List.fast, member.list);
    try std.testing.expectEqual(@as(usize, 0), core.routing.findNodes(core.localRecord(), requester, &distances, &found).len);

    test_support.installSession(&core, test_support.endpoint(&moved), 0x55);
    try pass(&core, &moved, &now_ms);
    const relayed = core.routing.findNodes(core.localRecord(), requester, &distances, &found);
    try std.testing.expectEqual(@as(usize, 1), relayed.len);
    try std.testing.expectEqualSlices(u8, moved.slice(), relayed[0].slice());
}

test "a fetched ENR cannot move a public member to a private address or a low port" {
    for ([_]types.Address{
        test_support.address4(10, 0, 0, 1, 9_002),
        test_support.address4(203, 2, 1, 2, 53),
    }) |address| {
        var core = try initEngine();
        defer core.deinit(std.testing.allocator);
        const old = try record(2, 1);
        try addMember(&core, &old);
        var now_ms: u64 = 0;
        try refetch(&core, &old, &try recordAt(2, address), &now_ms);
        const member = core.routing.get(&old.node_id).?;
        try std.testing.expectEqual(test_support.endpoint(&old), member.peer);
        try std.testing.expectEqual(@as(u64, 1), member.record.sequence);
    }
}

test "a PING missed at a member's old address does not count against its new one" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    try addMember(&core, &old);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 0;
    const call = try nextCall(&core, &out, &now_ms);

    const moved = try enr.Record.initTrusted(&try test_support.keyPair(2), 2, test_support.address4(203, 2, 1, 2, 9_002));
    try core.routing.upsertInbound(&test_support.endpoint(&moved), &moved);
    _ = core.failCall(call.handle, error.HandshakeUnsent, false);

    const member = core.routing.get(&old.node_id) orelse return error.TestUnexpectedResult;
    try std.testing.expectEqual(test_support.endpoint(&moved), member.peer);
    try std.testing.expectEqual(@as(u32, 1), member.liveness_checks);
    try std.testing.expectEqual(RoutingTable.List.fast, member.list);
}

test "dead members give their seats to replacements across a deterministic swarm" {
    const swarm = try std.testing.allocator.create(Swarm);
    defer std.testing.allocator.destroy(swarm);
    try swarm.init();
    defer swarm.deinit();
    const observer = &swarm.nodes[0].core.routing;
    try swarm.run(60_000);
    try std.testing.expectEqual(Swarm.members, observer.count());
    try std.testing.expectEqual(Swarm.spares, test_support.replacementCount(observer));

    for (swarm.alive[1 .. 1 + Swarm.spares]) |*alive| alive.* = false;
    try swarm.run(60_000 + 600_000);
    try std.testing.expectEqual(Swarm.members, observer.count());
    try std.testing.expectEqual(@as(usize, 0), test_support.replacementCount(observer));
    for (swarm.nodes[1..], 1..) |*node, index| {
        const entry = observer.get(&node.record.node_id);
        if (!swarm.alive[index]) {
            try std.testing.expect(entry == null);
        } else {
            try std.testing.expect(entry.?.last_verified_ms != null);
        }
    }
}

/// Nodes that exchange datagrams through an in-memory queue on a simulated clock.
const Swarm = struct {
    nodes: [size]Node,
    alive: [size]bool,
    initialized: usize,
    queue: [512]Datagram,
    queued: usize,
    prng: std.Random.DefaultPrng,
    now_ms: u64,

    const members = RoutingTable.bucket_size;
    const spares = 4;
    const size = 1 + members + spares;
    const step_ms = 100;

    /// The protocol state of one swarm node.
    const Node = struct {
        record: enr.Record,
        core: Engine,
        scratch: Engine.Scratch,
        response: OutboundResponse,
    };
    /// A packet queued from one swarm node to another.
    const Datagram = struct { from: usize, to: usize, length: u16, bytes: [1_280]u8 };

    /// Every peer sits in the observer's farthest bucket and knows only the observer. The first
    /// `members` peers seed that bucket, so the spares can only wait on its replacement list.
    fn init(self: *Swarm) !void {
        self.initialized = 0;
        self.queued = 0;
        self.prng = .init(0x5eed);
        self.now_ms = 0;
        self.alive = @splat(true);
        errdefer self.deinit();
        const observer_id = (try record(1, 1)).node_id;
        var key_seed: u8 = 1;
        for (&self.nodes, 0..) |*node, index| {
            while (true) : (key_seed += 1) {
                node.record = try record(key_seed, 1);
                if (index == 0 or types.logDistance(&observer_id, &node.record.node_id) == types.distance_max) break;
            }
            try node.core.init(std.testing.allocator, try test_support.keyPair(key_seed), node.record, .{}, &test_support.seed(key_seed));
            key_seed += 1;
            self.initialized += 1;
            node.scratch = .{};
            node.response = undefined;
        }
        const observer = &self.nodes[0];
        for (self.nodes[1..], 1..) |*peer, index| {
            try std.testing.expect(try peer.core.routing.addKnown(&test_support.endpoint(&observer.record), &observer.record));
            if (index > members) continue;
            try std.testing.expect(try observer.core.routing.addKnown(&test_support.endpoint(&peer.record), &peer.record));
        }
    }

    fn deinit(self: *Swarm) void {
        for (self.nodes[0..self.initialized]) |*node| node.core.deinit(std.testing.allocator);
    }

    fn run(self: *Swarm, until_ms: u64) !void {
        std.debug.assert(until_ms <= 3_600_000);
        while (self.now_ms < until_ms) : (self.now_ms += step_ms) {
            for (0..size) |index| if (self.alive[index]) try self.start(index);
            try self.deliver();
        }
    }

    fn start(self: *Swarm, index: usize) !void {
        const node = &self.nodes[index];
        _ = node.core.expire(self.now_ms);
        for (0..node.core.revalidation.schedules.len) |_| {
            std.debug.assert(self.queued < self.queue.len);
            const item = try node.core.pollOutbound(self.now_ms, &self.queue[self.queued].bytes) orelse break;
            self.sent(index, item.call);
        }
    }

    fn deliver(self: *Swarm) !void {
        var next: usize = 0;
        while (next < self.queued) : (next += 1) {
            const datagram = &self.queue[next];
            if (!self.alive[datagram.to]) continue;
            const node = &self.nodes[datagram.to];
            const from = self.nodes[datagram.from].record.endpoint().?;
            var out: [1_280]u8 = undefined;
            const outcome = try node.core.receive(datagram.bytes[0..datagram.length], from, self.now_ms, &node.scratch, &out);
            const accepted = switch (outcome) {
                .accepted => |accepted| accepted,
                .rejected => continue,
            };
            if (accepted.packet_length > 0) self.reply(datagram, out[0..accepted.packet_length]);
            switch (accepted.event) {
                .none, .response, .failed => {},
                .request => |*request| {
                    node.core.prepareResponse(request, &node.response);
                    for (0..node.response.packetCount()) |index| {
                        const length = try node.core.encodeResponsePacket(&out, &node.response, @intCast(index), self.now_ms);
                        self.reply(datagram, out[0..length]);
                    }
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
        self.queue[self.queued].length = call.packet_length;
        self.queued += 1;
    }

    fn reply(self: *Swarm, request: *const Datagram, bytes: []const u8) void {
        std.debug.assert(self.queued < self.queue.len);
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
};

fn record(seed: u8, sequence: u64) !enr.Record {
    const key = try test_support.keyPair(seed);
    return enr.Record.initTrusted(&key, sequence, test_support.address4(203, seed, 1, 1, 9_000 + @as(u16, seed)));
}

/// The second record of the node with key `seed`, listing only `address`.
fn recordAt(seed: u8, address: types.Address) !enr.Record {
    return enr.Record.initTrusted(&try test_support.keyPair(seed), 2, address);
}

fn initEngine() !Engine {
    var core: Engine = undefined;
    try core.init(std.testing.allocator, try test_support.keyPair(1), try record(1, 1), test_support.engineConfig(), &test_support.seed(1));
    return core;
}

fn addMember(core: *Engine, remote: *const enr.Record) !void {
    const peer = test_support.endpoint(remote);
    try core.routing.upsertVerified(&peer, remote, 0);
    test_support.installSession(core, peer, 0x55);
}

fn verify(core: *Engine, id: types.NodeId, address: types.Address) !void {
    return core.routing.upsertVerified(&.{ .node_id = id, .address = address }, &test_support.fakeRecord(id, address, 1), 0);
}

fn variant(base: types.NodeId, salt: usize) types.NodeId {
    var result = base;
    result[31] ^= @intCast(salt);
    return result;
}

/// Advances `now_ms` in 100 ms steps until a call starts.
fn nextCall(core: *Engine, out: *[1_280]u8, now_ms: *u64) !Engine.OutboundCall {
    for (0..1_000) |_| {
        if (try core.pollOutbound(now_ms.*, out)) |item| return item.call;
        now_ms.* += 100;
    }
    return error.TestUnexpectedResult;
}

fn callRequestId(core: *const Engine, handle: @import("ActiveCalls.zig").Handle) !message.RequestId {
    var decode: message.DecodeScratch = .{};
    const req = try message.Message.decode(core.calls.get(handle).?.requestBytes(), &decode);
    return req.requestId();
}

fn pass(core: *Engine, remote: *const enr.Record, now_ms: *u64) !void {
    var out: [1_280]u8 = undefined;
    const call = try nextCall(core, &out, now_ms);
    try std.testing.expectEqual(test_support.endpoint(remote), call.peer);
    const req_id = try callRequestId(core, call.handle);
    try respond(core, remote, &try pong(req_id, remote.sequence), now_ms.* + 1, 20);
}

fn miss(core: *Engine, remote: *const enr.Record, now_ms: *u64) !void {
    var out: [1_280]u8 = undefined;
    const call = try nextCall(core, &out, now_ms);
    try std.testing.expectEqual(test_support.endpoint(remote), call.peer);
    _ = core.failCall(call.handle, error.HandshakeUnsent, false);
    try std.testing.expectEqual(@as(usize, 0), test_support.callCount(&core.calls));
}

/// Passes the remote with key 2 at its `known` endpoint and answers the FINDNODE that follows with
/// its `newer` record.
fn refetch(core: *Engine, known: *const enr.Record, newer: *const enr.Record, now_ms: *u64) !void {
    var out: [1_280]u8 = undefined;
    const ping_call = try nextCall(core, &out, now_ms);
    const ping_req_id = try callRequestId(core, ping_call.handle);
    try respond(core, known, &try pong(ping_req_id, newer.sequence), now_ms.* + 1, 20);
    try std.testing.expectEqual(@as(u64, 0), core.nextDeadlineMs());

    const fetch = (try core.pollOutbound(now_ms.* + 1, &out)).?.call;
    var decode: message.DecodeScratch = .{};
    const request = try message.Message.decode(core.calls.get(fetch.handle).?.requestBytes(), &decode);
    try std.testing.expectEqualSlices(u16, &.{0}, request.find_node.distances);
    const raw = [_][]const u8{newer.slice()};
    const nodes = message.Message{ .nodes = .{ .request_id = request.find_node.request_id, .total = 1, .enrs = &raw } };
    try respond(core, known, &nodes, now_ms.* + 2, 21);
}

fn expectIdle(core: *const Engine) !void {
    for (&core.revalidation.schedules) |*schedule| try std.testing.expect(schedule.call == null);
}

fn pong(request_id: message.RequestId, enr_sequence: u64) !message.Message {
    return .{ .pong = .{
        .request_id = request_id,
        .enr_sequence = enr_sequence,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
}

/// Delivers `response` from the remote with key 2.
fn respond(
    core: *Engine,
    remote_record: *const enr.Record,
    response: *const message.Message,
    now_ms: u64,
    entropy_seed: u8,
) !void {
    var remote: Engine = undefined;
    try remote.init(std.testing.allocator, try test_support.keyPair(2), remote_record.*, test_support.engineConfig(), &test_support.seed(entropy_seed));
    defer remote.deinit(std.testing.allocator);
    const local_peer = test_support.endpoint(core.localRecord());
    test_support.installSession(&remote, local_peer, 0x55);
    var packet: [1_280]u8 = undefined;
    const length = try remote.encodeResponse(&packet, local_peer, response, now_ms);
    var out: [1_280]u8 = undefined;
    var scratch: Engine.Scratch = .{};
    const outcome = try core.receive(packet[0..length], remote_record.endpoint().?, now_ms, &scratch, &out);
    try std.testing.expect(outcome.accepted.event == .response);
}
