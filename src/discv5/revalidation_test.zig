const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const Engine = @import("Engine.zig");
const enr = @import("identity/enr.zig");
const message = @import("wire/message.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const Revalidation = @import("Revalidation.zig");
const RoutingTable = @import("RoutingTable.zig");
const test_support = @import("test_support.zig");
const Pair = @import("transport_test_support.zig").Pair;
const types = @import("types.zig");
const fault_io = @import("fault_io");

test "a member moves to the slow list when it passes and back to the fast list when it misses" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    try addMember(&core, &remote);
    var controller: Revalidation = undefined;
    controller.init(0, .ip4);
    defer controller.cancel(&core);
    var now_ms: u64 = 0;
    try std.testing.expectEqual(RoutingTable.List.fast, core.routing.get(&remote.node_id).?.list);
    for (0..3) |passes| {
        try pass(&controller, &core, &remote, &now_ms);
        const entry = core.routing.get(&remote.node_id).?;
        try std.testing.expectEqual(RoutingTable.List.slow, entry.list);
        try std.testing.expectEqual(@as(u32, @intCast(passes + 2)), entry.liveness_checks);
        try expectIdle(&controller);
    }
    try miss(&controller, &core, &remote, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.fast, core.routing.get(&remote.node_id).?.list);
    try std.testing.expectEqual(@as(u32, 1), core.routing.get(&remote.node_id).?.liveness_checks);
    try pass(&controller, &core, &remote, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.slow, core.routing.get(&remote.node_id).?.list);
}

test "a long-lived member survives misses until its liveness count runs out" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const remote = try record(2, 1);
    try addMember(&core, &remote);
    var controller: Revalidation = undefined;
    controller.init(0, .ip4);
    defer controller.cancel(&core);
    var now_ms: u64 = 0;
    for (0..8) |_| try pass(&controller, &core, &remote, &now_ms);
    try std.testing.expectEqual(@as(u32, 9), core.routing.get(&remote.node_id).?.liveness_checks);
    for ([_]u32{ 3, 1 }) |remaining| {
        try miss(&controller, &core, &remote, &now_ms);
        try std.testing.expectEqual(remaining, core.routing.get(&remote.node_id).?.liveness_checks);
    }
    try miss(&controller, &core, &remote, &now_ms);
    try std.testing.expect(!core.routing.contains(&remote.node_id));
    try std.testing.expectEqual(@as(usize, 0), core.routing.count());
}

test "a dead member gives its seat to the newest replacement that fits the subnet limits" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const base = (try record(2, 1)).node_id;
    for (0..RoutingTable.bucket_size) |salt| {
        const address = if (salt < RoutingTable.bucket_subnet_limit)
            test_support.address4(198, 51, 100, @intCast(salt + 1), 9_000)
        else
            test_support.address4(198, 51, @intCast(salt), 1, 9_000);
        try std.testing.expectEqual(RoutingTable.PutResult.inserted, try verify(&core, variant(base, salt), address));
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
    try std.testing.expectEqual(RoutingTable.PutResult.replacement, try verify(&core, fitting, test_support.address4(198, 51, 200, 1, 9_000)));
    try std.testing.expectEqual(RoutingTable.PutResult.replacement, try verify(&core, crowded, test_support.address4(198, 51, 100, 3, 9_000)));
    try std.testing.expectEqual(@as(usize, 2), test_support.replacementCount(&core.routing));

    var controller: Revalidation = undefined;
    controller.init(0, .ip4);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 0;
    const call = try nextCall(&controller, &core, &out, &now_ms);
    try std.testing.expectEqualSlices(u8, &dead, &call.peer.node_id);
    try std.testing.expect(controller.onFailure(&core, call.call.handle));
    try std.testing.expect(!core.routing.contains(&dead));
    try std.testing.expect(core.routing.contains(&fitting));
    try std.testing.expect(!core.routing.contains(&crowded));
    try std.testing.expectEqual(RoutingTable.bucket_size, core.routing.count());
    try std.testing.expectEqual(@as(usize, 1), test_support.replacementCount(&core.routing));
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

test "a bootnode that misses its first PING can be added again" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const bootnode = try record(2, 1);
    const peer = test_support.endpoint(&bootnode);
    test_support.installSession(&core, peer, 0x55);
    var controller: Revalidation = undefined;
    controller.init(0, .ip4);
    defer controller.cancel(&core);
    var now_ms: u64 = 0;
    try std.testing.expect(try core.routing.addKnown(&peer, &bootnode));
    try miss(&controller, &core, &bootnode, &now_ms);
    try std.testing.expectEqual(@as(usize, 0), core.routing.count());
    try std.testing.expect(try core.routing.addKnown(&peer, &bootnode));
    try pass(&controller, &core, &bootnode, &now_ms);
    try std.testing.expectEqual(RoutingTable.List.slow, core.routing.get(&bootnode.node_id).?.list);
}

test "a PING that cannot be sent counts as a miss" {
    for ([_]std.Io.net.Socket.SendError{ error.SystemResources, error.AddressFamilyUnsupported }) |send_failure| {
        var setup_io: test_support.ManualIo = .{};
        var pair: Pair = undefined;
        try pair.init(setup_io.io(), 1_000, true);
        defer pair.deinit();
        _ = try pair.transport_a.engine.confirmPeer(&test_support.endpoint(&pair.record_b), &pair.record_b, 0);
        var controller: Revalidation = undefined;
        controller.init(0, .ip4);
        defer controller.cancel(&pair.transport_a.engine);
        var faults: fault_io = .{ .base = setup_io.io(), .send = .{}, .send_failure = send_failure };
        const result = try pair.transport_a.startRevalidation(faults.io(), &controller, 0);
        try std.testing.expect(result.started);
        try std.testing.expectEqual(if (send_failure == error.SystemResources) error.SystemResources else error.DestinationUnreachable, result.failure.?);
        try std.testing.expectEqual(@as(usize, 1), faults.send_calls);
        try std.testing.expectEqual(@as(usize, 0), pair.transport_a.engine.calls.count());
        try std.testing.expect(!pair.transport_a.engine.routing.contains(&pair.record_b.node_id));
    }
}

test "a PONG with a newer ENR sequence is followed by FINDNODE at distance 0" {
    var core = try initEngine();
    defer core.deinit(std.testing.allocator);
    const old = try record(2, 1);
    const newer = try record(2, 2);
    try addMember(&core, &old);
    var controller: Revalidation = undefined;
    controller.init(0, .ip4);
    defer controller.cancel(&core);
    var out: [1_280]u8 = undefined;
    var now_ms: u64 = 0;
    _ = try nextCall(&controller, &core, &out, &now_ms);
    _ = try respond(&core, &controller, &old, &try pong(2), now_ms + 1, 20);
    try std.testing.expectEqual(@as(u64, 0), controller.nextDeadlineMs());

    const fetch = (try controller.startNext(&core, &out, try .init(&.{2}), now_ms + 1)).?;
    var decode: message.DecodeScratch = .{};
    const request = try message.Message.decode(core.calls.requestBytes(fetch.call.handle).?, &decode);
    try std.testing.expectEqualSlices(u16, &.{0}, request.find_node.distances);
    const raw = [_][]const u8{newer.slice()};
    const nodes = message.Message{ .nodes = .{ .request_id = try .init(&.{2}), .total = 1, .enrs = &raw } };
    const consumed = try respond(&core, &controller, &newer, &nodes, now_ms + 2, 21);
    try std.testing.expectEqual(newer.node_id, consumed.responder.?.node_id);
    try std.testing.expectEqual(@as(u64, 2), core.routing.get(&old.node_id).?.record.sequence);
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
    try expectIdle(&controller);
}

test "a member removed while its PING is in flight stays removed" {
    for ([_]bool{ false, true }) |answers| {
        var core = try initEngine();
        defer core.deinit(std.testing.allocator);
        const old = try record(2, 1);
        try addMember(&core, &old);
        var controller: Revalidation = undefined;
        controller.init(0, .ip4);
        defer controller.cancel(&core);
        var out: [1_280]u8 = undefined;
        var now_ms: u64 = 0;
        const call = try nextCall(&controller, &core, &out, &now_ms);
        try std.testing.expectEqual(test_support.endpoint(&old), call.peer);

        // A miss recorded elsewhere evicts the member.
        core.routing.failed(&old.node_id);
        try std.testing.expect(!core.routing.contains(&old.node_id));

        if (answers) {
            const consumed = try respond(&core, &controller, &old, &try pong(3), now_ms + 1, 20);
            try std.testing.expect(consumed.responder == null);
        } else {
            try std.testing.expect(controller.onFailure(&core, call.call.handle));
        }
        try std.testing.expect(!core.routing.contains(&old.node_id));
        try std.testing.expectEqual(@as(usize, 0), core.calls.count());
        try expectIdle(&controller);
    }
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
        revalidation: Revalidation,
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
            node.revalidation.init(0, .ip4);
            node.scratch = .{};
            node.response = .{};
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
        var expired: [64]ActiveCalls.Expired = undefined;
        for (expired[0..node.core.expire(self.now_ms, &expired)]) |call| {
            _ = node.revalidation.onFailure(&node.core, call.handle);
        }
        for (0..node.revalidation.lists.len) |_| {
            std.debug.assert(self.queued < self.queue.len);
            const call = try node.revalidation.startNext(&node.core, &self.queue[self.queued].bytes, self.requestId(), self.now_ms) orelse break;
            self.sent(index, call);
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
                .none => {},
                .request => |*request| {
                    try node.core.prepareResponse(request, &node.response);
                    for (0..types.findnode_response_packets_max) |_| {
                        const length = try node.core.encodeNextResponse(&out, &node.response, self.now_ms) orelse break;
                        self.reply(datagram, out[0..length]);
                    }
                },
                .response => |*response| _ = node.revalidation.onResponse(&node.core, response, self.now_ms),
                .failed => |failed| _ = node.revalidation.onFailure(&node.core, failed.handle),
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

fn initEngine() !Engine {
    var core: Engine = undefined;
    try core.init(std.testing.allocator, try test_support.keyPair(1), try record(1, 1), test_support.engineConfig(), &test_support.seed(1));
    return core;
}

fn addMember(core: *Engine, remote: *const enr.Record) !void {
    const peer = test_support.endpoint(remote);
    try std.testing.expectEqual(RoutingTable.PutResult.inserted, try core.confirmPeer(&peer, remote, 0));
    test_support.installSession(core, peer, 0x55);
}

fn verify(core: *Engine, id: types.NodeId, address: types.Address) !RoutingTable.PutResult {
    return core.routing.upsertVerified(&.{ .node_id = id, .address = address }, &test_support.fakeRecord(id, address, 1), 0);
}

fn variant(base: types.NodeId, salt: usize) types.NodeId {
    var result = base;
    result[31] ^= @intCast(salt);
    return result;
}

/// Advances `now_ms` in 100 ms steps until a call starts. Every call uses request ID 1.
fn nextCall(controller: *Revalidation, core: *Engine, out: []u8, now_ms: *u64) !Engine.OutboundCall {
    for (0..1_000) |_| {
        if (try controller.startNext(core, out, try .init(&.{1}), now_ms.*)) |call| return call;
        now_ms.* += 100;
    }
    return error.TestUnexpectedResult;
}

fn pass(controller: *Revalidation, core: *Engine, remote: *const enr.Record, now_ms: *u64) !void {
    var out: [1_280]u8 = undefined;
    const call = try nextCall(controller, core, &out, now_ms);
    try std.testing.expectEqual(test_support.endpoint(remote), call.peer);
    const consumed = try respond(core, controller, remote, &try pong(remote.sequence), now_ms.* + 1, 20);
    try std.testing.expectEqual(remote.node_id, consumed.responder.?.node_id);
}

fn miss(controller: *Revalidation, core: *Engine, remote: *const enr.Record, now_ms: *u64) !void {
    var out: [1_280]u8 = undefined;
    const call = try nextCall(controller, core, &out, now_ms);
    try std.testing.expectEqual(test_support.endpoint(remote), call.peer);
    try std.testing.expect(controller.onFailure(core, call.call.handle));
    try std.testing.expectEqual(@as(usize, 0), core.calls.count());
}

fn expectIdle(controller: *const Revalidation) !void {
    for (&controller.lists) |*list| try std.testing.expect(list.call == null);
}

fn pong(enr_sequence: u64) !message.Message {
    return .{ .pong = .{
        .request_id = try .init(&.{1}),
        .enr_sequence = enr_sequence,
        .recipient_ip = .{ .ip4 = .{ 203, 1, 1, 1 } },
        .recipient_port = 9_001,
    } };
}

/// Delivers `response` from the remote with key 2 and returns what the controller made of it.
fn respond(
    core: *Engine,
    controller: *Revalidation,
    remote_record: *const enr.Record,
    response: *const message.Message,
    now_ms: u64,
    entropy_seed: u8,
) !Engine.Consumption {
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
    try std.testing.expect(outcome == .accepted);
    const consumed = controller.onResponse(core, &outcome.accepted.event.response, now_ms);
    try std.testing.expect(consumed.consumed);
    return consumed;
}
