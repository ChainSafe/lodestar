const std = @import("std");
const snappy = @import("snappy");
const Gossipsub = @import("../Gossipsub.zig");
const protobuf = @import("../protobuf.zig");
const test_support = @import("../test_support.zig");
const topic_fixture = @import("../topic_fixture.zig");
const topic_mod = @import("../topic.zig");
const topic_policy = @import("../topic_policy.zig");
const processor = @import("../../gossip_processor/root.zig");
const prom = @import("../../metrics/registry.zig");
const varint = @import("../../wire/varint.zig");
const PeerId = @import("../../wire/peer_id.zig").PeerId;
const Now = @import("../../types.zig").Now;
const binding_mod = @import("binding.zig");
const envelope_test = @import("envelope_test.zig");
const fixture = @import("fixture.zig");
const jobs = @import("jobs.zig");
const metrics_export = @import("metrics_export.zig");
const net_fixture = @import("net_fixture.zig");
const net_test = @import("binding_net_test.zig");
const writer_test = @import("writer_test.zig");

const testing = std.testing;
const Inspector = writer_test.Inspector;
const Stage = net_test.Stage;
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";
const slot: u64 = 10;
const root: [32]u8 = @splat(0x42);

/// A node's gossip processor, fed as the NAPI bridge feeds it: messages of the stock
/// path by `admit`, decoded bodies by `deliver`, and each completion routed back by
/// whether its cell bears a body's token.
const Consumer = struct {
    table: processor.GossipProcessor = undefined,
    sink: Gossipsub.MessageSink = undefined,
    identity: PeerId = undefined,
    /// Refuse decoded bodies, as a processor with no room does.
    full: bool = false,
    delivered: usize = 0,
    admitted: usize = 0,

    fn init(self: *Consumer, g: *Gossipsub, digests: []const [4]u8) !void {
        var forks: [4]@import("../../types.zig").ForkEntry = undefined;
        for (digests, forks[0..digests.len]) |digest, *fork| fork.* = .{ .digest = digest, .fork = .gloas };
        const limits: processor.limits.Limits = @splat(.{ .items = 2, .bytes = 128 * 1024 });
        self.* = .{};
        self.table = try processor.GossipProcessor.init(testing.allocator, .{ .limits = limits, .forks = forks[0..digests.len] });
        @memset(std.mem.asBytes(&self.identity), 0);
        self.sink = .{ .context = self, .has_capacity = hasCapacity, .admit = admit, .deliver = deliver };
        g.message_sink = &self.sink;
    }

    fn deinit(self: *Consumer) void {
        self.table.close();
        self.table.deinit();
    }

    fn hasCapacity(context: *anyopaque, kind: processor.limits.Kind, len: usize) bool {
        const self: *Consumer = @ptrCast(@alignCast(context));
        return self.table.checkAdmissionCapacity(kind, len);
    }

    fn admit(context: *anyopaque, candidate: *Gossipsub.MessageAdmission) bool {
        const self: *Consumer = @ptrCast(@alignCast(context));
        const taken = self.table.admit(candidate, candidate.event.admitted_ms, 1, slot);
        self.admitted += @intFromBool(taken);
        return taken;
    }

    fn deliver(context: *anyopaque, decoded: *const Gossipsub.DecodedMessage) Gossipsub.Delivered {
        const self: *Consumer = @ptrCast(@alignCast(context));
        if (self.full) return .full;
        const told = self.table.admitDecoded(decoded, &self.identity, 1, slot);
        self.delivered += @intFromBool(told == .admitted);
        return told;
    }

    /// The cells the table holds: every message it took and has not retired.
    fn held(self: *const Consumer) usize {
        return self.table.diag.occupied;
    }

    /// Hands every queued message to the host, which answers `verdict` for each, and
    /// applies the completions. Returns how many were of decoded bodies.
    fn settle(self: *Consumer, g: *Gossipsub, verdict: Gossipsub.Verdict, now: Now) !usize {
        const checks = self.table.claimChecks(now.millis(), processor.GossipProcessor.batch_max);
        for (checks.tokens[0..checks.len]) |token| try testing.expect(self.table.classify(token, true));
        var batch = self.table.claim(now.millis());
        for (batch.tokens[0..batch.len]) |token| {
            const cell = self.table.get(token).?;
            try testing.expectEqual(processor.limits.Kind.execution_payload, cell.kind);
            try testing.expectEqualStrings(payload_topic, cell.topic[0..cell.topic_len]);
            if (cell.body != null) {
                // No sender and no validation: its handle is stale to every call, and it is no victim.
                try testing.expect(cell.source == null and !cell.replaceable());
                try testing.expectEqual(Gossipsub.ValidationHandle.none, cell.handle);
                try testing.expectEqual(Gossipsub.ReportOutcome.stale_handle, g.report(cell.handle, verdict, now));
                try testing.expect(!g.cancel(cell.handle, now));
            }
        }
        self.table.finish(&batch);
        for (batch.tokens[0..batch.len]) |token| try testing.expect(self.table.report(token, verdict, now.millis()));
        var bodies: usize = 0;
        for (0..processor.GossipProcessor.batch_max) |_| {
            const token = self.table.nextCompletion() orelse break;
            const cell = self.table.get(token).?;
            if (cell.body) |body| {
                try testing.expect(g.reportBody(body, verdict, now));
                bodies += 1;
            } else _ = g.report(cell.handle, verdict, now);
            self.table.retire(token);
        }
        return bodies;
    }
};

/// Counts the frames that bear a message of the whole payload's topic, and loses them
/// unless told to let them by.
const Wholes = struct {
    lost: usize = 0,
    lose: bool = true,

    fn tap(self: *Wholes) net_fixture.Tap {
        return .{ .context = self, .pass = pass };
    }

    fn pass(context: *anyopaque, frame: []const u8) bool {
        const self: *Wholes = @ptrCast(@alignCast(context));
        const whole = bears(frame) catch false;
        self.lost += @intFromBool(whole);
        return !(whole and self.lose);
    }

    fn bears(frame: []const u8) !bool {
        const prefix = try varint.decode(frame);
        var rpc = protobuf.RpcReader.init(frame[prefix.length..]);
        rpc.validator.seacast_ids = true;
        for (0..8192) |_| {
            const item = (try rpc.next()) orelse break;
            if (item == .message and std.mem.eql(u8, item.message.topic, payload_topic)) return true;
        }
        return false;
    }
};

const Trio = struct {
    stage: Stage = .{},
    consumers: [3]Consumer = undefined,

    fn init(self: *Trio, options: Gossipsub.Options, seed: u64) !void {
        self.* = .{};
        try self.stage.init(3, options, true, seed);
        errdefer self.stage.deinit();
        for (&self.consumers, 0..) |*consumer, a| try consumer.init(&self.stage.net.nodes[a], &.{.{ 1, 2, 3, 4 }});
    }

    fn deinit(self: *Trio) void {
        for (&self.consumers, 0..) |*consumer, a| {
            self.stage.net.nodes[a].message_sink = null;
            consumer.deinit();
        }
        self.stage.deinit();
    }

    fn pumpUntilDecoded(self: *Trio, ms: usize) !void {
        for (0..ms) |_| {
            if (self.stage.binding(1).counters.decodes_taken == 1 and self.stage.binding(2).counters.decodes_taken == 1) return;
            try self.stage.net.pump();
        }
        return error.TestNotDecoded;
    }
};

test "a payload reaches each receiver's gossip processor once, whichever of its two ways came first" {
    // The whole message first: the body decoded after it is its duplicate.
    var first: Trio = .{};
    try first.init(net_test.steppedOptions(.devnet_first_seen), 31);
    defer first.deinit();
    try first.stage.publish(0);
    try first.pumpUntilDecoded(4_000);
    try first.stage.net.pumpFor(50);
    for (1..3) |a| {
        const receiver = first.stage.binding(a);
        const consumer = &first.consumers[a];
        try testing.expectEqual(@as(usize, 1), consumer.admitted);
        try testing.expectEqual(@as(usize, 0), consumer.delivered);
        try testing.expectEqual(@as(u64, 1), consumer.table.order);
        try testing.expectEqual(@as(u64, 1), receiver.counters.bodies_duplicate);
        try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().bodies_held);
        try testing.expectEqual(@as(usize, 0), try consumer.settle(&first.stage.net.nodes[a], .accept, first.stage.net.now()));
    }
    try testing.expectEqual(@as(usize, 0), first.consumers[0].held());
    try first.stage.quiet();

    // The segments first: the whole message, lost on its way, is the body's duplicate after.
    var second: Trio = .{};
    try second.init(net_test.steppedOptions(.devnet_first_seen), 32);
    defer second.deinit();
    const net = &second.stage.net;
    var lost: [2]Wholes = .{ .{}, .{} };
    net.link(0, 1).tap = lost[0].tap();
    net.link(0, 2).tap = lost[1].tap();
    try second.stage.publish(0);
    try second.pumpUntilDecoded(4_000);
    try net.pumpFor(20);
    try testing.expect(lost[0].lost >= 1 and lost[1].lost >= 1);
    var compressed: [80_000]u8 = undefined;
    const len = try snappy.raw.compress(second.stage.body, &compressed);
    for (1..3) |a| {
        const g = &net.nodes[a];
        const receiver = second.stage.binding(a);
        const consumer = &second.consumers[a];
        try testing.expectEqual(@as(usize, 1), consumer.delivered);
        try testing.expectEqual(@as(usize, 0), consumer.admitted);
        try testing.expectEqual(@as(usize, 1), consumer.held());
        try testing.expectEqual(@as(u32, 1), receiver.pool.accounting().bodies_held);
        try testing.expect(receiver.nextBody() != null and receiver.freshBody() == null);
        // The whole message now comes from the publisher: known, and not taken again.
        const id = topic_mod.validMessageId(payload_topic, second.stage.body, .{});
        try testing.expect(g.messages.known(id, net.now().millis()));
        try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(g, net.session(a, 0).?, .{ .data = compressed[0..len], .topic = payload_topic }, net.now()));
        try testing.expectEqual(@as(u64, 1), consumer.table.order);
        try testing.expectEqual(@as(usize, 1), try consumer.settle(g, .accept, net.now()));
        try testing.expectEqual(@as(u64, 1), receiver.counters.bodies_delivered);
        try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().bodies_held);
        try testing.expectEqual(@as(usize, 0), consumer.held());
        try testing.expect(!receiver.node.dropped(&second.stage.encoded.id()));
        receiver.audit();
    }
    try net.pumpFor(50);
    for (1..3) |a| try testing.expectEqual(@as(u64, 1), second.consumers[a].table.order);
    try second.stage.quiet();
}

test "a rejected body drops its group and frees its slot, and an ignored one only frees it" {
    for ([_]Gossipsub.Verdict{ .reject, .ignore }) |verdict| {
        var trio: Trio = .{};
        try trio.init(net_test.steppedOptions(.devnet_first_seen), 33);
        defer trio.deinit();
        const net = &trio.stage.net;
        var lost: [2]Wholes = .{ .{}, .{} };
        net.link(0, 1).tap = lost[0].tap();
        net.link(0, 2).tap = lost[1].tap();
        try trio.stage.publish(0);
        try trio.pumpUntilDecoded(4_000);
        try net.pumpFor(20);
        const group = trio.stage.encoded.id();
        const judge = trio.stage.binding(1);
        try testing.expectEqual(@as(u32, 1), judge.pool.accounting().bodies_held);
        try testing.expectEqual(@as(usize, 1), try trio.consumers[1].settle(&net.nodes[1], verdict, net.now()));
        try testing.expectEqual(@as(u32, 0), judge.pool.accounting().bodies_held);
        try testing.expectEqual(verdict == .reject, judge.node.dropped(&group));
        try testing.expectEqual(@as(u64, @intFromBool(verdict == .reject)), judge.counters.bodies_rejected);
        try testing.expectEqual(@as(u64, @intFromBool(verdict == .ignore)), judge.counters.bodies_ignored);
        // A second verdict under the token finds no body.
        try testing.expect(!net.nodes[1].reportBody(.{ .node = 0, .group = group, .generation = 0 }, .reject, net.now()));
        try net.pumpFor(50);
        judge.audit();
        try testing.expect(!trio.stage.binding(2).node.dropped(&group));
    }
}

test "an accepted decoded body is known, kept in the history and forwarded on the payload topic to the mesh peers that lack it" {
    var trio: Trio = .{};
    try trio.init(net_test.steppedOptions(.devnet_first_seen), 37);
    defer trio.deinit();
    const net = &trio.stage.net;
    var lost: [2]Wholes = .{ .{}, .{} };
    net.link(0, 1).tap = lost[0].tap();
    net.link(0, 2).tap = lost[1].tap();
    const g = &net.nodes[1];
    const judge = trio.stage.binding(1);
    const topic = g.overlay.findTopic(payload_topic).?;
    // Two peers that speak stock gossipsub only, in the payload topic's mesh.
    var stock: [2]u16 = undefined;
    var to_stock: [2]Wholes = .{ .{ .lose = false }, .{ .lose = false } };
    for (&stock, &to_stock, 0..) |*index, *seen, tag| {
        index.* = try net.ghost(1, tag);
        const context = g.overlayContext(net.now().millis());
        _ = g.overlay.peerSubscription(&context, index.*, payload_topic, true);
        g.overlay.onGraft(&context, topic, index.*);
        try testing.expect(g.overlay.inMesh(topic, index.*));
        net.out[1][index.*].tap = seen.tap();
    }
    var to_nodes: [2]Wholes = .{ .{ .lose = false }, .{ .lose = false } };
    net.link(1, 0).tap = to_nodes[0].tap();
    net.link(1, 2).tap = to_nodes[1].tap();

    try trio.stage.publish(0);
    try trio.pumpUntilDecoded(4_000);
    try net.pumpFor(20);
    const id = topic_mod.validMessageId(payload_topic, trio.stage.body, .{});
    const group = trio.stage.encoded.id();
    try testing.expectEqual(@as(usize, 1), trio.consumers[1].delivered);
    // Awaited: a duplicate to the whole topic, and not yet a message of it.
    try testing.expect(g.messages.known(id, net.now().millis()));
    try testing.expect(!g.messages.seen.contains(id, net.now().millis()));
    try testing.expect(g.messages.history.get(&g.messages.store, id) == null);
    var compressed: [80_000]u8 = undefined;
    const len = try snappy.raw.compress(trio.stage.body, &compressed);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(g, stock[1], .{ .data = compressed[0..len], .topic = payload_topic }, net.now()));
    try testing.expectEqual(@as(usize, 0), trio.consumers[1].admitted);

    try testing.expectEqual(@as(usize, 1), try trio.consumers[1].settle(g, .accept, net.now()));
    try testing.expect(g.messages.seen.contains(id, net.now().millis()));
    try testing.expect(g.messages.history.get(&g.messages.store, id) != null);
    try testing.expectEqual(@as(u64, 1), g.topic_metrics.get(payload_topic).forwarded);
    try testing.expectEqual(@as(u64, 0), g.topic_metrics.get(payload_topic).published);
    const holders = [_]bool{ judge.holdsWhole(net.session(1, 0).?, &group), judge.holdsWhole(net.session(1, 2).?, &group) };
    try testing.expect(holders[0]);
    try net.pumpFor(20);
    // To the peer that lacks it, not to the one that sent it whole, nor to those that
    // told of holding its group whole.
    try testing.expectEqual(@as(usize, 1), to_stock[0].lost);
    try testing.expectEqual(@as(usize, 0), to_stock[1].lost);
    for (holders, &to_nodes) |holds, *seen| try testing.expectEqual(@as(usize, @intFromBool(!holds)), seen.lost);
    // It is served from the history like any message of the topic.
    test_support.control(g, stock[1], .{ .iwant = .{ .body = &(.{ 0x0a, 20 } ++ id) } }, net.now());
    try net.pumpFor(5);
    try testing.expectEqual(@as(usize, 1), to_stock[1].lost);
    // Once to this node's processor, and not again to the other's for the forward.
    try testing.expectEqual(@as(u64, 1), trio.consumers[1].table.order);
    try testing.expectEqual(@as(usize, 0), trio.consumers[1].admitted + trio.consumers[2].admitted);
    try testing.expectEqual(@as(u64, 1), trio.consumers[2].table.order);
    judge.audit();
}

test "a decoded body that is rejected, ignored or never answered for leaves a later whole copy to its own validation" {
    for ([_]?Gossipsub.Verdict{ .reject, .ignore, null }) |verdict| {
        var trio: Trio = .{};
        try trio.init(net_test.steppedOptions(.devnet_first_seen), 38);
        defer trio.deinit();
        const net = &trio.stage.net;
        var lost: [2]Wholes = .{ .{}, .{} };
        net.link(0, 1).tap = lost[0].tap();
        net.link(0, 2).tap = lost[1].tap();
        try trio.stage.publish(0);
        try trio.pumpUntilDecoded(4_000);
        try net.pumpFor(20);
        const g = &net.nodes[1];
        const consumer = &trio.consumers[1];
        const id = topic_mod.validMessageId(payload_topic, trio.stage.body, .{});
        try testing.expectEqual(@as(usize, 1), consumer.delivered);
        try testing.expect(g.messages.known(id, net.now().millis()));
        if (verdict) |given| {
            try testing.expectEqual(@as(usize, 1), try consumer.settle(g, given, net.now()));
        } else {
            net.advance(g.options.validation_timeout_ms);
            try net.pumpFor(5);
            try testing.expectEqual(@as(u64, 1), trio.stage.binding(1).counters.bodies_expired);
            consumer.table.expire(net.now().millis());
        }
        try testing.expect(!g.messages.known(id, net.now().millis()));
        try testing.expect(g.messages.history.get(&g.messages.store, id) == null);
        try testing.expectEqual(@as(u64, 0), g.topic_metrics.get(payload_topic).forwarded);

        var compressed: [80_000]u8 = undefined;
        const len = try snappy.raw.compress(trio.stage.body, &compressed);
        try testing.expectEqual(@as(?usize, 1), test_support.receiveMessage(g, net.session(1, 0).?, .{ .data = compressed[0..len], .topic = payload_topic }, net.now()));
        try testing.expectEqual(@as(usize, 1), consumer.admitted);
        try testing.expectEqual(@as(usize, 0), try consumer.settle(g, .accept, net.now()));
        try testing.expect(g.messages.seen.contains(id, net.now().millis()));
        try testing.expectEqual(@as(usize, 0), consumer.held());
        trio.stage.binding(1).audit();
    }
}

test "a processor with no room keeps a decoded body waiting, and one never taken gives its slot back at its deadline" {
    var trio: Trio = .{};
    try trio.init(net_test.steppedOptions(.devnet_first_seen), 34);
    defer trio.deinit();
    const net = &trio.stage.net;
    var lost: [2]Wholes = .{ .{}, .{} };
    net.link(0, 1).tap = lost[0].tap();
    net.link(0, 2).tap = lost[1].tap();
    trio.consumers[1].full = true;
    trio.consumers[2].full = true;
    try trio.stage.publish(0);
    try trio.pumpUntilDecoded(4_000);
    try net.pumpFor(20);
    const waiting = trio.stage.binding(1);
    try testing.expect(waiting.counters.bodies_deferred > 0);
    try testing.expectEqual(@as(usize, 0), trio.consumers[1].delivered);
    try testing.expectEqual(@as(u32, 1), waiting.pool.accounting().bodies_held);
    try testing.expect(waiting.freshBody() != null and waiting.nextBody() == null);
    // Not delivered, so not yet known to the whole topic: that way stays open.
    const id = topic_mod.validMessageId(payload_topic, trio.stage.body, .{});
    try testing.expect(!net.nodes[1].messages.known(id, net.now().millis()));

    // Room comes back at one receiver: the same body is taken, once.
    trio.consumers[1].full = false;
    try net.pumpFor(5);
    try testing.expectEqual(@as(usize, 1), trio.consumers[1].delivered);
    try testing.expectEqual(@as(usize, 1), try trio.consumers[1].settle(&net.nodes[1], .accept, net.now()));
    try testing.expectEqual(@as(u32, 0), waiting.pool.accounting().bodies_held);

    // The other never takes it: at the deadline of its first offer the slot is free.
    const stuck = trio.stage.binding(2);
    try testing.expectEqual(@as(u32, 1), stuck.pool.accounting().bodies_held);
    try testing.expect(stuck.schedule().deadline != null);
    net.advance(net.nodes[2].options.validation_timeout_ms);
    try net.pumpFor(5);
    try testing.expectEqual(@as(u64, 1), stuck.counters.bodies_expired);
    try testing.expectEqual(@as(u32, 0), stuck.pool.accounting().bodies_held);
    try testing.expectEqual(@as(usize, 0), trio.consumers[2].delivered);
    try testing.expectEqual(@as(u64, 0), stuck.counters.bodies_rejected);
    stuck.audit();
}

test "a delivered body whose verdict never comes gives its slot back at the processor's deadline" {
    var trio: Trio = .{};
    try trio.init(net_test.steppedOptions(.devnet_first_seen), 35);
    defer trio.deinit();
    const net = &trio.stage.net;
    var lost: [2]Wholes = .{ .{}, .{} };
    net.link(0, 1).tap = lost[0].tap();
    net.link(0, 2).tap = lost[1].tap();
    try trio.stage.publish(0);
    try trio.pumpUntilDecoded(4_000);
    try net.pumpFor(20);
    const slow = trio.stage.binding(1);
    const consumer = &trio.consumers[1];
    try testing.expectEqual(@as(usize, 1), consumer.delivered);
    const cell_deadline = consumer.table.cells[consumer.table.expiry.head].deadline;
    try testing.expectEqual(cell_deadline, slow.nextBody().?.deadline_ms);
    net.advance(net.nodes[1].options.validation_timeout_ms);
    try net.pumpFor(5);
    try testing.expectEqual(@as(u64, 1), slow.counters.bodies_expired);
    try testing.expectEqual(@as(u32, 0), slow.pool.accounting().bodies_held);
    // The processor retires the cell at the same deadline, and a verdict after it is none.
    consumer.table.expire(net.now().millis());
    try testing.expectEqual(@as(usize, 0), consumer.held());
    slow.audit();
}

test "a block removed mid-transfer ends the group it alone committed" {
    var stage: Stage = .{};
    try stage.init(3, net_test.steppedOptions(.committed), false, 36);
    defer stage.deinit();
    const net = &stage.net;
    const group = stage.encoded.id();
    const commitment: binding_mod.Commitment = .{ .group_id = stage.encoded.groupId() };
    for (0..3) |a| stage.binding(a).blockInstalled(root, slot, commitment, stage.binding(a).clock_ns);
    // Fewer than K chunks reach node 1 from the publisher, and none from node 2.
    try testing.expect(stage.encoded.k() >= 2);
    var few: Inspector = .{ .lose_from = 1, .lose_count = 1 << 40 };
    var none: Inspector = .{ .lose_from = 0, .lose_count = 1 << 40 };
    net.link(0, 1).tap = few.tap();
    net.link(2, 1).tap = none.tap();
    try stage.publish(0);
    const receiver = stage.binding(1);
    for (0..2_000) |_| {
        if (receiver.counters.chunks_kept >= 1) break;
        try net.pump();
    } else return error.TestNothingKept;
    try testing.expect(receiver.pool.accounting().frames_held >= 1);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_started);

    receiver.blockRemoved(root, receiver.clock_ns);
    try testing.expect(receiver.node.ended(&group));
    try testing.expectEqual(@as(usize, 0), receiver.chores_len);
    try net.pumpFor(400);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_taken);
    try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().held());
    try testing.expect(receiver.nextBody() == null);
    // The block is still the chain's at the others.
    try testing.expect(!stage.binding(2).node.ended(&group));
    receiver.audit();
}

test "a bid that commits no descriptor authenticates no group under the committed domain" {
    var stage: Stage = .{};
    try stage.init(2, net_test.steppedOptions(.committed), false, 37);
    defer stage.deinit();
    const group = stage.encoded.id();
    const publisher = stage.binding(0);
    const receiver = stage.binding(1);
    publisher.blockInstalled(root, slot, .{ .group_id = stage.encoded.groupId() }, publisher.clock_ns);
    receiver.blockInstalled(root, slot, .none, receiver.clock_ns);
    try testing.expect(receiver.mirror.commitment(&root) == .none);
    try stage.publish(0);
    try stage.net.pumpFor(600);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_started);
    try testing.expect(receiver.nextBody() == null);
    for (0..stage.encoded.n()) |index| try testing.expect(!receiver.node.accepted(&group, @intCast(index)));
    receiver.audit();
}

const Woken = struct {
    count: std.atomic.Value(u32) = .init(0),

    fn waker(self: *Woken) jobs.Waker {
        return .{ .context = self, .wake = wake };
    }

    fn wake(context: ?*anyopaque) void {
        const self: *Woken = @ptrCast(@alignCast(context.?));
        _ = self.count.fetchAdd(1, .monotonic);
    }
};

test "a worker's result is told by the waker, and the network thread does not poll for it" {
    var options = net_test.steppedOptions(.devnet_first_seen);
    options.seacast.?.executor = .worker;
    var stage: Stage = .{};
    try stage.init(2, options, false, 38);
    defer stage.deinit();
    var woken: [2]Woken = .{ .{}, .{} };
    for (0..2) |a| stage.binding(a).setWaker(woken[a].waker());
    const receiver = stage.binding(1);
    try testing.expect(receiver.woken);

    try stage.publish(0);
    var running: usize = 0;
    for (0..400_000) |turn| {
        if (receiver.nextBody() != null) break;
        if (receiver.job_stage == .running) {
            // Nothing is due for a phase the worker runs: its waker is what ends the wait.
            const node_due = receiver.node.nextDeadline();
            const told = receiver.schedule();
            if (told.deadline) |deadline| try testing.expect(node_due != null and deadline.raw.nanoseconds == node_due.?);
            running += 1;
        }
        try stage.net.pumpStill();
        if (turn % 50 == 0) stage.net.advance(1);
        std.Thread.yield() catch {};
    } else return error.TestNoBody;
    try testing.expect(running > 0);
    // The publisher's encode and the receiver's decode ran two phases each.
    try testing.expect(woken[0].count.load(.monotonic) >= 2);
    try testing.expect(woken[1].count.load(.monotonic) >= 2);
    const shown = receiver.nextBody().?;
    try testing.expectEqualSlices(u8, stage.body, shown.bytes());
    try testing.expect(receiver.bodyDone(shown.token, .accepted, receiver.clock_ns));
    try testing.expectEqual(@as(u64, 1), receiver.decode_time.count);
    try stage.quiet();
}

test "the segment topic follows the fork digest at its boundary" {
    const next_digest: [4]u8 = .{ 5, 6, 7, 8 };
    const next_segment = "/eth2/05060708/execution_payload_segment/ssz_snappy";
    const next_payload = "/eth2/05060708/execution_payload/ssz_snappy";
    var later = topic_fixture.segments(next_digest);
    later.epoch = 2;
    const policy = [_]topic_policy.Boundary{ topic_fixture.segments(.{ 1, 2, 3, 4 }), later };
    var options = net_test.steppedOptions(.devnet_first_seen);
    options.topic_policy = &policy;
    const slots_per_epoch = @import("preset").preset.SLOTS_PER_EPOCH;
    const boundary_slot: u64 = 2 * slots_per_epoch;
    const slot_ms = options.seacast.?.clock.slot_duration_ms;

    var stage: Stage = .{};
    try stage.init(3, options, false, 39);
    defer stage.deinit();
    const net = &stage.net;
    net.counting.byte_limit = null;
    try net.subscribe(next_segment);
    try net.settleMesh();
    net.freeze();
    const first_topic = stage.binding(1).topic;
    for (0..3) |a| {
        const binding = stage.binding(a);
        try testing.expectEqual(@as(usize, 1), binding.later.len);
        try testing.expectEqual(boundary_slot, binding.later[0].start_slot);
        try testing.expectEqual(@as(u64, 0), binding.counters.topic_switches);
        for (0..3) |b| if (a != b) try testing.expect(binding.related(net.session(a, b).?));
    }

    // A payload of the last slot before the boundary is in flight when it comes: its
    // group, still live, ends with its topic.
    net.advance((boundary_slot - 1 - slot) * slot_ms);
    try net.pumpFor(20);
    const last = try envelope_test.serialized(testing.allocator, boundary_slot - 1, root, 40_000, 76);
    defer testing.allocator.free(last);
    var last_encoded = try fixture.Encoded.init(testing.allocator, last, boundary_slot - 1, root);
    defer last_encoded.deinit(testing.allocator);
    const old_group = last_encoded.id();
    try testing.expect(last_encoded.k() >= 2);
    var few: Inspector = .{ .lose_from = 1, .lose_count = 1 << 40 };
    var none: Inspector = .{ .lose_from = 0, .lose_count = 1 << 40 };
    net.link(0, 1).tap = few.tap();
    net.link(2, 1).tap = none.tap();
    _ = try net.nodes[0].publish(payload_topic, last, net.now());
    for (0..2_000) |_| {
        if (stage.binding(1).counters.chunks_kept >= 1) break;
        try net.pump();
    } else return error.TestNothingKept;
    try testing.expect(!stage.binding(1).node.ended(&old_group));
    try testing.expect(stage.binding(1).pool.accounting().frames_held >= 1);

    net.advance(slot_ms);
    try net.pumpFor(40);
    net.link(0, 1).tap = null;
    net.link(2, 1).tap = null;
    try testing.expect(stage.binding(1).node.ended(&old_group));
    for (0..3) |a| {
        const binding = stage.binding(a);
        try testing.expectEqual(@as(u64, 1), binding.counters.topic_switches);
        try testing.expect(binding.topic != first_topic and !binding.switch_due);
        try testing.expectEqualStrings(next_segment, binding.topic_name[0..binding.topic_len]);
        try testing.expectEqualSlices(u8, &next_digest, &binding.policy.join.fork_digest);
        for (0..3) |b| if (a != b) try testing.expect(binding.related(net.session(a, b).?));
    }

    // A payload of the new fork goes out on its topics and is decoded from its segments.
    const body = try envelope_test.serialized(testing.allocator, boundary_slot, root, 30_000, 77);
    defer testing.allocator.free(body);
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();
    _ = try net.nodes[0].publish(next_payload, body, net.now());
    for (1..3) |a| {
        const receiver = stage.binding(a);
        const shown = for (0..4_000) |_| {
            if (receiver.nextBody()) |shown| break shown;
            try net.pump();
        } else return error.TestNoBody;
        try testing.expectEqualSlices(u8, body, shown.bytes());
        try testing.expectEqualSlices(u8, &topic_mod.validMessageId(next_payload, body, .{}), &shown.id);
        try testing.expect(receiver.bodyDone(shown.token, .accepted, receiver.clock_ns));
    }
    // The inspector reads the old topic's chunks only: none was written after the boundary.
    try testing.expectEqual(@as(usize, 0), seen.chunks);
    try testing.expect(seen.stock > 0);
    for (0..3) |a| {
        try testing.expectEqual(@as(u64, 0), stage.binding(a).counters.chunks_malformed);
        for (stage.binding(a).counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    }
}

test "at a fork boundary the topic is taken up though the application still has a body, which stays a message of its own topic" {
    const next_segment = "/eth2/05060708/execution_payload_segment/ssz_snappy";
    const next_payload = "/eth2/05060708/execution_payload/ssz_snappy";
    var later = topic_fixture.segments(.{ 5, 6, 7, 8 });
    later.epoch = 2;
    const policy = [_]topic_policy.Boundary{ topic_fixture.segments(.{ 1, 2, 3, 4 }), later };
    var options = net_test.steppedOptions(.devnet_first_seen);
    options.topic_policy = &policy;
    const boundary_slot: u64 = 2 * @import("preset").preset.SLOTS_PER_EPOCH;
    const slot_ms = options.seacast.?.clock.slot_duration_ms;

    var stage: Stage = .{};
    try stage.init(2, options, false, 41);
    defer stage.deinit();
    const net = &stage.net;
    net.counting.byte_limit = null;
    try net.subscribe(next_segment);
    try net.settleMesh();
    net.freeze();
    const g = &net.nodes[1];
    const receiver = stage.binding(1);
    const old_payload = receiver.payload_topic;

    // A payload of the last slot before the boundary is decoded, and its verdict is not given.
    net.advance((boundary_slot - 1 - slot) * slot_ms);
    try net.pumpFor(20);
    const last = try envelope_test.serialized(testing.allocator, boundary_slot - 1, root, 40_000, 78);
    defer testing.allocator.free(last);
    _ = try net.nodes[0].publish(payload_topic, last, net.now());
    const held = for (0..4_000) |_| {
        if (receiver.nextBody()) |shown| break shown.token;
        try net.pump();
    } else return error.TestNoBody;
    try testing.expectEqual(old_payload, receiver.bodyOf(held).?.topic);

    // The boundary comes: nothing waits for the application.
    net.advance(slot_ms);
    try net.pumpFor(10);
    for (0..2) |a| {
        try testing.expectEqual(@as(u64, 1), stage.binding(a).counters.topic_switches);
        try testing.expect(!stage.binding(a).switch_due);
    }
    try testing.expectEqualStrings(next_segment, receiver.topic_name[0..receiver.topic_len]);
    try testing.expect(receiver.payload_topic != old_payload);
    try testing.expect(receiver.bodyOf(held) != null);
    for (0..400) |_| {
        if (stage.binding(0).related(net.session(0, 1).?) and receiver.related(net.session(1, 0).?)) break;
        try net.pump();
    } else return error.TestNotRelated;

    // A payload of the new fork is decoded beside it.
    const body = try envelope_test.serialized(testing.allocator, boundary_slot, root, 30_000, 79);
    defer testing.allocator.free(body);
    _ = try net.nodes[0].publish(next_payload, body, net.now());
    const fresh = for (0..4_000) |_| {
        if (receiver.bodies_len == 2 and receiver.bodies[1].ready) break receiver.bodies[1].token;
        try net.pump();
    } else return error.TestNoBody;
    try testing.expectEqual(receiver.payload_topic, receiver.bodyOf(fresh).?.topic);
    try testing.expectEqualSlices(u8, &topic_mod.validMessageId(next_payload, body, .{}), &receiver.bodyOf(fresh).?.id);

    // The verdict on the old body makes it a message of the old payload topic.
    const old_id = topic_mod.validMessageId(payload_topic, last, .{});
    try testing.expect(g.reportBody(held, .accept, net.now()));
    try testing.expect(g.reportBody(fresh, .accept, net.now()));
    const kept = g.messages.history.get(&g.messages.store, old_id).?;
    try testing.expectEqual(old_payload, g.messages.history.entries[kept].topic);
    try testing.expect(g.messages.seen.contains(old_id, net.now().millis()));
    try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().bodies_held);
    try net.pumpFor(20);
    receiver.audit();
    for (0..2) |a| {
        try testing.expectEqual(@as(u64, 0), stage.binding(a).counters.chunks_malformed);
        for (stage.binding(a).counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    }
}

test "the binding's counters are written as families of their own" {
    var stage: Stage = .{};
    try stage.init(2, net_test.steppedOptions(.devnet_first_seen), false, 40);
    defer stage.deinit();
    try stage.publish(0);
    const shown = try stage.awaitBody(1, 2_000);
    const receiver = stage.binding(1);
    try testing.expect(receiver.bodyDone(shown.token, .accepted, receiver.clock_ns));

    const buffer = try testing.allocator.alloc(u8, 64 * 1024);
    defer testing.allocator.free(buffer);
    var writer = std.Io.Writer.fixed(buffer);
    var encoder: prom.Encoder = .{ .writer = &writer };
    try metrics_export.write(receiver, &encoder);
    const output = writer.buffered();
    var expected: [128]u8 = undefined;
    for ([_][]const u8{
        try std.fmt.bufPrint(&expected, "gossipsub_seacast_chunks_received_total {d}\n", .{receiver.counters.chunks_received}),
        "gossipsub_seacast_chunks_rejected_total{reason=\"malformed\"} 0\n",
        "gossipsub_seacast_groups_decoded_total{result=\"completed\"} 1\n",
        "gossipsub_seacast_decode_seconds_count 1\n",
        "gossipsub_seacast_bodies_total{result=\"accepted\"} 1\n",
        "gossipsub_seacast_bodies_total{result=\"duplicate\"} 0\n",
        "gossipsub_seacast_publishes_total{result=\"refused\"} 0\n",
        "gossipsub_seacast_writes_aborted_total 0\n",
        "gossipsub_seacast_penalties_total{reason=\"invalid_chunk_level1\"} 0\n",
        "gossipsub_seacast_pool_free_slots_count{class=\"body\"} 2\n",
        "gossipsub_seacast_cancels_outstanding_count 0\n",
        "gossipsub_seacast_peer_strikes_count 0\n",
        "gossipsub_seacast_jobs_queued_count 0\n",
    }) |line| {
        if (std.mem.find(u8, output, line) == null) {
            std.debug.print("missing: {s}", .{line});
            return error.TestMissingMetric;
        }
    }
}
