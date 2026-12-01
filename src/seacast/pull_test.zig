const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const pull = @import("pull.zig");
const support = @import("test_support.zig");
const World = support.LabWorld;
const Chunk = support.Chunk;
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

/// Tables with room for the asks of whole groups, where one node may fill
/// its tables: the tests of a node's share set their own.
fn roomy() NodeConfig {
    var config = support.smallConfig();
    config.capacities.max_peers = 16;
    config.capacities.max_asks = 2048;
    config.capacities.max_ask_peers = 2048;
    config.capacities.max_stored_chunks = 512;
    config.capacities.max_seen_ids = 1024;
    config.capacities.max_pairs = 16 * 32;
    config.capacities.max_wide_pairs = 16 * 8;
    config.capacities.max_sent = 512;
    config.capacities.max_penalties = 64;
    config.capacities.fill_quorum = 1;
    return config;
}

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

fn chunksOf(w: *World, peer: PeerId, solicited: bool) Bitmap {
    var sent: Bitmap = .empty;
    for (0..4096) |_| {
        const entry = switch (w.next(peer)) {
            .send => |entry| entry,
            .again => continue,
            .wait, .empty => return sent,
        };
        if (entry.chunk) |*chunk| {
            if (entry.solicited == solicited) sent.set(chunk.index);
        }
    }
    unreachable;
}

test "every ask of an offer is sent, each with one promise from its write and one retry" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 300;
    w.codec.k = 300;
    var rpc: World.NodeType.Rpc = .{};
    for (0..3) |tag| try rpc.haves.push(.initOffer(group(@intCast(tag)), allBits(300)));
    try testing.expect(w.frame(1, &rpc).offered);
    try testing.expectEqual(@as(usize, 900), w.node.asked_at.len());
    try testing.expect(w.node.promises.isEmpty());
    var sent: usize = 0;
    for (0..3) |tag| sent += w.asksOf(1, group(@intCast(tag))).popcount();
    try testing.expectEqual(@as(usize, 300), sent);
    sent = 0;
    for (0..3) |tag| sent += w.node.promises.peers.count(.init(group(@intCast(tag)), 7));
    try testing.expectEqual(@as(usize, 3), sent);
    try testing.expectEqual(@as(usize, 900), w.node.promises.len());
    try testing.expectEqual(@as(usize, 900), w.node.retry_armed.len());
    try testing.expectEqual(@as(usize, 1800), w.node.timers.len());
    try testing.expectEqual(@as(u32, 900), w.node.accounts.count(1, .asked));
}

test "an ask has one retry, which follows it and does not multiply while the ask is outstanding" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    w.offer(1, g, allBits(4));
    try testing.expectEqual(@as(u32, 4), w.asksOf(1, g).popcount());
    try testing.expectEqual(@as(usize, 8), w.node.timers.len());
    // The same offer again, and one of another peer: nothing more is
    // asked within the window, and no timer is added.
    w.offer(1, g, allBits(4));
    w.offer(2, g, allBits(4));
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount() + w.asksOf(2, g).popcount());
    try testing.expectEqual(@as(usize, 8), w.node.timers.len());

    // The window closes with the first peer's promise still open: the
    // other announcer is asked, once.
    const window = w.node.config.scaledIwantWindow() + w.node.config.retry_slack;
    try testing.expectEqual(@as(u32, 4), w.advance(window, 64).fired);
    try testing.expectEqual(@as(u32, 4), w.asksOf(2, g).popcount());
    try testing.expectEqual(@as(usize, 4), w.node.retry_armed.len());
    try testing.expectEqual(@as(usize, 4 + 8), w.node.timers.len());

    // Both are outstanding: the retry is armed again, alone, as often as
    // it fires.
    for (0..3) |_| {
        _ = w.advance(window, 64);
        try testing.expect(w.node.retry_armed.len() <= 4 and w.node.last_resort_armed.len() <= 4);
        try testing.expect(w.node.timers.len() <= 4 + 4 + 8);
    }
    // No promise was kept: both nodes are parked, and nobody is
    // penalised for it.
    try testing.expect(w.node.promises.isEmpty());
    try testing.expect(w.node.parked(1, &g, w.now) and w.node.parked(2, &g, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // A chunk that comes closes what its ask armed.
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    try testing.expect(!w.node.retry_armed.containsKey(.init(g, 0)));
    try testing.expect(!w.node.last_resort_armed.containsKey(.init(g, 0)));
    try testing.expect(!w.node.asked_at.containsKey(.init(g, 0)) and !w.node.offers.containsKey(.init(g, 0)));
}

test "with every announcer parked an ask is made as a last resort, with a doubling wait" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    const ask: Ask = .init(g, 0);
    w.offer(1, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    const promise = w.policy.type_params.promise;
    _ = w.advance(promise, 64);
    try testing.expect(w.node.parked(1, &g, w.now) and w.node.promises.isEmpty());
    // The retry finds its one announcer parked: the last resort is armed,
    // once.
    _ = w.advance(w.node.config.scaledIwantWindow() + w.node.config.retry_slack, 64);
    const armed = w.node.last_resort_armed.get(ask).?.*;
    try testing.expectEqual(w.now + promise, w.node.timers.deadlineOf(armed).?);
    w.node.lastResort(ask, w.now, w.catalog());
    try testing.expect(w.node.last_resort_armed.get(ask).?.eql(armed));
    _ = w.advance(promise, 64);
    try testing.expect(w.asksOf(1, g).has(0));
    try testing.expect(w.node.asked_parked.contains(.{ g, 0 }, 1));
    // Asked once while parked: it is not asked again.
    _ = w.advance(types.seconds(2), 64);
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount());
    try testing.expect(!w.node.last_resort_armed.containsKey(ask));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an ask whose timer has no room is not made, and its group is the next heartbeat's" {
    var config = roomy();
    config.capacities.max_timers = 3;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    w.offer(1, g, allBits(8));
    try testing.expectEqual(@as(usize, 3), w.node.asked_at.len());
    try testing.expectEqual(@as(usize, 3), w.node.retry_armed.len());
    try testing.expect(w.node.held_groups.contains(g) and w.node.timers.isFull());
    // No promise can be armed either: no ask is written without one.
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount());
    try testing.expect(w.node.promises.isEmpty());
    // A last resort that cannot be armed is not scheduled blind.
    w.node.lastResort(.init(g, 7), w.now, w.catalog());
    try testing.expect(w.node.last_resort_armed.isEmpty());
}

test "an ask's timers do not outlive its group" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    w.offer(1, g, .singleton(3));
    try testing.expect(w.asksOf(1, g).has(3));
    const ask: Ask = .init(g, 3);
    try testing.expectEqual(end, w.node.timers.deadlineOf(w.node.retry_armed.get(ask).?.*).?);
    try testing.expectEqual(end, w.node.timers.deadlineOf(w.node.promises.get(ask, 1).?).?);
    // Past the deadline they fire into nothing, and nothing is asked.
    const fired = w.advance(types.millis(60), 64);
    try testing.expect(fired.fired >= 2);
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount());
    w.offer(1, g, .singleton(4));
    try testing.expect(!w.node.asked_at.containsKey(.init(g, 4)));
}

test "offers over the limits arm no timer, and the limits are a node's, not a connection's" {
    var config = roomy();
    config.max_ihave_length = 8;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.nodes = 8;
    try linkAll(&w, 2);
    w.offer(1, group(1), allBits(8));
    try testing.expect(w.node.overIhaveLimits(1) and !w.node.overIhaveLimits(2));
    const timers = w.node.timers.len();
    const asked = w.node.asked_at.len();
    try testing.expectEqual(@as(usize, 8), asked);
    for (2..6) |tag| w.offer(1, group(@intCast(tag)), allBits(8));
    w.offer(1, group(1), allBits(8));
    try testing.expectEqual(asked, w.node.asked_at.len());
    try testing.expectEqual(timers, w.node.timers.len());
    try testing.expectEqual(@as(usize, 5), w.node.held_groups.len());
    _ = w.take(1);

    // Another connection of the node is over the limits too.
    try w.link(9);
    try testing.expect(w.node.overIhaveLimits(9));
    w.offer(9, group(7), allBits(8));
    try testing.expectEqual(asked, w.node.asked_at.len());

    // The next heartbeat takes up what was held.
    w.beat();
    try testing.expect(!w.node.overIhaveLimits(1) and w.node.held_groups.isEmpty());
    try testing.expect(w.node.asked_at.len() > asked);
    var later: u32 = 0;
    for (2..6) |tag| later += w.asksOf(1, group(@intCast(tag))).popcount();
    try testing.expect(later > 0);
}

test "an ask that cannot be recorded is not made" {
    var config = roomy();
    config.capacities.max_asks = 16;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 300;
    w.codec.k = 300;
    for (0..4) |_| {
        w.offer(1, group(1), allBits(300));
        try testing.expectEqual(@as(usize, 16), w.node.asked_at.len());
        try testing.expect(w.node.retry_armed.len() <= 16);
        _ = w.take(1);
        w.now += types.seconds(1);
    }
}

test "the asks of one node are bounded, and given back as its tables are cleared" {
    var config = roomy();
    config.max_asks_per_peer = 128;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 300;
    w.codec.k = 300;
    const g = group(1);
    w.offer(1, g, allBits(300));
    try testing.expectEqual(@as(u32, 128), w.node.accounts.count(1, .tried));
    try testing.expectEqual(@as(usize, 128), w.node.asked_at.len());
    try testing.expectEqual(@as(u32, 128), w.asksOf(1, g).popcount());
    try testing.expectEqual(@as(u32, 128), w.node.accounts.count(1, .promises));
    w.now += types.seconds(1);
    w.offer(2, g, allBits(300));
    try testing.expectEqual(@as(u32, 128), w.node.accounts.count(2, .tried));
    try testing.expectEqual(@as(usize, 256), w.node.tried.len());
    w.node.disconnectPeer(1, w.now);
    w.settle();
    try testing.expectEqual(@as(usize, 128), w.node.tried.len());
    try testing.expectEqual(@as(usize, 0), w.node.promises.len());
    w.node.accounts.assertSound();
}

test "an offer or a holding past the index count is refused, and its sender is to blame" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.offer(1, g, allBits(300));
    w.holding(1, g, allBits(300), false);
    try testing.expectEqual(@as(usize, 2), w.penalties());
    try testing.expect(w.node.asked_at.isEmpty() and w.node.pairs.isEmpty());
    try testing.expect(w.node.retry_armed.isEmpty());
}

test "what peers said of an index a group does not have goes when its count is known" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    w.holding(1, g, .fromIndices(&.{ 2, 100 }), false);
    w.offer(2, g, .fromIndices(&.{ 3, 90 }));
    try testing.expect(w.asksOf(2, g).has(90));
    try testing.expect(w.node.pairs.hasBits(.{ 1, g }).has(100));
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const kept = w.node.pairs.hasBits(.{ 1, g });
    try testing.expect(kept.has(2) and !kept.has(100));
    try testing.expect(w.node.holders.contains(.{ g, 2 }, 1) and !w.node.holders.containsKey(.{ g, 100 }));
    try testing.expect(!w.node.asked_at.containsKey(.init(g, 90)) and !w.node.promises.contains(.init(g, 90), 2));
    try testing.expect(w.node.asked_at.containsKey(.init(g, 3)));
    try testing.expect(!w.node.pairs.offered(.{ 2, g }).?.has(90));
}

test "an ask outside what this node serves is ignored without penalty and leaves no state" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.derived = true;
    w.policy.interest = .allBits(4);
    try w.linkAs(1, .declared);
    const g = group(1);
    w.want(1, .initPullAsk(.init(g, 2)));
    try testing.expect(w.node.standing.contains(.{ g, 2 }, 1));
    w.want(1, .initPullAsk(.init(g, 6)));
    try testing.expect(!w.node.standing.containsKey(.{ g, 6 }));
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .standing));
}

test "asks are served within the heartbeat's budget, which is the asker's node's" {
    var config = roomy();
    config.max_served_per_heartbeat = 4;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.nodes = 8;
    try linkAll(&w, 2);
    const g = group(1);
    for (0..8) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    _ = w.take(2);
    w.want(2, .initStanding(g, allBits(8)));
    try testing.expectEqual(@as(u32, 4), chunksOf(&w, 2, true).popcount());
    w.want(2, .initStanding(g, allBits(8)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    // Connecting again renews nothing.
    try w.link(10);
    _ = w.take(10);
    w.want(10, .initStanding(g, allBits(8)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 10, true).popcount());
    w.beat();
    _ = w.take(10);
    w.want(10, .initStanding(g, allBits(8)));
    try testing.expectEqual(@as(u32, 4), chunksOf(&w, 10, true).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an answer on our own offer is not counted, and an id asked twice in a frame is answered once" {
    var config = roomy();
    config.max_served_per_heartbeat = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    for (0..3) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    _ = w.take(2);
    w.node.announce(2, g, .singleton(0), w.catalog());
    try testing.expect(w.take(2).offered.has(0));
    var rpc: World.NodeType.Rpc = .{};
    try rpc.wants.push(.initDirect(g, .fromIndices(&.{ 0, 1 })));
    try rpc.wants.push(.initDirect(g, .singleton(1)));
    _ = w.frame(2, &rpc);
    try testing.expect(chunksOf(&w, 2, true).eql(&Bitmap.fromIndices(&.{ 0, 1 })));
    try testing.expectEqual(@as(u32, 1), w.node.servedNow(2));
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(.{ w.policy.nodeId(2), labChunk(g, 1, 0).cached_id }).?.*);
    w.want(2, .initDirect(g, .singleton(2)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    // An answer still takes its room in the window: it leaves in the
    // normal lane, and is tracked.
    try testing.expect(w.node.sends.sent.containsKey(.{ 2, g, 0 }) and w.node.sends.in_flight > 0);
}

test "what a node is served of a group, and of a chunk, is its node's: connecting again renews neither" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.nodes = 8;
    w.policy.type_params.serve_limit = 3;
    try linkAll(&w, 2);
    const g = group(1);
    for (0..6) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    _ = w.take(2);
    w.want(2, .initDirect(g, allBits(2)));
    try testing.expectEqual(@as(u32, 2), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(usize, 2), w.node.servedOf(2, &g));
    w.node.disconnectPeer(2, w.now);
    w.settle();
    try w.link(10);
    _ = w.take(10);
    try testing.expectEqual(@as(usize, 2), w.node.servedOf(10, &g));
    w.want(10, .initDirect(g, allBits(6)));
    // One more of the group, and no chunk more than
    // `gossip_retransmission` times, over both connections.
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 10, true).popcount());
    try testing.expectEqual(@as(usize, 3), w.node.servedOf(10, &g));
    w.policy.type_params.serve_limit = std.math.maxInt(usize);
    const id = labChunk(g, 0, 0).cached_id;
    for (0..6) |_| {
        w.want(10, .initDirect(g, .singleton(0)));
        _ = w.node.sends.windowRelease(10, g, 0, &w.node.timers);
        _ = w.take(10);
    }
    try testing.expectEqual(
        @as(u32, @intCast(w.node.config.gossip_retransmission)),
        w.node.serve_count.get(.{ w.policy.nodeId(10), id }).?.*,
    );
}

/// A node that decodes `g` and has claimed it whole to peer 2, which
/// pushes it.
fn claimant(w: *World, g: GroupId) !void {
    w.codec.n = 8;
    w.codec.k = 4;
    try linkAll(w, 3);
    _ = try w.node.push_in.insert(.{ 2, object_type, 0, 0 });
    for (0..4) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    try testing.expect(w.take(2).claim_all);
    _ = w.take(1);
    _ = w.take(3);
}

test "a probe of a claim is answered once, whatever the asker holds, and only against a claim made to it" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    w.holding(2, g, .singleton(0), false);
    w.want(2, .initProbe(g, .singleton(0)));
    try testing.expect(w.node.probe_answers.containsKey(.{ 2, g, 0 }));
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 2, true).popcount());
    try testing.expect(w.node.probe_answers.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // Once for the group: a second probe is an ask like any other, not
    // written past what the asker holds, and no probe is its asker's
    // fault. An ask of a chunk it holds that no probe marks is.
    w.want(2, .initProbe(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.want(2, .initDirect(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);

    // Peer 3 was sent no claim: its probe is served as an ask like any
    // other, is not written past what it holds, and is never held
    // against it.
    w.holding(3, g, .singleton(1), false);
    w.want(3, .initProbe(g, .singleton(1)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.want(3, .initProbe(g, .singleton(2)));
    try testing.expect(w.node.probe_answers.isEmpty() and !w.node.pairs.probeServed(.{ 3, g }));
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 3, true).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a probe that finds its claimant decoding is kept, once an asker and group, and answered once stored" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    var rpc: World.NodeType.Rpc = .{};
    try rpc.wants.push(.initProbe(g, .singleton(6)));
    try rpc.wants.push(.initStanding(g, .singleton(6)));
    _ = w.frame(2, &rpc);
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(usize, 1), w.node.probe_waiting_of.len());
    try testing.expect(!w.node.standing.containsKey(.{ g, 6 }));
    // A second probe of the group by the same asker is not kept.
    w.want(2, .initProbe(g, .singleton(7)));
    try testing.expectEqual(@as(usize, 1), w.node.probe_waiting_of.len());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .probe_waiting));
    // One of an asker that was sent no claim is not kept at all.
    w.want(3, .initProbe(g, .singleton(6)));
    try testing.expectEqual(@as(usize, 1), w.node.probe_waiting_of.len());

    try testing.expect(w.decodeNext().?.object);
    try testing.expect(chunksOf(&w, 2, true).eql(&Bitmap.singleton(6)));
    try testing.expect(w.node.probe_waiting_of.isEmpty() and w.node.probe_waiting.isEmpty());
    try testing.expect(w.node.pairs.probeServed(.{ 2, g }));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .probe_waiting));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a routed request is passed on within the limit, its hops clamped, an attempt counted as a forward is" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.nodes = 8;
    w.policy.derived = true;
    w.policy.interest = .empty;
    try w.linkAs(1, .declared);
    try w.linkAs(2, .derived);
    const g = group(1);
    const node_id = w.policy.nodeId(1);
    var want: @import("message.zig").Want = .initStanding(g, .singleton(3));
    // More hops than the type lets a request go: clamped, so that the
    // request goes to a peer that serves it and no further.
    want.hops = 200;
    w.want(1, want);
    var passed: usize = 0;
    var hops: usize = 99;
    for (0..64) |_| {
        const entry = switch (w.next(2)) {
            .send => |entry| entry,
            .again => continue,
            .wait, .empty => break,
        };
        for (entry.wants.constSlice()) |*sent| {
            passed += 1;
            hops = sent.hops;
            try testing.expect(sent.standing and sent.bits.has(3));
        }
    }
    try testing.expectEqual(@as(usize, 1), passed);
    try testing.expectEqual(@as(usize, 0), hops);
    try testing.expectEqual(@as(usize, 1), w.node.forwarded.get(.{ node_id, object_type }).?.*);
    try testing.expect(w.node.pairs.wantP(.{ 1, g }) == null);
    try testing.expect(w.node.standing.contains(.{ g, 3 }, 1) and w.node.routed_standing.contains(.{ g, 3 }, 1));

    // Over the limit: not passed on, and no standing request is kept.
    want.bits = .singleton(4);
    w.want(1, want);
    try testing.expectEqual(@as(u32, 0), w.asksOf(2, g).popcount());
    try testing.expect(!w.node.standing.containsKey(.{ g, 4 }));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // An attempt that finds nobody to pass the request to is counted
    // too: each costs a walk over the links.
    w.node.resetPeriod();
    w.node.disconnectPeer(2, w.now);
    w.settle();
    want.bits = .singleton(5);
    w.want(1, want);
    try testing.expectEqual(@as(usize, 1), w.node.forwarded.get(.{ node_id, object_type }).?.*);
    try w.linkAs(2, .derived);
    want.bits = .singleton(6);
    w.want(1, want);
    try testing.expectEqual(@as(u32, 0), w.asksOf(2, g).popcount());

    // The count is the node's: another connection of it does not renew
    // it, and the period's reset does.
    w.node.disconnectPeer(1, w.now);
    w.settle();
    try w.linkAs(9, .declared);
    want.bits = .singleton(7);
    w.want(9, want);
    try testing.expectEqual(@as(u32, 0), w.asksOf(2, g).popcount());
    w.node.resetPeriod();
    w.want(9, want);
    try testing.expect(w.asksOf(2, g).has(7));

    // The chunk comes back the way the request went.
    try testing.expect(w.recv(2, labChunk(g, 7, 0)));
    try testing.expect(chunksOf(&w, 9, true).eql(&Bitmap.singleton(7)));
}

test "a chunk that arrives answers a bounded number of standing requests at once, and an advance due at once the rest" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 13);
    const g = group(1);
    for (2..14) |peer| w.want(peer, .initStanding(g, .singleton(0)));
    try testing.expectEqual(@as(usize, 12), w.node.standing.count(.{ g, 0 }));
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expectEqual(@as(usize, 12 - pull.standing_burst), w.node.standing.count(.{ g, 0 }));
    var answered: usize = 0;
    for (2..14) |peer| answered += chunksOf(&w, peer, true).popcount();
    try testing.expectEqual(pull.standing_burst, answered);
    // The rest are `advance`'s, which is due for them now: no heartbeat
    // has been started.
    try testing.expect(w.node.heartbeat_timer == null);
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    w.settle();
    try testing.expect(!w.node.promptDue());
    try testing.expect(!w.node.standing.containsKey(.{ g, 0 }));
    for (2..14) |peer| answered += chunksOf(&w, peer, true).popcount();
    try testing.expectEqual(@as(usize, 12), answered);
    for (2..14) |peer| try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .standing));
}

test "publish answers the standing requests that came ahead of it" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.codec.n = 2;
    w.codec.k = 2;
    try w.linkAs(1, .declared);
    const g = group(1);
    w.want(1, .initStanding(g, .singleton(1)));
    try testing.expect(w.node.standing.containsKey(.{ g, 1 }));
    const shards = [_]Chunk{ labChunk(g, 0, 0), labChunk(g, 1, 0) };
    try w.node.publish(g, .{ .n = 2, .k = 2 }, &shards, w.now, w.catalog());
    try testing.expect(chunksOf(&w, 1, true).eql(&Bitmap.singleton(1)));
}

test "a place for the WANTs of an unknown group ends at its lifetime, with what it kept" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    const places = w.node.config.max_pending_groups;
    for (1..4) |peer| {
        for (0..places + 5) |tag| w.want(peer, .initStanding(group(@intCast(tag)), .singleton(2)));
    }
    try testing.expectEqual(places, w.node.standing.len());
    try testing.expectEqual(@as(usize, 3), w.node.standing.count(.{ group(0), 2 }));
    w.node.start(w.now);
    _ = w.advance(w.node.config.group_ttl + types.seconds(1), 1 << 20);
    w.settle();
    w.beat();
    try testing.expect(w.node.standing.isEmpty() and w.node.wanted_groups.isEmpty());
    for (1..4) |peer| try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .standing));
    w.want(1, .initStanding(group(200), .singleton(2)));
    try testing.expectEqual(@as(usize, 1), w.node.standing.len());
}

test "asks of a slow link stop at what a decode takes" {
    const Case = struct { k: u32, slow: bool, later: bool = false, asked: u32 };
    for ([_]Case{
        .{ .k = 4, .slow = true, .asked = 3 },
        .{ .k = 4, .slow = false, .asked = 7 },
        .{ .k = 8, .slow = true, .asked = 7 },
        .{ .k = 4, .slow = true, .later = true, .asked = 7 },
    }) |case| {
        var config = roomy();
        config.link_adaptive = true;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        w.codec.k = case.k;
        if (case.later) w.policy.later = types.seconds(1);
        try linkAll(&w, 2);
        w.node.setLinkSlow(1, case.slow);
        const g = group(1);
        try testing.expect(w.recv(1, labChunk(g, 0, 0)));
        _ = w.take(1);
        w.offer(1, g, allBits(8));
        try testing.expectEqual(case.asked, w.asksOf(1, g).popcount());
    }
}

test "what an asker said it does not want is not answered by id" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    for (0..2) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    _ = w.take(2);
    try testing.expect(w.node.noteUnwanted(2, labChunk(g, 0, 0).cached_id));
    w.want(2, .initDirect(g, allBits(2)));
    try testing.expect(chunksOf(&w, 2, true).eql(&Bitmap.singleton(1)));
    try testing.expect(w.node.mayBeAsked(2, &g, 5, w.catalog()));
}

test "an ask of a chunk its asker claimed is judged at its frame's end, by every part of the frame" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    w.holding(2, g, .singleton(0), false);
    w.holding(3, g, .singleton(1), false);
    var plain: World.NodeType.Rpc = .{};
    try plain.wants.push(.initDirect(g, .singleton(0)));
    var probe: World.NodeType.Rpc = .{};
    try probe.wants.push(.initProbe(g, .singleton(0)));
    const none: World.NodeType.Rpc = .{};

    // The ask in one part and its probe in the next: the frame probes the
    // chunk, whatever the order of its parts, and nobody is to blame.
    const first = w.node.onFramePart(2, &plain, &.{}, false, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 1), first.probes.suspect.len);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    const last = w.node.onFramePart(2, &probe, &first, true, w.now, w.catalog());
    try testing.expect(last.probes.suspect.isEmpty() and last.probes.probed.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 2, true).popcount());

    // With no probe in any part the ask is its sender's fault, once the
    // frame has ended and not before.
    var claimed: World.NodeType.Rpc = .{};
    try claimed.wants.push(.initDirect(g, .singleton(1)));
    const open = w.node.onFramePart(3, &claimed, &.{}, false, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    _ = w.node.onFramePart(3, &none, &open, true, w.now, w.catalog());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());

    // More groups than are kept between the parts: nothing of the frame
    // is held against its sender.
    var many: World.NodeType.Rpc = .{};
    for (0..@import("host.zig").max_frame_groups + 1) |tag| {
        const other = group(@intCast(50 + tag));
        w.holding(3, other, .singleton(0), false);
        try many.wants.push(.initDirect(other, .singleton(0)));
        try w.store(other, 0, 10);
    }
    const crowded = w.node.onFramePart(3, &many, &.{}, false, w.now, w.catalog());
    try testing.expect(crowded.probes.ambiguous);
    _ = w.node.onFramePart(3, &none, &crowded, true, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a probe's answer is exempt against the claim it probes, though the chunk is another group's" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 8 };
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    _ = w.take(2);
    // We claimed the row whole to peer 2, which holds the chunk on both
    // axes and probes the claim.
    try w.node.pairs.setClaimSent(.{ 2, row }, w.node.groups.get(&row).?.generation);
    w.holding(2, g, .singleton(0), false);
    w.holding(2, row, .singleton(0), false);
    w.want(2, .initProbe(row, .singleton(0)));
    try testing.expectEqual(@as(usize, 1), w.node.probe_answers.len());
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 2, true).popcount());
    try testing.expect(w.node.probe_answers.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "a parked provider is asked as a last resort though an ask waits unwritten with another" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const ask: Ask = .init(g, 0);
    // Peer 1 offers, is asked, and lets its promise run out.
    w.offer(1, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    _ = w.advance(w.policy.type_params.promise, 64);
    try testing.expect(w.node.parked(1, &g, w.now));
    // Peer 2 offers and is asked, and its writer never takes the ask: it
    // starts no promise, and so never runs out.
    w.offer(2, g, .singleton(0));
    try testing.expect(w.node.sends.askWaiting(2, ask) and !w.node.promises.contains(ask, 2));
    var asked_again = false;
    for (0..30) |_| {
        _ = w.advance(types.millis(100), 64);
        asked_again = asked_again or w.asksOf(1, g).has(0);
    }
    try testing.expect(asked_again);
    try testing.expect(w.node.sends.askWaiting(2, ask));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "no count is left of an answer that was not given" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    w.holding(2, g, .singleton(0), false);
    // The asker's node has its share of the answers to probes.
    const claim: types.GroupToken = .{ .group = group(50), .generation = 1 };
    const share = w.node.accounts.limit(.probe_answers);
    for (0..share) |index| try testing.expect(try w.node.addProbeAnswer(2, group(50), @intCast(index), claim));
    w.want(2, .initProbe(g, .singleton(0)));
    try testing.expect(w.node.serve_count.isEmpty());
    try testing.expect(!w.node.pairs.probeServed(.{ 2, g }));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "asks of a slow link never stop short of what a decode takes" {
    var config = roomy();
    config.link_adaptive = true;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.n = 8;
    w.codec.k = 6;
    try w.link(1);
    w.node.setLinkSlow(1, true);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    // Half of eight is four, and a decode takes six: the one provider is
    // asked for the five the node lacks of them.
    w.offer(1, g, support.allBits(8));
    try testing.expectEqual(@as(u32, 5), w.asksOf(1, g).popcount());
}

test "the probes kept while a claimant decodes are bounded, one an asker and group, and go when served or with the group" {
    for ([_]enum { served, ended, closed }{ .served, .ended, .closed }) |how| {
        var config = roomy();
        config.capacities.max_peers = 64;
        config.capacities.max_pairs = 64 * 32;
        config.capacities.max_groups = 4;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        w.codec.n = 8;
        w.codec.k = 4;
        try linkAll(&w, 63);
        const g = group(1);
        for (2..64) |peer| _ = try w.node.push_in.insert(.{ peer, object_type, 0, 0 });
        for (0..4) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
        try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
        // The claim is written to every peer that may push the group.
        w.settle();
        for (2..64) |peer| try testing.expect(w.take(peer).claim_all);
        _ = w.take(1);

        // Every one of them probes it, twice, at an index not yet stored.
        const room = w.node.probe_waiting_of.capacity();
        try testing.expectEqual(@as(usize, 4), room);
        for (0..2) |round| {
            for (2..64) |peer| w.want(peer, .initProbe(g, .singleton(4 + @as(u32, @intCast((peer + round) % 4)))));
        }
        const kept = w.node.probe_waiting_of.len();
        // The table is full, and holds no more: the full-capacity case.
        try testing.expectEqual(room, kept);
        try testing.expect(w.node.probe_waiting.len() <= w.node.config.capacities.max_groups);
        var charged: usize = 0;
        var waiting: usize = 0;
        for (2..64) |peer| {
            const count = w.node.accounts.count(peer, .probe_waiting);
            try testing.expect(count <= 1);
            charged += count;
            for (4..8) |index| waiting += @intFromBool(w.node.inSet(.{ .probe_waiting = .{ g, @intCast(index) } }, peer));
        }
        // One an asker and group; a probe that was refused left nothing.
        try testing.expectEqual(kept, charged);
        try testing.expectEqual(kept, waiting);
        try testing.expect(w.node.standing.isEmpty() and w.node.probe_answers.isEmpty());
        try testing.expectEqual(@as(usize, 0), w.penalties());
        w.node.accounts.assertSound();

        switch (how) {
            .served => {
                try testing.expect(w.decodeNext().?.object);
                w.settle();
                var answered: usize = 0;
                for (2..64) |peer| answered += chunksOf(&w, peer, true).popcount();
                try testing.expectEqual(kept, answered);
            },
            .ended => {
                try w.node.endGroup(g, w.now);
                w.settle();
            },
            .closed => {
                for (2..64) |peer| w.node.disconnectPeer(peer, w.now);
                w.settle();
            },
        }
        try testing.expect(w.node.probe_waiting_of.isEmpty() and w.node.probe_waiting.isEmpty());
        if (how != .closed) {
            for (2..64) |peer| try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .probe_waiting));
        }
        w.node.accounts.assertSound();
        w.node.auditBuffers();
    }
}

test "an offer ahead of a group's first chunk is asked by half on a slow link, and the rest once a chunk tells what a decode takes" {
    const Case = struct { k: u32, first: u32, rest: u32 };
    for ([_]Case{
        // Coded: half of the eight offered is four, which is what a
        // decode takes (`max(K, N / 2)`); nothing more is asked.
        .{ .k = 4, .first = 4, .rest = 0 },
        // Not coded: every index is needed, and the other four are asked.
        .{ .k = 8, .first = 4, .rest = 4 },
        // Coded with `K` above the half: the cap is `K`, six in all. One
        // is held and three are still asked for: two more.
        .{ .k = 6, .first = 4, .rest = 2 },
    }) |case| {
        var config = roomy();
        config.link_adaptive = true;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        w.codec.k = case.k;
        // The asks that are not answered stay promised past the
        // heartbeat: the peer is not parked for them.
        w.policy.type_params.promise = types.seconds(5);
        try linkAll(&w, 2);
        w.node.setLinkSlow(1, true);
        const g = group(1);
        w.offer(1, g, allBits(8));
        const first = w.asksOf(1, g);
        try testing.expectEqual(case.first, first.popcount());
        try testing.expect(w.recv(1, labChunk(g, first.firstIndex().?, 0)));
        _ = w.take(1);
        w.now += types.seconds(1);
        w.beat();
        const again = w.asksOf(1, g);
        try testing.expect(!w.node.parked(1, &g, w.now));
        try testing.expectEqual(case.rest, again.andNot(&first).popcount());
        try testing.expectEqual(@as(usize, 0), w.penalties());
    }
}

test "a standing request whose place has run out is not answered when its group's shape is learned" {
    var config = roomy();
    config.group_ttl = types.seconds(2);
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    const g = group(1);
    // Two askers of a group nobody has a header for: one long ago, one
    // just now, and one of them past the group's count.
    w.want(2, .initStanding(g, .fromIndices(&.{ 0, 300 })));
    w.now += config.group_ttl + 1;
    w.node.tick(w.now);
    w.want(3, .initStanding(g, .singleton(0)));
    try testing.expect(w.node.wantLapsed(2, &g, w.now) and !w.node.wantLapsed(3, &g, w.now));
    // The upkeep has not run since: the chunk comes, and tells the shape.
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 3, true).popcount());
    // The place that ran out is the upkeep's still; the other is free.
    try testing.expect(w.node.wanted_groups.containsKey(.{ 2, g }) and !w.node.wanted_groups.containsKey(.{ 3, g }));
    // What was asked past the count goes by `advance`, which is due at
    // once for it.
    try testing.expect(w.node.standing.contains(.{ g, 300 }, 2));
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    w.settle();
    try testing.expect(w.node.standing.isEmpty() and !w.node.promptDue());
    w.beat();
    try testing.expect(w.node.wanted_groups.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .wanted) + w.node.accounts.count(2, .standing));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}
