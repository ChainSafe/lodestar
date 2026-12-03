const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const Gossipsub = @import("../Gossipsub.zig");
const gossip_test = @import("../gossipsub_seacast_test.zig");
const test_support = @import("../test_support.zig");
const topic_mod = @import("../topic.zig");
const constants = @import("../constants.zig");
const binding_mod = @import("binding.zig");
const control = @import("control.zig");
const envelope_test = @import("envelope_test.zig");
const fixture = @import("fixture.zig");
const net_fixture = @import("net_fixture.zig");
const writer_test = @import("writer_test.zig");

const testing = std.testing;
const Binding = binding_mod.Binding;
const Inspector = writer_test.Inspector;
const Net = net_fixture.Net;
const payload = seacast.eth.payload;
const object_type = payload.payload_type;
const segment_topic = "/eth2/01020304/execution_payload_segment/ssz_snappy";
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";
const slot: u64 = 10;
const root: [32]u8 = @splat(0x42);

pub fn steppedOptions(domain: @TypeOf(gossip_test.enabled.domain)) Gossipsub.Options {
    var options = gossip_test.enabledOptions();
    options.seacast.?.domain = domain;
    options.seacast.?.executor = .stepped;
    options.seacast.?.deferred_chunks = 64;
    return options;
}

pub const Stage = struct {
    net: Net = .{},
    body: []u8 = &.{},
    /// The body's group, as its publisher encodes it.
    encoded: fixture.Encoded = undefined,

    /// `count` nodes, every pair connected, meshed on the segment topic and frozen.
    pub fn init(self: *Stage, count: usize, options: Gossipsub.Options, whole: bool, seed: u64) !void {
        return self.initBody(count, options, whole, seed, 40_000);
    }

    fn initBody(self: *Stage, count: usize, options: Gossipsub.Options, whole: bool, seed: u64, transaction: usize) !void {
        self.* = .{};
        try self.net.init(count, options, slot, 100);
        errdefer self.net.deinit();
        try self.net.subscribe(segment_topic);
        if (whole) try self.net.subscribe(payload_topic);
        for (0..count) |a| {
            for (a + 1..count) |b| try self.net.connect(a, b);
        }
        try self.net.settleMesh();
        self.body = try envelope_test.serialized(testing.allocator, slot, root, transaction, seed);
        errdefer testing.allocator.free(self.body);
        self.encoded = try fixture.Encoded.initWith(testing.allocator, self.body, slot, root, .{ .data_bytes = 2 * self.body.len + (1 << 20), .parity_bytes = 1 << 22 });
        self.net.freeze();
    }

    pub fn deinit(self: *Stage) void {
        self.encoded.deinit(testing.allocator);
        testing.allocator.free(self.body);
        self.net.deinit();
    }

    pub fn binding(self: *Stage, a: usize) *Binding {
        return self.net.nodes[a].seacast.?;
    }

    pub fn publish(self: *Stage, a: usize) !void {
        _ = try self.net.nodes[a].publish(payload_topic, self.body, self.net.now());
    }

    /// Pumps until `a` has a decoded body to show, for at most `ms` of the nodes' clock.
    pub fn awaitBody(self: *Stage, a: usize, ms: usize) !*const binding_mod.Body {
        for (0..ms) |_| {
            if (self.binding(a).nextBody()) |body| return body;
            try self.net.pump();
        }
        return error.TestNoBody;
    }

    fn expectBody(self: *Stage, a: usize, ms: usize) !void {
        const shown = try self.awaitBody(a, ms);
        try testing.expectEqualSlices(u8, self.body, shown.bytes());
        try testing.expectEqualSlices(u8, &topic_mod.validMessageId(payload_topic, self.body, .{}), &shown.id);
        try testing.expect(shown.token.group.eql(&self.encoded.id()));
        const token = shown.token;
        try testing.expect(self.net.nodes[a].reportBody(token, .accept, self.net.now()));
        try testing.expect(!self.net.nodes[a].reportBody(token, .accept, self.net.now()));
        try testing.expect(self.binding(a).nextBody() == null);
    }

    pub fn quiet(self: *Stage) !void {
        for (self.net.nodes[0..self.net.count]) |*g| {
            for (g.peers.scores.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
            try testing.expectEqual(@as(f64, 0), test_support.invalidDeliveries(g));
            try testing.expectEqual(@as(u64, 0), g.counters.malformed_rpcs);
            const counters = &g.seacast.?.counters;
            for (counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
            try testing.expectEqual(@as(u64, 0), counters.chunks_malformed + counters.writes_aborted + counters.decodes_failed);
        }
    }
};

test "a payload published at one node is decoded from its segments at the others" {
    for ([_]usize{ 2, 3 }) |count| {
        var stage: Stage = .{};
        try stage.init(count, steppedOptions(.devnet_first_seen), false, 1);
        defer stage.deinit();
        var seen: Inspector = .{};
        stage.net.link(0, 1).tap = seen.tap();
        try stage.publish(0);
        for (1..count) |a| try stage.expectBody(a, 2_000);
        try stage.quiet();

        const publisher = stage.binding(0);
        try testing.expectEqual(@as(u64, 1), publisher.counters.published);
        try testing.expectEqual(@as(u64, 0), publisher.counters.publishes_refused);
        try testing.expect(publisher.nextBody() == null);
        for (0..stage.encoded.n()) |index| try testing.expect(publisher.node.accepted(&stage.encoded.id(), @intCast(index)));
        try testing.expect(seen.chunks >= stage.encoded.k());
        try testing.expectEqual(@as(usize, 0), seen.invalid + seen.mixed);
        for (1..count) |a| {
            const receiver = stage.binding(a);
            try testing.expectEqual(@as(u64, 1), receiver.counters.decodes_taken);
            try testing.expectEqual(@as(u64, 1), receiver.counters.bodies_delivered);
            try testing.expectEqual(@as(usize, 0), stage.net.inboxes[a].count);
            // Accepted, it is a message of the whole payload's topic: kept in the history.
            try testing.expectEqual(@as(usize, 1), stage.net.nodes[a].resourceSnapshot().store_entries);
            // Level 2 gave it every chunk: it is a provider of the whole group.
            for (0..stage.encoded.n()) |index| try testing.expect(receiver.node.accepted(&stage.encoded.id(), @intCast(index)));
        }
        // The group's slot passes: every buffer comes back.
        stage.net.advance(3 * 6_000);
        try stage.net.pumpFor(400);
        for (0..count) |a| try testing.expectEqual(@as(u32, 0), stage.binding(a).pool.accounting().held());
    }
}

test "a decoded payload that came whole is not delivered again, and one delivered is known to the whole topic" {
    var stage: Stage = .{};
    try stage.init(2, steppedOptions(.devnet_first_seen), true, 2);
    defer stage.deinit();
    const receiver = stage.binding(1);
    try stage.publish(0);
    try stage.net.pumpFor(300);
    try testing.expectEqual(@as(usize, 1), stage.net.inboxes[1].count);
    try testing.expectEqual(@as(u64, 1), receiver.counters.decodes_taken);
    try testing.expectEqual(@as(u64, 1), receiver.counters.bodies_duplicate);
    try testing.expectEqual(@as(u64, 0), receiver.counters.bodies_delivered);
    try testing.expect(receiver.nextBody() == null and receiver.freshBody() == null);
    try testing.expect(!receiver.node.dropped(&stage.encoded.id()));
    try stage.quiet();

    // The other way about: the segments first, the whole message after.
    var later: Stage = .{};
    try later.init(2, steppedOptions(.devnet_first_seen), false, 3);
    defer later.deinit();
    try later.publish(0);
    try later.expectBody(1, 2_000);
    const g = &later.net.nodes[1];
    const id = topic_mod.validMessageId(payload_topic, later.body, .{});
    try testing.expect(g.messages.known(id, later.net.now().millis()));
    var compressed: [80_000]u8 = undefined;
    const len = try snappy.raw.compress(later.body, &compressed);
    const from = later.net.session(1, 0).?;
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(g, from, .{ .data = compressed[0..len], .topic = payload_topic }, later.net.now()));
    try testing.expectEqual(@as(usize, 0), later.net.inboxes[1].count);
}

test "lost chunks are made up by the code, and past it by asking for them" {
    for ([_]usize{ 1, 6 }) |lost| {
        var stage: Stage = .{};
        try stage.init(2, steppedOptions(.devnet_first_seen), false, 4);
        defer stage.deinit();
        // The first chunk through is what tells the devnet's domain of the group.
        var seen: Inspector = .{ .lose_from = 1, .lose_count = lost };
        var back: Inspector = .{};
        stage.net.link(0, 1).tap = seen.tap();
        stage.net.link(1, 0).tap = back.tap();
        try stage.publish(0);
        try stage.expectBody(1, 8_000);
        try testing.expectEqual(lost, stage.net.link(0, 1).lost);
        try testing.expectEqual(@as(usize, 0), seen.invalid + back.invalid);
        // With fewer than K of the first pushes through, the rest were asked for.
        if (lost > stage.encoded.n() - stage.encoded.k()) try testing.expect(back.wants > 0);
        try stage.quiet();
    }
}

test "a peer that offers and never answers does not keep a payload an honest peer has" {
    var stage: Stage = .{};
    try stage.init(2, steppedOptions(.devnet_first_seen), false, 5);
    defer stage.deinit();
    const net = &stage.net;
    // Every chunk the publisher pushes at first is lost: the receiver hears of the group
    // from the silent peer, and of who holds it from both.
    var seen: Inspector = .{ .lose_from = 0, .lose_count = stage.encoded.n() };
    net.link(0, 1).tap = seen.tap();
    net.counting.byte_limit = null;
    const silent = try net.ghost(1, 0);
    net.freeze();
    var asked: Inspector = .{};
    net.out[1][silent].tap = asked.tap();

    var rpc: gossip_test.RpcBuilder = .{};
    defer rpc.deinit();
    var frame: std.ArrayList(u8) = .empty;
    defer frame.deinit(testing.allocator);
    var data: fixture.Data = undefined;
    var string: [control.string_max]u8 = undefined;
    var every: seacast.FiniteBitmap = .empty;
    for (0..stage.encoded.n()) |index| _ = every.setChecked(@intCast(index));
    try rpc.subscribe(segment_topic, true);
    try rpc.publish(segment_topic, stage.encoded.message(0, &data));
    try rpc.list(1, segment_topic, &.{control.writeOffer(&.initOffer(stage.encoded.id(), every), &string)});
    try net.deliver(1, silent, try rpc.frame(&frame));

    try stage.publish(0);
    try stage.expectBody(1, 6_000);
    try testing.expect(asked.wants > 0);
    try testing.expectEqual(@as(usize, 0), asked.invalid + seen.invalid);
    try testing.expectEqual(@as(u64, 0), stage.binding(1).counters.decodes_failed);
}

test "copies that name a block not yet installed wait for it, and the payload is decoded once it is" {
    var stage: Stage = .{};
    try stage.init(2, steppedOptions(.committed), false, 6);
    defer stage.deinit();
    const group = stage.encoded.id();
    const publisher = stage.binding(0);
    const receiver = stage.binding(1);
    publisher.blockInstalled(root, slot, .{ .group_id = stage.encoded.groupId() }, publisher.clock_ns);
    try stage.publish(0);
    try stage.net.pumpFor(200);
    try testing.expectEqual(@as(u64, 1), publisher.counters.published);
    try testing.expect(receiver.counters.chunks_kept > 0);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_started);
    for (0..stage.encoded.n()) |index| try testing.expect(!receiver.node.accepted(&group, @intCast(index)));
    const waiting = receiver.pool.accounting().frames_held;
    try testing.expect(waiting > 0);

    receiver.blockInstalled(root, slot, .{ .group_id = stage.encoded.groupId() }, receiver.clock_ns);
    try stage.expectBody(1, 6_000);
    try stage.quiet();
    try testing.expectEqual(@as(usize, 0), receiver.chores_len);
}

test "a peer that disconnects mid-transfer leaves no buffer behind and the payload comes by another" {
    var stage: Stage = .{};
    try stage.init(3, steppedOptions(.devnet_first_seen), false, 7);
    defer stage.deinit();
    const net = &stage.net;
    // The publisher's stream to node 1 takes part of an entry, and the session closes on it.
    net.link(0, 1).credit = 9_000;
    try stage.publish(0);
    for (0..400) |_| {
        if (stage.binding(0).writing(net.session(0, 1).?)) break;
        try net.pump();
    } else return error.TestNeverBlocked;
    net.disconnect(0, 1);
    try testing.expectEqual(@as(u64, 0), stage.binding(0).counters.writes_aborted);
    try stage.expectBody(1, 6_000);
    try stage.expectBody(2, 6_000);
    try stage.quiet();
    try testing.expectEqual(@as(u64, 1), stage.binding(0).counters.peers_closed);
    try testing.expectEqual(@as(u64, 1), stage.binding(1).counters.peers_closed);

    // A receiver whose only provider leaves keeps what it has, decodes nothing, and gives
    // everything back when the slot has passed.
    var lone: Stage = .{};
    try lone.init(2, steppedOptions(.devnet_first_seen), false, 8);
    defer lone.deinit();
    var seen: Inspector = .{ .lose_from = 2, .lose_count = 64 };
    lone.net.link(0, 1).tap = seen.tap();
    try lone.publish(0);
    for (0..400) |_| {
        if (lone.binding(1).counters.chunks_kept >= 2) break;
        try lone.net.pump();
    } else return error.TestNothingKept;
    lone.net.disconnect(0, 1);
    try lone.net.pumpFor(200);
    try testing.expect(lone.binding(1).nextBody() == null);
    try testing.expect(lone.binding(1).pool.accounting().frames_held >= 2);
    lone.net.advance(3 * 6_000);
    try lone.net.pumpFor(400);
    try testing.expectEqual(@as(u32, 0), lone.binding(1).pool.accounting().held());
    try testing.expectEqual(@as(u64, 0), lone.binding(1).counters.decodes_started);
}

test "a decode the node awaits no more is stopped and acknowledged, and a body that fails level 3 drops its group" {
    var options = steppedOptions(.devnet_first_seen);
    options.seacast.?.job_steps = 1;
    var stage: Stage = .{};
    try stage.init(2, options, false, 9);
    defer stage.deinit();
    const receiver = stage.binding(1);
    const group = stage.encoded.id();
    try stage.publish(0);
    for (0..2_000) |_| {
        if (receiver.jobBusy() and receiver.bench.job.kind == .decode) break;
        try stage.net.pump();
    } else return error.TestNoDecode;
    try testing.expect(receiver.pool.accounting().pinned > 0);
    try testing.expect(receiver.schedule().runnable);
    try receiver.node.endGroup(group, receiver.clock_ns);
    try stage.net.pumpFor(20);
    try testing.expectEqual(@as(u64, 1), receiver.counters.jobs_cancelled);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_taken);
    try testing.expect(!receiver.jobBusy());
    try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().pinned);
    try testing.expect(receiver.nextBody() == null);
    // The lease of the job's chunks ended with its acknowledgement: the ended group's
    // buffers all come back.
    try stage.net.pumpFor(400);
    try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().held());
    try testing.expectEqual(@as(usize, 0), receiver.node.leases.len());

    var rejected: Stage = .{};
    try rejected.init(2, steppedOptions(.devnet_first_seen), false, 10);
    defer rejected.deinit();
    try rejected.publish(0);
    const shown = try rejected.awaitBody(1, 2_000);
    const judge = rejected.binding(1);
    try testing.expect(judge.bodyDone(shown.token, .rejected, judge.clock_ns));
    try testing.expect(judge.node.dropped(&rejected.encoded.id()));
    try testing.expectEqual(@as(u64, 1), judge.counters.bodies_rejected);
    try rejected.net.pumpFor(50);
    try testing.expect(judge.nextBody() == null);
}

test "proofs checked as jobs and a worker's thread give the same payload, and a binding shuts down under a job" {
    var options = steppedOptions(.devnet_first_seen);
    options.seacast.?.executor = .worker;
    options.seacast.?.defer_proofs = true;
    var stage: Stage = .{};
    try stage.init(3, options, false, 11);
    defer stage.deinit();
    try stage.publish(0);
    for (1..3) |a| {
        // The worker runs in its own time: the nodes' clock moves a millisecond in fifty turns.
        for (0..400_000) |turn| {
            if (stage.binding(a).nextBody() != null) break;
            try stage.net.pumpStill();
            if (turn % 50 == 0) stage.net.advance(1);
            std.Thread.yield() catch {};
        } else return error.TestNoBody;
        try stage.expectBody(a, 1);
        try testing.expect(stage.binding(a).counters.proofs_checked >= stage.encoded.k());
    }
    try stage.quiet();

    // A second payload is published and the nodes are torn down while its jobs run.
    testing.allocator.free(stage.body);
    stage.body = try envelope_test.serialized(testing.allocator, slot, root, 30_000, 99);
    try stage.publish(0);
    for (0..400_000) |turn| {
        if (stage.binding(0).jobBusy() or stage.binding(1).jobBusy()) break;
        try stage.net.pumpStill();
        if (turn % 50 == 0) stage.net.advance(1);
    } else return error.TestNoJob;
}

test "a body that is no envelope, or one too many, is not published as chunks and takes no slot" {
    var stage: Stage = .{};
    try stage.init(2, steppedOptions(.devnet_first_seen), false, 12);
    defer stage.deinit();
    const publisher = stage.binding(0);
    const g = &stage.net.nodes[0];
    var junk: [2_000]u8 = @splat(0x77);
    _ = try g.publish(payload_topic, &junk, stage.net.now());
    try testing.expectEqual(@as(u64, 1), publisher.counters.publishes_refused);
    try testing.expectEqual(@as(u32, 0), publisher.pool.accounting().held());

    // A payload published twice is the whole topic's duplicate before it is SEACAST's.
    try stage.publish(0);
    try testing.expectError(error.Duplicate, stage.publish(0));
    try testing.expectEqual(@as(u64, 1), publisher.counters.publishes_queued);
    for ([_]u64{ 21, 22, 23 }) |seed| {
        const other = try envelope_test.serialized(testing.allocator, slot, root, 20_000, seed);
        defer testing.allocator.free(other);
        _ = try g.publish(payload_topic, other, stage.net.now());
    }
    try testing.expect(publisher.counters.publishes_refused >= 2);
    try stage.net.pumpFor(600);
    try testing.expect(publisher.counters.published >= 1);
    publisher.audit();
}

test "a plain group wider than a peer's queue reaches its peer by pushes and asks, in the unit's slots" {
    const topic_fixture = @import("../topic_fixture.zig");
    const topic_policy = @import("../topic_policy.zig");
    var boundary = topic_fixture.segments(.{ 1, 2, 3, 4 });
    boundary.rules[@intFromEnum(topic_policy.Kind.execution_payload)].ssz_max = 4 * 1024 * 1024;
    const policy = [_]topic_policy.Boundary{boundary};
    var options = steppedOptions(.devnet_first_seen);
    options.topic_policy = &policy;
    options.seacast.?.job_steps = 64;
    options.seacast.?.queue_entries = 64;
    var stage: Stage = .{};
    try stage.initBody(2, options, false, 13, 2_500_000);
    defer stage.deinit();
    const publisher = stage.binding(0);
    const receiver = stage.binding(1);
    try testing.expectEqual(@as(u32, 299), publisher.policy.type_params.max_indices);
    try testing.expect(stage.encoded.n() == stage.encoded.k() and stage.encoded.n() > publisher.config.queue_entries);
    var back: Inspector = .{};
    stage.net.link(1, 0).tap = back.tap();

    try stage.publish(0);
    try stage.expectBody(1, 10_000);
    try stage.quiet();
    try testing.expect(back.wants > 0);
    try testing.expectEqual(@as(usize, 0), back.invalid);
    for (0..stage.encoded.n()) |index| try testing.expect(receiver.node.accepted(&stage.encoded.id(), @intCast(index)));
    // Every frame is of the unit's size: none took a large slot.
    inline for (.{ publisher, receiver }) |binding| {
        const accounting = binding.pool.accounting();
        try testing.expectEqual(stage.encoded.n(), accounting.frames_held);
        try testing.expectEqual(@as(u32, 0), accounting.large_held);
    }
}

test "a peer that spends its first-seen admissions on groups that carry nothing leaves a place for the published group, which is decoded" {
    var stage: Stage = .{};
    try stage.init(2, steppedOptions(.devnet_first_seen), false, 9);
    defer stage.deinit();
    const net = &stage.net;
    const g = &net.nodes[1];
    const receiver = stage.binding(1);
    const flooder = try net.ghost(1, 0);
    const other = try net.ghost(1, 1);
    for ([_]u16{ flooder, other }) |index| _ = g.overlay.peerSubscription(&g.overlayContext(net.now().millis()), index, segment_topic, true);

    // Two groups of the flooder's for the wall slot and two for the next, before any other:
    // each a frame of its group whose chunk is not the one its proof leads to.
    var bodies: [5][20_000]u8 = undefined;
    var groups: [5]fixture.Encoded = undefined;
    var made: usize = 0;
    defer for (groups[0..made]) |*group| group.deinit(testing.allocator);
    for (&bodies, &groups, [_]u64{ slot, slot, slot + 1, slot + 1, slot + 1 }, 0..) |*body, *group, of_slot, at| {
        fixture.fill(100 + at, body);
        group.* = try fixture.Encoded.init(testing.allocator, body, of_slot, @splat(@intCast(0x70 + at)));
        made += 1;
    }
    var frame: fixture.Frame = undefined;
    var data: fixture.Data = undefined;
    for (groups[0..4]) |*group| {
        const bogus = group.frame(0, &frame);
        bogus[bogus.len - 1] ^= 0xff;
        try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(g, flooder, .{ .data = fixture.compress(bogus, &data), .topic = segment_topic }, net.now()));
    }
    for (groups[0..4], [_]bool{ true, false, true, false }) |*group, taken| {
        try testing.expectEqual(taken, receiver.mirror.admitted(&group.key()));
        try testing.expect(!receiver.node.accepted(&group.id(), 0));
    }
    // Another node's group for the next slot has its place.
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(g, other, .{ .data = groups[4].message(0, &data), .topic = segment_topic }, net.now()));
    try testing.expect(receiver.mirror.admitted(&groups[4].key()) and receiver.node.accepted(&groups[4].id(), 0));

    try stage.publish(0);
    try stage.expectBody(1, 6_000);
    try testing.expect(receiver.mirror.admitted(&stage.encoded.key()));
    try testing.expectEqual(@as(u64, 1), receiver.counters.decodes_taken);
    // The flooder alone is charged, for the chunks of the two groups it had admitted.
    try testing.expectEqual(@as(u64, 2), receiver.counters.penalties[@intFromEnum(seacast.PenaltyReason.invalid_chunk_level1)]);
    try testing.expectEqual(@as(f64, 2), test_support.invalidDeliveries(g));
    try testing.expect(g.peers.score(g.logical(net.session(1, 0).?), net.now().millis()) >= 0);
}

test "a decode has its body slot whatever is published while it runs, and the publishes behind it go out after" {
    var options = steppedOptions(.devnet_first_seen);
    options.seacast.?.job_steps = 1;
    var stage: Stage = .{};
    try stage.init(2, options, false, 14);
    defer stage.deinit();
    const net = &stage.net;
    const receiver = stage.binding(1);
    try testing.expectEqual(@as(u32, 2), receiver.pool.slotCount(.body));

    try stage.publish(0);
    for (0..20_000) |_| {
        if (receiver.job_stage == .running and receiver.bench.job.kind == .decode and receiver.bench.job.phase == .solve) break;
        try net.pump();
    } else return error.TestNoDecode;
    // The receiver publishes two bodies of its own while the decode has no body slot yet.
    var taken: usize = 0;
    for ([_]u64{ 31, 32 }) |seed| {
        const other = try envelope_test.serialized(testing.allocator, slot, root, 20_000, seed);
        defer testing.allocator.free(other);
        const before = receiver.counters.publishes_queued;
        _ = try net.nodes[1].publish(payload_topic, other, net.now());
        taken += receiver.counters.publishes_queued - before;
    }
    try testing.expectEqual(@as(usize, 1), taken);
    try testing.expectEqual(@as(u64, 1), receiver.counters.publishes_refused);
    try testing.expectEqual(@as(u32, 1), receiver.pool.freeCount(.body));

    try stage.expectBody(1, 60_000);
    for (0..60_000) |_| {
        if (receiver.counters.published == 1) break;
        try net.pump();
    } else return error.TestNotPublished;
    try testing.expectEqual(@as(usize, 0), receiver.jobsQueued());
    receiver.audit();
}

test "fewer than two body slots are refused: a decode's is never a publish's" {
    var options = steppedOptions(.devnet_first_seen);
    options.seacast.?.body_slots = 1;
    try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, options));
}

test "a body whose envelope names a slot outside the live window is not published as chunks, whatever the slot" {
    for ([_]@TypeOf(gossip_test.enabled.domain){ .devnet_first_seen, .committed }) |domain| {
        var stage: Stage = .{};
        try stage.init(2, steppedOptions(domain), false, 15);
        defer stage.deinit();
        const publisher = stage.binding(0);
        for ([_]u64{ std.math.maxInt(u64), std.math.maxInt(u64) - 1, slot + 2, slot - @import("config.zig").live_slots, 0 }, 0..) |named, at| {
            const body = try envelope_test.serialized(testing.allocator, named, root, 2_000, 40 + at);
            defer testing.allocator.free(body);
            _ = try stage.net.nodes[0].publish(payload_topic, body, stage.net.now());
            try testing.expectEqual(@as(u64, at + 1), publisher.counters.publishes_refused);
        }
        try testing.expectEqual(@as(u64, 0), publisher.counters.publishes_queued);
        try testing.expectEqual(@as(u32, 0), publisher.pool.accounting().held());
        try stage.net.pumpFor(20);
        publisher.audit();
    }
}
