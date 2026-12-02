const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const state = @import("state.zig");
const ProbeOutcome = state.ProbeOutcome;
const support = @import("test_support.zig");
const World = support.LabWorld;
const allBits = support.allBits;
const group = support.group;
const labChunk = support.labChunk;
const types = @import("types.zig");
const Ask = types.Ask;
const GroupId = types.GroupId;
const NodeConfig = types.NodeConfig;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

fn roomy() NodeConfig {
    var config = support.smallConfig();
    config.capacities.max_asks = 256;
    config.capacities.max_ask_peers = 256;
    config.capacities.max_penalties = 16;
    config.capacities.fill_quorum = 1;
    return config;
}

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

/// Advances to the time of `g`'s delayed duty, which fires.
fn fireDuty(w: *World, g: GroupId) !void {
    const record = w.node.groups.get(&g).?;
    const at = record.reconsider_at.?;
    try testing.expect(record.reconsider_timer != null);
    _ = w.advance(at -| w.now, 256);
}

/// A node that keeps its decode of `g` for later, holding chunks 0 to 3 of
/// 8, with `K` of 4.
fn later(w: *World, g: GroupId, peers: PeerId) !void {
    w.codec.n = 8;
    w.codec.k = 4;
    w.policy.later = types.seconds(5);
    try linkAll(w, peers);
    for (0..4) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    try testing.expect(w.node.groups.get(&g).?.reconsider_timer != null);
    for (1..peers + 1) |peer| _ = w.take(peer);
}

/// Whether a probe was written to `peer`.
fn probeWritten(w: *World, peer: PeerId) bool {
    var written = false;
    for (0..256) |_| {
        const entry = switch (w.next(peer)) {
            .send => |entry| entry,
            .again => continue,
            .wait, .empty => return written,
        };
        for (entry.wants.constSlice()) |*want| written = written or want.probe;
    }
    unreachable;
}

test "a holding is kept, names its holders and frees the room of what was written" {
    var config = roomy();
    config.cancel_enabled = false;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    try w.connect(3);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(2);
    const item: @import("message.zig").Queued = .{ .chunk = .{ .group = g, .index = 0, .solicited = true } };
    try testing.expect(w.node.enqueue(2, item, false));
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);
    try testing.expect(w.node.sends.in_flight > 0);
    w.holding(2, g, .fromIndices(&.{ 0, 5 }), false);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.holders.contains(.{ g, 0 }, 2) and w.node.holders.contains(.{ g, 5 }, 2));
    try testing.expect(w.node.pairs.peerHas(.{ 2, g }).?.ttl == w.node.config.have_ttl);
    // A bit held already frees the room of a copy written since.
    try testing.expect(w.node.enqueue(2, item, false));
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);
    try testing.expect(w.node.sends.sent.containsKey(.{ 2, g, 0 }));
    w.holding(2, g, .singleton(0), false);
    try testing.expect(!w.node.sends.sent.containsKey(.{ 2, g, 0 }));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);

    // A claim of the whole group makes a claimant only of a link that has
    // joined the type; a bitmap past the count is its sender's fault.
    w.holding(2, g, allBits(8), true);
    w.holding(3, g, allBits(8), true);
    try testing.expect(w.node.inSet(.{ .claims = g }, 2) and !w.node.inSet(.{ .claims = g }, 3));
    try testing.expect(w.node.pairs.peerHas(.{ 3, g }).?.claim_all);
    w.holding(2, g, allBits(9), false);
    try testing.expectEqual(@as(usize, 1), w.penalties());
    // Nothing is kept of a group that has ended.
    try w.node.endGroup(g, w.now);
    w.settle();
    w.holding(2, g, allBits(8), true);
    try testing.expect(w.node.pairs.isEmpty() and w.node.claims.isEmpty());
}

const Case = enum { written, silent, left, unwritten, closed, verifying, refused };

test "a probe fails where it was written and its answer could be taken, and its failure is held against nobody: its claimant is parked and is none" {
    for (std.enums.values(Case)) |case| {
        var config = roomy();
        if (case == .refused) config.capacities.max_stored_chunks = 4;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        const g = group(1);
        try later(&w, g, 2);
        w.holding(2, g, allBits(8), true);
        const record = w.node.groups.get(&g).?;
        try testing.expect(record.deferred == true);
        const ask: Ask = .init(g, record.probe.?);
        const duty_at = record.duty_at.?;
        try testing.expect(w.node.probe_asks.contains(ask) and !w.node.gated(ask));
        try testing.expect(w.node.promises.get(ask, 2) == null);
        if (case != .unwritten) {
            try testing.expect(probeWritten(&w, 2));
            try testing.expect(w.node.promises.get(ask, 2) != null and record.probe_sent);
        }
        switch (case) {
            .closed => {
                w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
                w.settle();
                try testing.expectEqual(@as(?ProbeOutcome, .none), record.probe_ok);
                try testing.expectEqual(@as(?types.Timestamp, duty_at), record.reconsider_at);
                try testing.expect(!w.node.probe_asks.contains(ask));
            },
            .verifying => {
                // The claimant answers, and its answer waits for the
                // host's verdict when the probe's time is up.
                w.codec.proof = .pending;
                try testing.expect(w.recv(2, labChunk(g, ask.index, 0)));
            },
            .refused => {
                // The claimant answers, and this node has no room for it.
                try testing.expect(!w.recv(2, labChunk(g, ask.index, 0)));
                try testing.expect(!w.node.accepted(&g, ask.index));
            },
            // The claimant says once more that it holds the group whole,
            // and does not answer.
            .written => w.holding(2, g, allBits(8), true),
            // A claimant that says nothing more may have ended the group.
            .silent, .unwritten => {},
            // It claimed again, and then took its JOIN back.
            .left => {
                w.holding(2, g, allBits(8), true);
                w.node.onLeave(w.node.slots.stamp(2), object_type);
            },
        }
        try fireDuty(&w, g);
        const failed = case == .written or case == .silent or case == .left;
        const verdict: ProbeOutcome = if (failed) .failed else .none;
        try testing.expectEqual(@as(?ProbeOutcome, verdict), record.probe_ok);
        // Whatever the claimant did, its silence may be a group it ended:
        // nothing is held against it. It is asked last for the group, and
        // its claim puts nothing more off.
        try testing.expectEqual(@as(usize, 0), w.penalties());
        try testing.expectEqual(failed, w.node.parked(2, &g, w.now));
        if (failed) try testing.expect(!w.node.inSet(.{ .claims = g }, 2));
        if (case == .verifying or case == .refused) try testing.expect(w.node.inSet(.{ .claims = g }, 2));
        try testing.expect(!w.node.probe_asks.contains(ask));
        if (case != .closed) try testing.expect(!probeWritten(&w, 2));
        // With no verified answer the repair is this node's.
        try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        try testing.expect(record.reconsider_at == null);
    }
}

test "a claim goes with the holding that made it: a claimant whose holding lapsed is none" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.holding(2, g, allBits(8), true);
    try testing.expect(w.node.inSet(.{ .claims = g }, 2));
    for (0..w.node.config.have_ttl) |_| {
        w.node.groups.getMut(&g).?.last_activity = w.now;
        w.beat();
    }
    try testing.expect(!w.node.ended(&g));
    try testing.expect(w.node.pairs.peerHas(.{ 2, g }) == null);
    try testing.expect(!w.node.inSet(.{ .claims = g }, 2));
    try testing.expectEqual(@as(usize, 0), w.node.countOf(.{ .claims = g }));
}

test "a probe passes only by the claimant's own verified copy, which discharges the duty" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 3);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    const ask: Ask = .init(g, record.probe.?);
    try testing.expect(probeWritten(&w, 2));

    // Another peer's copy of the probed chunk is stored, and passes
    // nothing: the claimant's promise stays open.
    try testing.expect(w.recv(1, labChunk(g, ask.index, 0)));
    try testing.expect(w.node.accepted(&g, ask.index) and record.probe_ok == null);
    try testing.expect(w.node.promises.get(ask, 2) != null);
    // Nor does a frame of the claimant's that fails the check under the
    // chunk's id.
    w.codec.bad_tag = 99;
    var junk = labChunk(g, ask.index, 0);
    junk.frame.tag = 99;
    try testing.expect(!w.recv(2, junk));
    try testing.expect(record.probe_ok == null);
    try testing.expectEqual(@as(usize, 1), w.penalties());
    // Its own copy does, a duplicate too.
    try testing.expect(!w.recv(2, labChunk(g, ask.index, 0)));
    try testing.expectEqual(@as(?ProbeOutcome, .passed), record.probe_ok);
    try testing.expect(w.node.promises.get(ask, 2) == null and w.node.gated(ask));

    try fireDuty(&w, g);
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    try testing.expect(w.node.popDecodeJob(&w.inputs) == null and record.reconsider_at == null);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a probed chunk that came from another peer does not answer for the claimant" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 3);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    try testing.expect(probeWritten(&w, 2));
    try testing.expect(w.recv(3, labChunk(g, record.probe.?, 0)));
    w.holding(2, g, allBits(8), true);
    try fireDuty(&w, g);
    try testing.expectEqual(@as(?ProbeOutcome, .failed), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expect(w.node.parked(2, &g, w.now) and !w.node.inSet(.{ .claims = g }, 2));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
}

test "what peers say they hold puts a repair off once, and discharges nothing" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 2);
    _ = try w.node.push_in.insert(.{ 2, object_type, 0, 0 });
    // A relation peer names every index, and claims nothing.
    w.holding(2, g, allBits(8), false);
    const record = w.node.groups.get(&g).?;
    try testing.expectEqual(@as(u32, 8), w.node.knownInScope(&g, w.catalog()).popcount());
    try testing.expect(record.deferred == null);
    try fireDuty(&w, g);
    // Waited for once: the duty stands, with its timer.
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    try testing.expect(record.waited == true and record.reconsider_timer != null);
    try testing.expect(w.node.popDecodeJob(&w.inputs) == null);
    // The holdings still stand, and nothing came: this node rebuilds.
    try fireDuty(&w, g);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expect(w.node.groups.bits(&g, .mine).?.eql(&Bitmap.allBits(8)));
    try testing.expect(w.take(2).claim_all);
    try testing.expect(w.decodeNext().?.object);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

/// A node as `later`, of a type whose repair is sampled across the other
/// axis, whose claimant has passed its probe.
fn sampled(w: *World, g: GroupId, row: GroupId) !void {
    const Steps = struct {
        const one: []const types.RepairStep = &.{.{ 2, 0 }};
    };
    w.policy.type_params.repair_sample = Steps.one;
    w.policy.type_params.sample_wait = types.seconds(1);
    // Of the row, indices the column's chunks fill and one they do not:
    // it stays open, and nothing the column lacks is owed there.
    w.policy.other = row;
    w.policy.other_interest = .fromIndices(&.{ 0, 1, 2, 3, 100 });
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 4 };
    try later(w, g, 3);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    try testing.expect(probeWritten(w, 2));
    try testing.expect(w.recv(2, labChunk(g, record.probe.?, 0)));
    try testing.expectEqual(@as(?ProbeOutcome, .passed), record.probe_ok);
    for (1..4) |peer| _ = w.take(peer);
}

test "a repair is sampled across the other axis, and held done only by the samples that came" {
    for ([_]bool{ true, false }) |answered| {
        var w = try World.init(gpa, roomy());
        defer w.deinit(gpa);
        const g = group(1);
        const row = group(9);
        try sampled(&w, g, row);
        const record = w.node.groups.get(&g).?;
        try fireDuty(&w, g);
        // Two of the indices lacked are asked of custodians of the other
        // axis, never of the claimant, and the duty waits for them.
        const asked = w.node.rsamples.get(g).?.*;
        try testing.expectEqual(@as(usize, 2), asked.len);
        try testing.expectEqual(@as(u32, 0), w.asksOf(2, row).popcount());
        const of_others = w.asksOf(1, row).bitOr(&w.asksOf(3, row));
        for (asked.constSlice()) |index| try testing.expect(of_others.has(index));
        try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
        try testing.expect(record.reconsider_timer != null);

        if (answered) {
            for (asked.constSlice()) |index| try testing.expect(w.recv(1, labChunk(g, index, 0)));
        }
        try fireDuty(&w, g);
        if (answered) {
            try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
            try testing.expect(w.node.popDecodeJob(&w.inputs) == null and record.reconsider_at == null);
        } else {
            try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        }
        try testing.expectEqual(@as(usize, 0), w.penalties());
    }
}

test "a sample this node has no room for, or nobody to ask, is no evidence of a repair" {
    const Lack = enum { room, custodian, queue };
    for (std.enums.values(Lack)) |lack| {
        var config = roomy();
        if (lack == .room) config.capacities.max_repair_samples = 0;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        const g = group(1);
        const row = group(9);
        try sampled(&w, g, row);
        switch (lack) {
            .room => {},
            .custodian => for ([_]PeerId{ 1, 3 }) |peer| w.node.disconnectPeer(w.node.slots.stamp(peer), w.now),
            .queue => for ([_]PeerId{ 1, 3 }) |peer| {
                for (0..64) |_| {
                    if (!w.node.enqueue(peer, .fromHave(.initHolding(group(50), .singleton(0), false, false)), false)) break;
                }
            },
        }
        try testing.expectEqual(types.RepairVerdict.not_repaired, w.node.repairVerdict(g, w.now, w.catalog()));
        try testing.expect(w.node.rsample_asked.isEmpty());
        try fireDuty(&w, g);
        try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        try testing.expectEqual(@as(usize, 0), w.penalties());
    }
}

test "what peers hold across the other axis counts as known, and what this node owes there as missing" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 4 };
    try later(&w, g, 2);
    _ = try w.node.push_in.insert(.{ 2, object_type, 0, 0 });
    const catalog = w.catalog();
    try testing.expectEqual(@as(u32, 4), w.node.knownAcross(&g, catalog).popcount());
    w.holding(2, row, .fromIndices(&.{ 5, 6 }), false);
    try testing.expect(w.node.knownAcross(&g, catalog).eql(&Bitmap.fromIndices(&.{ 0, 1, 2, 3, 5, 6 })));
    try testing.expectEqual(@as(u32, 4), w.node.knownInScope(&g, catalog).popcount());
    // Every index of the row is in this node's interest: those it lacks
    // are owed.
    try testing.expect(w.node.owedMissing(&g, catalog));
    w.policy.interest = .allBits(4);
    w.node.groups.putBits(row, .interest, .allBits(4)) catch unreachable;
    try testing.expect(!w.node.owedMissing(&g, catalog));
}

test "a rebuilt chunk is pushed to its budget of the peers that lack it, and offered to the rest" {
    var config = roomy();
    config.fan_in = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.n = 4;
    w.codec.k = 2;
    w.policy.type_params.repair_budget = true;
    try linkAll(&w, 5);
    const g = group(1);
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    for (1..6) |peer| _ = w.take(peer);
    for (2..6) |peer| _ = try w.node.push_out.insert(.{ peer, object_type, 0, 0 });
    try testing.expect(w.decodeNext().?.object);
    var pushed: usize = 0;
    var offered: usize = 0;
    for (2..6) |peer| {
        const sent = w.take(peer);
        pushed += sent.chunks;
        offered += sent.offered.popcount();
    }
    // Two chunks rebuilt, each pushed to `R_NODE` peers and offered to
    // the two others.
    try testing.expectEqual(2 * w.node.config.rNode(), pushed);
    try testing.expectEqual(@as(usize, 2 * (4 - w.node.config.rNode())), offered);
}

test "a sampler completes on the indices it declared" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .all);
    const g = group(1);
    const wanted: Bitmap = .fromIndices(&.{ 2, 5 });
    w.node.sample(g, wanted, w.now, w.catalog());
    try testing.expect(w.recv(1, labChunk(g, 2, 0)));
    try testing.expectEqual(types.GroupState.collecting, w.node.groupState(&g).?);
    try testing.expect(w.node.groups.bits(&g, .interest).?.eql(&wanted));
    try testing.expect(w.recv(1, labChunk(g, 5, 0)));
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    // A sampler rebuilds nothing.
    try testing.expect(w.node.popDecodeJob(&w.inputs) == null);
}

test "a sampler asks one peer for each sample of a scope, in two phases, with one wait a sample" {
    var config = roomy();
    config.sample_outstanding = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    try w.linkAs(2, .derived);
    try w.linkAs(3, .declared);
    try w.linkAs(4, .all);
    const g = group(1);
    const bits: Bitmap = .fromIndices(&.{ 2, 5, 6, 7 });
    const catalog = w.catalog();
    w.node.sample(g, bits, w.now, catalog);
    // Declared again, nothing more is asked: a sample has one wait.
    w.node.sample(g, bits, w.now, catalog);

    // The peers that serve the indices get one each; a third goes through
    // a forwarding link; nothing is asked of high custody in the first
    // phase.
    var direct: Bitmap = .empty;
    for ([_]PeerId{ 1, 2 }) |peer| {
        const asked = w.asksOf(peer, g);
        try testing.expectEqual(@as(u32, 1), asked.popcount());
        direct.bitOrAssign(&asked);
    }
    try testing.expectEqual(@as(u32, 2), direct.popcount());
    var routed: usize = 0;
    for (0..64) |_| {
        const entry = switch (w.next(3)) {
            .send => |entry| entry,
            .again => continue,
            .wait, .empty => break,
        };
        for (entry.wants.constSlice()) |*want| {
            routed += 1;
            try testing.expect(want.standing and want.hops == w.policy.type_params.route_hops);
        }
    }
    try testing.expectEqual(@as(usize, 1), routed);
    try testing.expectEqual(@as(u32, 0), w.asksOf(4, g).popcount());
    try testing.expectEqual(@as(usize, 3), w.node.sampled_from.len());
    try testing.expectEqual(@as(usize, 4), w.node.sample_armed.len());
    try testing.expect(w.node.samples_in_flight.isEmpty());

    // A timer that is not the sample's fires nothing.
    const stale: @import("timers.zig").Token = .{ .slot = 0, .generation = 1 << 40 };
    w.node.resample(g, 2, null, true, stale, w.now, catalog);
    try testing.expectEqual(@as(usize, 4), w.node.sample_armed.len());

    // The first phase runs out: one sample is asked of high custody, and
    // the others wait for its place.
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expectEqual(@as(u32, 1), w.asksOf(4, g).popcount());
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.len());
    try testing.expectEqual(@as(usize, 3), w.node.held_samples.len);
    try testing.expectEqual(@as(usize, 1), w.node.sample_armed.len());
    try testing.expect(w.node.parked(1, &g, w.now) and w.node.parked(2, &g, w.now));

    // Its wait runs out too: nobody is left to ask, of this sample or of
    // those held back, and the host is told.
    _ = w.advance(w.policy.type_params.sample_retry2, 64);
    try testing.expect(w.node.samples_in_flight.isEmpty() and w.node.held_samples.isEmpty());
    try testing.expect(w.node.sample_armed.isEmpty());
    var out_of_reach: Bitmap = .empty;
    while (w.node.popUnreachable()) |missing| out_of_reach.bitOrAssign(&missing.bits);
    try testing.expect(out_of_reach.eql(&bits));
    for (1..5) |peer| try testing.expectEqual(@as(u32, 0), w.asksOf(peer, g).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a sample that comes ends its wait's effect, and one whose wait has no timer is told out of reach" {
    var config = roomy();
    config.capacities.max_timers = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    try w.linkAs(2, .derived);
    const g = group(1);
    w.node.sample(g, .fromIndices(&.{ 2, 5 }), w.now, w.catalog());
    try testing.expectEqual(@as(usize, 1), w.node.sample_armed.len());
    try testing.expectEqual(@as(usize, 1), w.node.sampled_from.len());
    const missing = w.node.popUnreachable().?;
    try testing.expectEqual(@as(u32, 1), missing.bits.popcount());
    const asked = w.asksOf(1, g).bitOr(&w.asksOf(2, g));
    try testing.expectEqual(@as(u32, 1), asked.popcount());
    try testing.expect(!asked.has(missing.bits.firstIndex().?));
    // The sample comes: its wait runs out into nothing.
    const index = asked.firstIndex().?;
    try testing.expect(w.recv(1, labChunk(g, index, 0)));
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(w.node.sample_armed.isEmpty() and w.node.popUnreachable() == null);
    try testing.expect(!w.node.parked(1, &g, w.now) and !w.node.parked(2, &g, w.now));
}

test "a probe's verdict takes a whole window from its write: one the group's end cuts short is none" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    const window = w.policy.type_params.defer_window;
    const end = w.now + 2 * window + types.millis(200);
    w.domain.ends_at = end;
    try later(&w, g, 2);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    try testing.expect(record.deferred == true);
    // The probe is written late: its window ends past the time kept for
    // this node's own repair, a window before the group's end.
    _ = w.advance(window / 2, 256);
    try testing.expect(probeWritten(&w, 2));
    try testing.expect(record.probe_sent and record.probe_written_at.? == w.now);
    const cutoff = end - window;
    try testing.expectEqual(@as(?types.Timestamp, cutoff), record.reconsider_at);
    // The duty fires there and no later, the claimant having said
    // nothing: it had not its whole window, and is not to blame, and the
    // wait on it took nothing of the repair's time.
    _ = w.advance(cutoff - w.now - 1, 256);
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    _ = w.advance(1, 256);
    try testing.expectEqual(cutoff, w.now);
    try testing.expectEqual(@as(?ProbeOutcome, .none), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
}

test "no wait on a claim is taken out of the last window of a group whose end is its idle time" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    const window = w.policy.type_params.defer_window;
    const ttl = w.node.config.group_ttl;
    try later(&w, g, 2);
    w.policy.later = ttl;
    const record = w.node.groups.get(&g).?;
    try testing.expect(record.deadline == null);
    const end = w.node.expiryOf(record).?;
    try testing.expectEqual(@as(?types.Timestamp, end - window), w.node.repairCutoff(record, &w.policy.type_params));
    // Less than two windows before the end: a probe's wait would leave
    // none for this node's own repair.
    try w.node.armRecord(g, w.node.groups.getMut(&g).?, end, w.now);
    _ = w.advance(end - 2 * window + 1 - w.now, 256);
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
    w.holding(2, g, allBits(8), true);
    try testing.expect(w.node.inSet(.{ .claims = g }, 2));
    try testing.expect(record.deferred != true);
    try testing.expect(!probeWritten(&w, 2));
}

test "a duty that is due with no room for its decode is taken up as soon as there is room" {
    var config = roomy();
    config.capacities.max_decode_jobs = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const g = group(1);
    const other = group(2);
    try later(&w, g, 2);
    for (0..4) |index| try testing.expect(w.recv(1, labChunk(other, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&other).?);
    const first = w.node.groups.get(&g).?.reconsider_at.?;
    const second = w.node.groups.get(&other).?.reconsider_at.?;
    _ = w.advance(@max(first, second) - w.now, 256);
    const states = [2]types.GroupState{ w.node.groupState(&g).?, w.node.groupState(&other).? };
    const waits: GroupId = if (states[0] == .complete) g else other;
    try testing.expect((states[0] == .decoding) != (states[1] == .decoding));
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&waits).?);
    // The duty is still due, and has the place the first job leaves.
    try testing.expect(w.node.groups.get(&waits).?.reconsider_at.? <= w.now);
    try testing.expect(!w.node.promptDue());
    try testing.expect(w.node.popDecodeJob(&w.inputs) != null);
    try testing.expect(w.node.promptDue());
    _ = w.advance(0, 64);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&waits).?);
    try testing.expect(!w.node.promptDue());
}

test "a claimant's answer that is refused at its own group is no verdict on the claim" {
    var config = roomy();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const column = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 4 };
    // The column's cells fill the row too: both are kept for later.
    try later(&w, column, 2);
    try testing.expectEqual(types.GroupState.complete, w.node.groupState(&row).?);
    w.holding(2, row, allBits(8), true);
    const record = w.node.groups.get(&row).?;
    try testing.expect(record.deferred == true);
    const index = record.probe.?;
    try testing.expect(probeWritten(&w, 2));
    // The claimant answers with the cell of another column, which this
    // node has no open place for.
    try testing.expect(!w.recv(2, labChunk(group(2), index, 0)));
    try testing.expect(w.node.groups.get(&group(2)) == null and record.probe_inconclusive);
    try fireDuty(&w, row);
    try testing.expectEqual(@as(?ProbeOutcome, .none), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a wait on what peers say is not taken out of the time this node's own repair needs" {
    for ([_]bool{ false, true }) |claims| {
        var w = try World.init(gpa, roomy());
        defer w.deinit(gpa);
        const g = group(1);
        const window = w.policy.type_params.defer_window;
        // The group ends a window and a half after the duty's time.
        w.domain.ends_at = w.now + types.seconds(5) + window + window / 2;
        try later(&w, g, 2);
        _ = try w.node.push_in.insert(.{ 2, object_type, 0, 0 });
        const record = w.node.groups.get(&g).?;
        const duty_at = record.reconsider_at.?;
        _ = w.advance(duty_at - w.now - 1, 256);
        // Everything is said to be held around us, or claimed whole: with
        // no time for both a wait and a repair, the repair is not put
        // off.
        w.holding(2, g, allBits(8), claims);
        try testing.expect(record.deferred == null);
        _ = w.advance(1, 256);
        try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        try testing.expect(record.waited == null and record.deferred == null);
        try testing.expectEqual(@as(usize, 0), w.penalties());
    }
}

test "a second-phase sample that ends with its group frees its scope's place, and the next is asked" {
    var config = roomy();
    config.sample_outstanding = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    const scope = group(77);
    w.domain.scope = scope;
    // High custody alone serves: every sample goes to the second phase.
    try w.linkAs(1, .all);
    try w.linkAs(2, .all);
    const a = group(1);
    const b = group(2);
    w.node.sample(a, .singleton(2), w.now, w.catalog());
    w.node.sample(b, .singleton(3), w.now, w.catalog());
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);
    try testing.expectEqual(@as(usize, 1), w.node.held_samples.len);
    const flying = if (w.node.sample_armed.containsKey(.init(a, 2))) a else b;
    const held = if (flying.eql(&a)) b else a;
    const held_index: u32 = if (flying.eql(&a)) 3 else 2;

    // The group of the sample in flight ends: its wait goes with it, and
    // with it its place among the scope's.
    try w.node.endGroup(flying, w.now);
    w.settle();
    try testing.expect(w.node.sample_armed.containsKey(.init(held, held_index)));
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);
    try testing.expect(w.node.held_samples.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.held_vacant);
    try testing.expect(w.asksOf(1, held).bitOr(&w.asksOf(2, held)).has(held_index));
}

test "a peer answers for a sample only once the ask is written to it" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    try w.linkAs(2, .derived);
    const g = group(1);
    // Peer 1's writer never takes the ask.
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    const first: PeerId = if (w.node.sampled_from.containsKey(.{ g, 1 })) 1 else 2;
    try testing.expect(w.node.sample_armed.get(.init(g, 3)).?.written_at == null);
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(!w.node.parked(first, &g, w.now));
    // The other is asked in its turn, takes the ask, and answers for it.
    const second: PeerId = 3 - first;
    try testing.expect(w.asksOf(second, g).has(3));
    try testing.expect(w.node.sample_armed.get(.init(g, 3)).?.written_at != null);
    _ = w.advance(w.policy.type_params.sample_retry2, 64);
    try testing.expect(w.node.parked(second, &g, w.now) and !w.node.parked(first, &g, w.now));

    // A peer whose queue has no room is not asked at all: it is not
    // marked for the scope, and nothing is held against it.
    const other = group(2);
    try w.linkAs(3, .derived);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
    w.settle();
    for (0..4096) |tag| {
        const holding: @import("message.zig").Have = .initHolding(group(@intCast(100 + tag % 100)), .singleton(1), false, false);
        if (!w.node.enqueue(3, .fromHave(holding), false)) break;
    }
    w.node.sample(other, .singleton(4), w.now, w.catalog());
    try testing.expect(!w.node.sampled_from.containsKey(.{ other, 3 }));
    try testing.expect(w.node.sample_armed.get(.init(other, 4)).?.peer == null);
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(!w.node.parked(3, &other, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a place the reclaim pass left vacant among the samples held back is used again" {
    var config = roomy();
    config.sample_outstanding = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    const scope = group(77);
    w.domain.scope = scope;
    try w.linkAs(1, .all);
    // The line is full: a sample that waits at its head, and behind it
    // places the pass struck out.
    const room = w.node.held_samples.capacity();
    try w.node.held_samples.pushBack(.{ .scope = group(78), .group = group(50), .index = 0 });
    for (1..room) |_| try w.node.held_samples.pushBack(null);
    w.node.held_vacant = room - 1;
    _ = try w.node.samples_in_flight.put(scope, 1);
    const g = group(1);
    w.node.sample(g, .singleton(2), w.now, w.catalog());
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(w.node.popUnreachable() == null);
    try testing.expectEqual(room - 2, w.node.held_vacant);
    var found = false;
    for (0..room) |at| {
        const item = w.node.held_samples.get(at).?.* orelse continue;
        found = found or (item.group.eql(&g) and item.index == 2);
    }
    try testing.expect(found);
}

test "a claimant noted with a job is the job's: one that is disposed of leaves it to no later job of the chunk" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 3);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    const ask: Ask = .init(g, record.probe.?);
    try testing.expect(probeWritten(&w, 2));
    w.codec.proof = .pending;
    const chunk = labChunk(g, ask.index, 0);
    // Another peer's copy is being verified when the claimant's comes.
    try testing.expect(w.recv(3, chunk));
    try testing.expect(!w.recv(2, chunk));
    const slot = w.node.verifying.get(chunk.cached_id).?.*;
    try testing.expectEqual(@as(u64, 2), w.node.verify_jobs.buf[slot].claimant.?.peerId());
    // The job goes unanswered with its sender.
    w.node.disconnectPeer(w.node.slots.stamp(3), w.now);
    try testing.expect(w.node.popUnverified() == .empty);
    try testing.expect(w.node.verifying.isEmpty() and w.node.verify_jobs.buf[slot].claimant == null);
    // A later job of the same chunk, from a third peer, passes nothing
    // for the claimant.
    try testing.expect(w.recv(1, chunk));
    const job = w.node.popUnverified().job;
    try testing.expectEqual(slot, job.job.slot);
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expect(w.node.accepted(&g, ask.index));
    try testing.expect(record.probe_ok != .passed);
    w.node.auditBuffers();
}

test "a claimant whose copy comes while another's is verified passes its probe at that job's verdict" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 3);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    const ask: Ask = .init(g, record.probe.?);
    try testing.expect(probeWritten(&w, 2));
    w.codec.proof = .pending;
    const chunk = labChunk(g, ask.index, 0);
    try testing.expect(w.recv(3, chunk));
    try testing.expect(!w.recv(2, chunk));
    try testing.expect(record.probe_ok == null);
    const job = w.node.popUnverified().job;
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expectEqual(@as(?ProbeOutcome, .passed), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

fn sampler(w: *World) !void {
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    try w.linkAs(2, .derived);
}

test "a sample's wait on a peer starts at the ask's write: one written late has its whole wait" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try sampler(&w);
    const g = group(1);
    const ask: Ask = .init(g, 3);
    const wait = w.policy.type_params.sample_retry;
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    const first: PeerId = if (w.node.sampled_from.containsKey(.{ g, 1 })) 1 else 2;
    // The writer takes the ask a moment before the wait armed with it
    // would run out.
    _ = w.advance(wait - types.millis(1), 64);
    try testing.expect(w.asksOf(first, g).has(3));
    const armed = w.node.sample_armed.get(ask).?;
    try testing.expectEqual(@as(?types.Timestamp, w.now), armed.written_at);
    try testing.expectEqual(w.now + wait, w.node.timers.deadlineOf(armed.token).?);
    _ = w.advance(types.millis(1), 64);
    try testing.expect(w.node.sample_armed.containsKey(ask) and !w.node.parked(first, &g, w.now));
    try testing.expectEqual(@as(u32, 0), w.asksOf(3 - first, g).popcount());
    // A whole wait after the write the peer answers for it.
    _ = w.advance(wait - types.millis(1), 64);
    try testing.expect(w.node.parked(first, &g, w.now));
    try testing.expect(w.asksOf(3 - first, g).has(3));
}

test "a sample's answer that this node cannot decide on parks nobody" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try sampler(&w);
    const g = group(1);
    const ask: Ask = .init(g, 3);
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    const first: PeerId = if (w.node.sampled_from.containsKey(.{ g, 1 })) 1 else 2;
    try testing.expect(w.asksOf(first, g).has(3));
    // The answer comes, and waits for the host's verdict when the wait
    // runs out.
    w.codec.proof = .pending;
    try testing.expect(w.recv(first, labChunk(g, 3, 0)));
    try testing.expect(w.node.sample_armed.get(ask).?.inconclusive);
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(!w.node.parked(first, &g, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "the body of a chunk of an ended group is read where it answers a probe on its other axis" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const column = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 4 };
    try later(&w, column, 2);
    w.holding(2, row, allBits(8), true);
    const record = w.node.groups.get(&row).?;
    const index = record.probe.?;
    try testing.expect(probeWritten(&w, 2));
    // The claimant answers with the cell of a column that has ended.
    const gone = group(2);
    try w.node.endGroup(gone, w.now);
    try testing.expect(w.node.ended(&gone));
    const catalog = w.catalog();
    try testing.expect(w.node.onChunkHead(w.node.slots.stamp(2), &gone, index, null, w.now, catalog));
    try testing.expect(!w.node.onChunkHead(w.node.slots.stamp(1), &gone, index, null, w.now, catalog));
    try testing.expect(!w.node.onChunkHead(w.node.slots.stamp(2), &gone, (index + 1) % 8, null, w.now, catalog));
    try testing.expect(!w.recv(2, labChunk(gone, index, 0)));
    try testing.expect(record.probe_inconclusive);
    try fireDuty(&w, row);
    try testing.expectEqual(@as(?ProbeOutcome, .none), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a duty with no time left in its group's life keeps its time and is not armed again at this instant" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 1);
    const record = w.node.groups.getMut(&g).?;
    record.deadline = w.now;
    w.node.tick(w.now);
    try testing.expect(!w.node.ended(&g));
    try testing.expectError(error.Full, w.node.armRecord(g, record, w.now + 10, w.now));
    try testing.expect(record.reconsider_timer == null);
    try testing.expectEqual(@as(?types.Timestamp, w.now + 10), record.reconsider_at);
    // A duty that is due is armed, once.
    try w.node.armRecord(g, record, w.now, w.now);
    try testing.expectEqual(w.now, w.node.timers.deadlineOf(record.reconsider_timer.?).?);
}

test "a holding is taken at the time of its call" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.node.groups.getMut(&g).?.deadline = w.now + 2;
    const at = w.now + 5;
    w.node.onHolding(2, .initHolding(g, allBits(8), true, false), at, w.catalog());
    w.now = at;
    try testing.expectEqual(at, w.node.clock);
    try testing.expect(w.node.pairs.peerHas(.{ 2, g }) == null and w.node.claims.isEmpty());
}

test "a scope's count of samples in flight lasts as long as their waits, whatever becomes of a group of its id" {
    var config = roomy();
    config.sample_outstanding = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    w.policy.type_params.sample_retry2 = types.seconds(10);
    const scope = group(77);
    w.domain.scope = scope;
    try w.linkAs(1, .all);
    try w.linkAs(2, .all);
    const a = group(1);
    const c = group(3);
    const first = w.policy.type_params.sample_retry;
    w.node.sample(a, .singleton(2), w.now, w.catalog());
    _ = w.advance(first, 64);
    try testing.expect(w.node.sample_armed.get(.init(a, 2)).?.flight != null);
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);
    w.node.sample(c, .singleton(4), w.now, w.catalog());

    // A group with the scope's id ends, and the tables are cleared of it:
    // the sample in flight still holds its place.
    try w.node.endGroup(scope, w.now);
    w.settle();
    try testing.expect(w.node.sample_armed.containsKey(.init(a, 2)));
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);

    // The scope's next sample waits for that place, and is not asked
    // beside it.
    _ = w.advance(first, 64);
    try testing.expect(!w.node.sample_armed.containsKey(.init(c, 4)));
    try testing.expectEqual(@as(usize, 1), w.node.held_samples.len);
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);

    // The first wait ends: one place is given back, and one is taken.
    _ = w.advance(types.seconds(10) - first, 64);
    try testing.expectEqual(@as(usize, 1), w.node.samples_in_flight.get(scope).?.*);
    try testing.expectEqual(@as(usize, 1), w.node.sample_armed.len());
}

test "a sample's wait that its group's end cuts short parks nobody" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try sampler(&w);
    const g = group(1);
    const ask: Ask = .init(g, 3);
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    const first: PeerId = if (w.node.sampled_from.containsKey(.{ g, 1 })) 1 else 2;
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    try testing.expect(w.asksOf(first, g).has(3));
    try testing.expectEqual(end, w.node.timers.deadlineOf(w.node.sample_armed.get(ask).?.token).?);
    _ = w.advance(end - w.now, 64);
    try testing.expect(!w.node.ended(&g));
    try testing.expect(!w.node.parked(first, &g, w.now) and w.node.kept_parks.isEmpty());
    // Nor is the sample asked again with no time left to answer in.
    try testing.expect(w.node.sample_armed.isEmpty() and w.node.popUnreachable() != null);
    try testing.expectEqual(@as(u32, 0), w.asksOf(3 - first, g).popcount());
}

test "a sample's timer asks a bounded number of the samples held back, and advance the rest" {
    var config = roomy();
    config.sample_outstanding = 64;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    const g = group(1);
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    const waits = 12;
    for (0..waits) |tag| {
        const of = group(@intCast(100 + tag));
        try w.node.held_samples.pushBack(.{ .scope = of, .group = of, .index = 1 });
    }
    w.node.samples_wake = true;
    const wait = w.node.sample_armed.get(.init(g, 3)).?;
    w.node.resample(g, 3, wait.peer, true, wait.token, w.now + 1, w.catalog());
    try testing.expectEqual(@as(usize, waits - @import("repair.zig").sample_burst), w.node.held_samples.len - w.node.held_vacant);
    try testing.expect(w.node.promptDue());
    w.settle();
    try testing.expect(w.node.held_samples.isEmpty() and !w.node.promptDue());
}

test "a sample held back with no room in its scope keeps none behind it waiting, whatever the budget" {
    var config = roomy();
    config.sample_outstanding = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .all);
    const stuck = group(50);
    const free = group(51);
    _ = try w.node.samples_in_flight.put(stuck, 1);
    for (0..3) |index| try w.node.held_samples.pushBack(.{ .scope = stuck, .group = stuck, .index = @intCast(index) });
    try w.node.held_samples.pushBack(.{ .scope = free, .group = free, .index = 0 });
    w.node.samples_wake = true;
    var calls: usize = 0;
    while (calls < 16 and w.node.promptDue()) : (calls += 1) _ = w.advance(0, 1);
    try testing.expect(calls < 16);
    try testing.expect(w.node.sample_armed.containsKey(.init(free, 0)));
    try testing.expectEqual(@as(usize, 3), w.node.held_samples.len - w.node.held_vacant);
}

test "a failed probe parks its claimant and is a strike on its record, though the offer the probe was listed under lapsed" {
    var config = roomy();
    config.offer_ttl = types.millis(500);
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 2);
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    const ask: Ask = .init(g, record.probe.?);
    try testing.expect(probeWritten(&w, 2));
    try testing.expect(w.node.promises.get(ask, 2) != null and record.probe_sent);
    // The offer the probe was listed under lapses before the promise is
    // due: the promise is the claim's, and stays.
    w.beat();
    try testing.expect(w.node.promises.get(ask, 2) != null);
    try testing.expect(!w.node.parked(2, &g, w.now));
    try testing.expectEqual(@as(?ProbeOutcome, null), record.probe_ok);
    try fireDuty(&w, g);
    try testing.expectEqual(@as(?ProbeOutcome, .failed), record.probe_ok);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expect(w.node.parked(2, &g, w.now));
    try testing.expect(!w.node.inSet(.{ .claims = g }, 2));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    const account = w.node.accounts.at(w.node.accounts.bound(2).?);
    try testing.expectEqual(@as(u8, 1), account.strikesAt(w.now, w.node.config.strike_decay));
}

test "no repair is put off for the claim of an unreliable node" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try later(&w, g, 3);
    for (0..w.node.config.unreliable_strikes) |_| w.node.strike(2, w.now);
    try testing.expect(w.node.unreliable(2, w.now));
    // Its claim is on record, and puts nothing off: no probe is made.
    w.holding(2, g, allBits(8), true);
    const record = w.node.groups.get(&g).?;
    try testing.expect(w.node.inSet(.{ .claims = g }, 2));
    try testing.expect(record.deferred == null and record.probe == null);
    try testing.expect(!probeWritten(&w, 2));
    // The claim of a node that keeps its promises does.
    w.holding(3, g, allBits(8), true);
    try testing.expect(record.deferred == true and record.probed.?.peerId() == 3);
}

test "a chunk of an ended group that names a root not installed answers no probe on its other axis" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const column = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 4 };
    try later(&w, column, 2);
    w.holding(2, row, allBits(8), true);
    const record = w.node.groups.get(&row).?;
    const index = record.probe.?;
    try testing.expect(probeWritten(&w, 2));
    // The claimant answers with the cell of a column that has ended, in a
    // copy whose root nobody installed: this node could tell of the row,
    // and the copy is one any peer can make.
    w.codec.per_copy = true;
    w.codec.roots[0] = @splat(0);
    const gone = group(2);
    try w.node.endGroup(gone, w.now);
    try testing.expect(!w.recv(2, labChunk(gone, index, 7)));
    try testing.expect(!record.probe_inconclusive);
    try fireDuty(&w, row);
    try testing.expectEqual(@as(?ProbeOutcome, .failed), record.probe_ok);
    try testing.expect(w.node.parked(2, &row, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}
