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
    var config = roomy();
    config.max_ask_bytes_per_group = 300 * config.chunk_bytes;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.codec.n = 300;
    w.codec.k = 300;
    var rpc: World.NodeType.Rpc = .{};
    for (0..3) |tag| try rpc.haves.push(.initOffer(group(@intCast(tag)), allBits(300)));
    try testing.expect(w.frame(1, &rpc).offered);
    try testing.expectEqual(@as(usize, 900), w.node.reserved.len());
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

    // The window closes with the first peer's promise still open: no
    // other announcer is asked for an index while its one ask is out, and
    // the retry follows the promise.
    const slack = w.node.config.retry_slack;
    const window = w.node.config.scaledIwantWindow() + slack;
    const promise = w.policy.type_params.promise;
    try testing.expectEqual(@as(u32, 4), w.advance(window, 64).fired);
    try testing.expectEqual(@as(u32, 0), w.asksOf(2, g).popcount());
    try testing.expectEqual(@as(usize, 4), w.node.retry_armed.len());
    try testing.expectEqual(@as(usize, 8), w.node.timers.len());
    for (0..4) |index| {
        const held = w.node.reserved.get(.init(g, @intCast(index))).?;
        try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(.init(g, @intCast(index))));
        try testing.expect(held.held.state == .promised);
    }
    try testing.expectEqual(@as(u32, 4), w.node.accounts.count(1, .asked));

    // The promise runs out: its peer is parked, and the other announcer
    // is asked, once. The reservation and its charge are the other's.
    _ = w.advance(promise - window + slack, 64);
    try testing.expect(w.node.parked(1, &g, w.now) and !w.node.parked(2, &g, w.now));
    try testing.expectEqual(@as(u32, 4), w.asksOf(2, g).popcount());
    try testing.expectEqual(@as(usize, 4), w.node.retry_armed.len());
    try testing.expectEqual(@as(usize, 4 + 4), w.node.timers.len());
    try testing.expectEqual(@as(?PeerId, 2), w.node.reservedFor(.init(g, 0)));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .asked));
    try testing.expectEqual(@as(u32, 4), w.node.accounts.count(2, .asked));
    try testing.expectEqual(4 * w.node.config.chunk_bytes, w.node.reserved_bytes);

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
    try testing.expect(!w.node.reserved.containsKey(.init(g, 0)) and !w.node.offers.containsKey(.init(g, 0)));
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
    try testing.expectEqual(@as(usize, 3), w.node.reserved.len());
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
    try testing.expect(!w.node.reserved.containsKey(.init(g, 4)));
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
    const asked = w.node.reserved.len();
    try testing.expectEqual(@as(usize, 8), asked);
    for (2..6) |tag| w.offer(1, group(@intCast(tag)), allBits(8));
    w.offer(1, group(1), allBits(8));
    try testing.expectEqual(asked, w.node.reserved.len());
    try testing.expectEqual(timers, w.node.timers.len());
    try testing.expectEqual(@as(usize, 5), w.node.held_groups.len());
    _ = w.take(1);

    // Another connection of the node is over the limits too.
    try w.link(9);
    try testing.expect(w.node.overIhaveLimits(9));
    w.offer(9, group(7), allBits(8));
    try testing.expectEqual(asked, w.node.reserved.len());

    // The next heartbeat takes up what was held.
    w.beat();
    try testing.expect(!w.node.overIhaveLimits(1) and w.node.held_groups.isEmpty());
    try testing.expect(w.node.reserved.len() > asked);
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
        try testing.expectEqual(@as(usize, 16), w.node.reserved.len());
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
    try testing.expectEqual(@as(usize, 128), w.node.reserved.len());
    try testing.expectEqual(@as(u32, 128), w.asksOf(1, g).popcount());
    try testing.expectEqual(@as(u32, 128), w.node.accounts.count(1, .promises));
    w.now += types.seconds(1);
    w.offer(2, g, allBits(300));
    try testing.expectEqual(@as(u32, 128), w.node.accounts.count(2, .tried));
    try testing.expectEqual(@as(usize, 256), w.node.tried.len());
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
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
    try testing.expect(w.node.reserved.isEmpty() and w.node.pairs.isEmpty());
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
    try testing.expect(!w.node.reserved.containsKey(.init(g, 90)) and !w.node.promises.contains(.init(g, 90), 2));
    try testing.expect(w.node.reserved.containsKey(.init(g, 3)));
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
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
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
    // Once for the group: a second probe is an ask like any other
    // (seacast.md 4.6 `probe_of_claim`), not written past what the asker
    // holds, and of a chunk it claimed its fault, as one no probe marks.
    w.want(2, .initProbe(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
    w.want(2, .initDirect(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // Peer 3 was sent no claim: its probe is an ask like any other. A
    // probe's mark excuses nothing where no exemption is open to it: of
    // a chunk the peer claimed it is the peer's fault, and of one it did
    // not it is served within what the peer holds.
    w.holding(3, g, .singleton(1), false);
    w.want(3, .initProbe(g, .singleton(1)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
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
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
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
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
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
        w.node.setLinkSlow(w.node.slots.stamp(1), case.slow);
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
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(2), labChunk(g, 0, 0).cached_id));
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
    const first = w.node.onFramePart(w.node.slots.stamp(2), &plain, &.{}, false, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 1), first.probes.suspect.len);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    const last = w.node.onFramePart(w.node.slots.stamp(2), &probe, &first, true, w.now, w.catalog());
    try testing.expect(last.probes.suspect.isEmpty() and last.probes.probed.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 2, true).popcount());

    // With no probe in any part the ask is its sender's fault, once the
    // frame has ended and not before.
    var claimed: World.NodeType.Rpc = .{};
    try claimed.wants.push(.initDirect(g, .singleton(1)));
    const open = w.node.onFramePart(w.node.slots.stamp(3), &claimed, &.{}, false, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    _ = w.node.onFramePart(w.node.slots.stamp(3), &none, &open, true, w.now, w.catalog());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());

    // More groups than are kept between the parts: the asks of those
    // that are kept are their sender's fault as any, and only the group
    // past them is let go.
    var many: World.NodeType.Rpc = .{};
    const kept_groups = @import("host.zig").max_frame_groups;
    for (0..kept_groups + 1) |tag| {
        const other = group(@intCast(50 + tag));
        w.holding(3, other, .singleton(0), false);
        try many.wants.push(.initDirect(other, .singleton(0)));
        try w.store(other, 0, 10);
    }
    const crowded = w.node.onFramePart(w.node.slots.stamp(3), &many, &.{}, false, w.now, w.catalog());
    try testing.expectEqual(kept_groups, crowded.probes.suspect.len);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    _ = w.node.onFramePart(w.node.slots.stamp(3), &none, &crowded, true, w.now, w.catalog());
    try testing.expectEqual(kept_groups, w.penalties());
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());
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
    w.node.setLinkSlow(w.node.slots.stamp(1), true);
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
                for (2..64) |peer| w.node.disconnectPeer(w.node.slots.stamp(peer), w.now);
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
        w.node.setLinkSlow(w.node.slots.stamp(1), true);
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

test "a promise the group's end cuts short parks nobody" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    w.offer(1, g, .singleton(3));
    try testing.expect(w.asksOf(1, g).has(3));
    const ask: Ask = .init(g, 3);
    try testing.expectEqual(end, w.node.timers.deadlineOf(w.node.promises.get(ask, 1).?).?);
    // The promise's timer fires at the group's last instant, less than a
    // whole wait after the write.
    _ = w.advance(end - w.now, 64);
    try testing.expect(!w.node.ended(&g));
    try testing.expect(!w.node.promises.contains(ask, 1));
    try testing.expect(!w.node.parked(1, &g, w.now));
}

test "a promise the group's end cuts short parks nobody, however late its timer is served" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    w.offer(1, g, .singleton(3));
    try testing.expect(w.asksOf(1, g).has(3));
    const ask: Ask = .init(g, 3);
    const due = w.now + w.policy.params(object_type).promise;
    try testing.expect(due > end);
    try testing.expectEqual(end, w.node.timers.deadlineOf(w.node.promises.get(ask, 1).?).?);
    // Served only after the promise's own time, the group not yet cleared.
    _ = w.advance(due + 1 - w.now, 64);
    try testing.expect(!w.node.expired(&g) and w.node.ended(&g));
    try testing.expect(!w.node.promises.contains(ask, 1));
    try testing.expect(!w.node.parked(1, &g, w.now));
}

test "a frame's asks, grafts and prunes are judged at the time they are handed in, not at the call before" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    const wants = [_]@import("message.zig").Want{.initDirect(g, .singleton(0))};
    var probes: @import("host.zig").FrameProbes = .{};
    try testing.expectEqual(@as(usize, 1), w.node.onWant(1, &wants, &probes, w.now, w.catalog()).len);
    probes = .{};
    // Past the group's end, with no other call since.
    try testing.expectEqual(@as(usize, 0), w.node.onWant(1, &wants, &probes, end + 1, w.catalog()).len);
    try testing.expectEqual(end + 1, w.node.clock);
    w.node.onGraft(1, .{ .object_type = object_type, .family = 0, .colour = 0 }, end + 2, w.catalog());
    try testing.expectEqual(end + 2, w.node.clock);
    w.node.onPrune(1, .{ .object_type = object_type, .family = 0, .colour = 0 }, end + 3, w.catalog());
    try testing.expectEqual(end + 3, w.node.clock);
    w.now = end + 3;
}

test "a retry with no time left in its group's life is declined, and the timers do not stay due" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    const end = w.now + types.millis(50);
    w.node.groups.getMut(&g).?.deadline = end;
    w.offer(1, g, .singleton(3));
    try testing.expect(w.asksOf(1, g).has(3));
    const ask: Ask = .init(g, 3);
    // At the group's last instant the retry would follow its ask to a
    // time past the end: there is none left to wait in.
    const fired = w.advance(end - w.now, 64);
    try testing.expect(!w.node.ended(&g));
    try testing.expect(fired.fired <= 2 and !fired.due);
    try testing.expect(!w.node.retry_armed.containsKey(ask));
    try testing.expect(w.node.held_groups.contains(g));
    try testing.expectError(error.Full, w.node.armRetry(ask, w.now + 1, w.now));
    try testing.expectError(error.Full, w.node.armLastResort(ask, w.now + 1, w.now));
}

test "a group's end is one time for its timers and its lifetime: the idle time counts from its last chunk" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    const ttl = w.node.config.group_ttl;
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const active = w.now;
    _ = w.advance(ttl / 3, 4);
    const far = std.math.maxInt(u64);
    try testing.expectEqual(active + ttl, w.node.capAtExpiry(&g, far, w.now));
    try testing.expectEqual(@as(?types.Timestamp, active + ttl), w.node.expiryOf(w.node.groups.get(&g).?));
    _ = w.advance(ttl - ttl / 3, 4);
    try testing.expect(!w.node.ended(&g) and w.node.noTimeLeft(&g, w.now + 1, w.now));
    _ = w.advance(1, 4);
    try testing.expect(w.node.ended(&g));
    // The domain's deadline, if sooner.
    const other = group(2);
    try testing.expect(w.recv(1, labChunk(other, 0, 0)));
    w.node.groups.getMut(&other).?.deadline = w.now + 7;
    try testing.expectEqual(w.now + 7, w.node.capAtExpiry(&other, far, w.now));
}

test "an answer to an ask that this node has no room for closes its promise, and parks nobody" {
    var config = roomy();
    config.capacities.max_stored_chunks = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    w.offer(1, g, .singleton(1));
    try testing.expect(w.asksOf(1, g).has(1));
    const ask: Ask = .init(g, 1);
    try testing.expect(w.node.promises.contains(ask, 1));
    try testing.expect(!w.recv(1, labChunk(g, 1, 0)));
    try testing.expect(!w.node.accepted(&g, 1) and !w.node.promises.contains(ask, 1));
    _ = w.advance(w.policy.type_params.promise, 64);
    try testing.expect(!w.node.parked(1, &g, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an offer is taken at the time of its call" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    w.node.groups.getMut(&g).?.deadline = w.now + 2;
    const at = w.now + 5;
    const have: @import("message.zig").Have = .initOffer(g, .singleton(3));
    const asks = w.node.onOffer(1, &have, at, w.catalog());
    w.now = at;
    try testing.expectEqual(at, w.node.clock);
    try testing.expectEqual(@as(usize, 0), asks.len);
    try testing.expect(w.node.offers.isEmpty());
}

test "a budget of one, given again and again, gets through whatever the node has to do" {
    var config = roomy();
    config.sample_outstanding = 1;
    config.capacities.max_decode_jobs = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.node.start(w.now);
    try linkAll(&w, 15);
    w.codec.n = 4;
    w.codec.k = 2;

    // Standing requests and kept probes past what an arrival answers.
    const g = group(1);
    for (2..14) |peer| w.want(peer, .initStanding(g, .singleton(0)));
    for (2..14) |peer| try testing.expect(try w.node.addProbeWaiting(peer, g, 1));
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try testing.expect(w.node.standing.containsKey(.{ g, 0 }));
    // Two groups at K, with room for the decode of one.
    const ready = [_]GroupId{ group(2), group(3) };
    for (ready) |of| {
        for (0..2) |index| try testing.expect(w.recv(1, labChunk(of, @intCast(index), 0)));
    }
    try testing.expect(w.node.groups.get(&ready[1]).?.ready);
    try testing.expect(w.recv(1, labChunk(g, 1, 0)));
    try testing.expect(w.node.probe_waiting.containsKey(.{ g, 1 }));
    // A group that opens with more on record of what peers hold of it
    // than its first chunk counts at once.
    const said = group(5);
    for (2..15) |peer| w.holding(peer, said, allBits(4), false);
    try testing.expect(w.recv(1, labChunk(said, 0, 0)));
    try testing.expect(w.node.groups.get(&said).?.import_next != null);
    // Chunks that wait for the domain's word, which it now gives.
    w.domain.installed = @splat(9);
    const late = group(4);
    for (0..2) |index| try testing.expect(w.recv(2, labChunk(late, @intCast(index), 5)));
    w.domain.installed = @splat(5);
    _ = try w.node.authing.put(.{ .group = late }, .{ .lap = w.node.auth_pass.doom() });
    // Samples held back: the first has no room in its scope, the second has.
    const stuck = group(50);
    const free = group(51);
    _ = try w.node.samples_in_flight.put(stuck, 1);
    try w.node.held_samples.pushBack(.{ .scope = stuck, .group = stuck, .index = 0 });
    try w.node.held_samples.pushBack(.{ .scope = free, .group = free, .index = 0 });
    w.node.samples_wake = true;
    // A group whose offers the heartbeat takes up, an index at a time.
    const held = group(70);
    _ = try w.node.groups.rec(held);
    for (0..4) |index| try testing.expect(w.node.addOffer(.init(held, @intCast(index)), 3, w.now));
    w.node.holdGroup(held);
    // Timers that fire into nothing, a heartbeat, a peer and a group to
    // clear.
    for (0..24) |index| try w.node.armLastResort(.init(group(60), @intCast(index)), w.now, w.now);
    w.node.disconnectPeer(w.node.slots.stamp(15), w.now);
    try w.node.endGroup(group(3), w.now);
    w.now += w.node.config.heartbeat;

    const lap = w.node.reclaimLapCost();
    const bound = 4 * (w.node.timers.len() + 16 * lap);
    var calls: u64 = 0;
    while (calls < bound) : (calls += 1) {
        // The host takes the decodes as they come.
        _ = w.node.popDecodeJob(&w.inputs);
        const more = w.advance(0, 1);
        if (!more.due and !more.reclaiming and !more.upkeep and !more.prompt) break;
    }
    try testing.expect(calls < bound);
    try testing.expect(!w.node.standing.containsKey(.{ g, 0 }));
    try testing.expect(w.node.probe_waiting.isEmpty() and w.node.probe_waiting_of.isEmpty());
    try testing.expect(w.node.pending.isEmpty() and w.node.authing.isEmpty());
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len() - 2 - 2 - 1);
    try testing.expect(w.node.busy.isEmpty() and w.node.held_groups.isEmpty());
    try testing.expect(w.node.groups.get(&said).?.import_next == null);
    try testing.expectEqual(@as(usize, 13 * 4), holdersOf(&w, said, 4));
    try testing.expect(w.node.groups.get(&held).?.asks_next == null);
    try testing.expectEqual(@as(u32, 4), w.node.accounts.count(3, .asked));
    try testing.expectEqual(@as(usize, 1), w.node.held_samples.len - w.node.held_vacant);
    try testing.expect(w.node.held_samples.front().?.*.?.group.eql(&stuck));
    try testing.expect(w.node.sample_armed.containsKey(.init(free, 0)));
    try testing.expect(w.node.ready_groups.isEmpty());
    try testing.expect(w.node.peerFree(15) and w.node.expiring.isEmpty());
    try testing.expect(w.node.last_resort_armed.isEmpty());
    for (2..14) |peer| {
        try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .standing));
        try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .probe_waiting));
    }
    w.node.auditBuffers();
}

/// Standing requests of `peers`, from peer 2 on, for a chunk the node
/// holds, left for `advance` as an arrival leaves them.
fn leaveStanding(w: *World, g: GroupId, index: u32, peers: PeerId) !void {
    for (2..2 + peers) |peer| try w.node.addStanding(g, index, peer);
    w.node.standing_due +%= 1;
}

test "timers that are always due keep neither the arrivals' work nor a pass from a budget of one" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.node.start(w.now);
    try linkAll(&w, 14);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try leaveStanding(&w, g, 0, 4);
    for (0..300) |index| try w.node.armLastResort(.init(group(60), @intCast(index)), w.now, w.now);
    w.node.disconnectPeer(w.node.slots.stamp(14), w.now);
    w.node.onHeartbeat();
    try testing.expect(w.node.reclaim_pass.active);
    try testing.expect(w.node.upkeep.active);
    try testing.expect(w.node.promptDue());

    // A unit each in turn: the requests are answered while timers are
    // still due.
    var fired: u32 = 0;
    var calls: u32 = 0;
    while (calls < 1000 and w.node.promptDue()) : (calls += 1) fired += w.advance(0, 1).fired;
    try testing.expect(calls < 1000 and fired < 300 and fired >= calls / 4);
    try testing.expect(!w.node.standing.containsKey(.{ g, 0 }));
    try testing.expect(w.node.reclaim_pass.step > 0);
    try testing.expect(w.node.upkeep.step != .counters or !w.node.upkeep.active);
}

test "a budget of sixteen or more is parted between the timers, the arrivals' work and the passes" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.node.start(w.now);
    try linkAll(&w, 14);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    w.settle();
    for (0..200) |index| try w.node.armLastResort(.init(group(60), @intCast(index)), w.now, w.now);

    // Nothing but timers: they have the whole budget.
    try testing.expectEqual(@as(u32, 16), w.advance(0, 16).fired);
    // With the arrivals' work besides, a quarter is kept from the timers,
    // and what the work leaves of it goes back to them.
    try leaveStanding(&w, g, 0, 4);
    const prompt_only = w.advance(0, 64);
    try testing.expect(prompt_only.fired >= 48 and prompt_only.fired < 64);
    try testing.expect(!w.node.standing.containsKey(.{ g, 0 }));

    // With both passes at work too: twelve of sixteen to the timers, two
    // to the arrivals' work, one to each pass.
    try leaveStanding(&w, g, 0, 4);
    w.node.disconnectPeer(w.node.slots.stamp(14), w.now);
    w.node.onHeartbeat();
    const standing_at = w.node.standing.rows.cursors[@intFromEnum(@import("collections.zig").Pass.prompt)];
    const parted = w.advance(0, 16);
    try testing.expectEqual(@as(u32, 12), parted.fired);
    try testing.expect(parted.due and parted.prompt and parted.upkeep and parted.reclaiming);
    try testing.expect(w.node.standing.rows.cursors[@intFromEnum(@import("collections.zig").Pass.prompt)] != standing_at);
    try testing.expect(w.node.upkeep.step != .counters);
    try testing.expect(w.node.reclaim_pass.step > 0);
}

test "none of the arrivals' work keeps a small budget from the rest" {
    var config = roomy();
    config.capacities.max_deferred_chunks = 256;
    config.capacities.max_deferred_per_peer = 256;
    config.capacities.max_deferred_bytes_per_peer = 256 * 12_000;
    config.max_pending_groups = 256;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 6);
    w.codec.n = 64;
    w.codec.k = 64;
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    // A long pass over what waited for the domain's word.
    w.domain.installed = @splat(9);
    const late = [_]GroupId{ group(4), group(5) };
    for (late) |of| {
        for (0..60) |index| try testing.expect(w.recv(1, labChunk(of, @intCast(index), 5)));
    }
    try testing.expectEqual(@as(usize, 120), w.node.pending.len());
    w.domain.installed = @splat(5);
    const lap = w.node.auth_pass.doom();
    for (late) |of| _ = try w.node.authing.put(.{ .group = of }, .{ .lap = lap });
    try leaveStanding(&w, g, 0, 3);

    var calls: usize = 0;
    while (calls < 256 and w.node.standing.containsKey(.{ g, 0 })) : (calls += 1) _ = w.advance(0, 1);
    try testing.expect(calls < 256);
    try testing.expect(w.node.auth_pass.active and !w.node.pending.isEmpty());
}

test "one visit of a chunk's standing requests, or of its kept probes, answers no more than the budget" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 14);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    try leaveStanding(&w, g, 0, 12);
    const due = w.node.standing_due;
    var budget: u32 = 0;
    var answered: usize = 0;
    for (0..4096) |_| {
        budget = 3;
        _ = w.node.serveStandingStep(.prompt, &budget, w.now, w.catalog());
        const left = w.node.standing.count(.{ g, 0 });
        try testing.expect(12 - left - answered <= 3);
        answered = 12 - left;
        if (left == 0) break;
    }
    try testing.expectEqual(@as(usize, 12), answered);
    // A row left with requests is another pass's.
    try testing.expect(w.node.standing_due != due);
    w.settle();

    for (2..14) |peer| try testing.expect(try w.node.addProbeWaiting(peer, g, 0));
    w.node.standing_due +%= 1;
    var kept: usize = 12;
    for (0..4096) |_| {
        _ = w.advance(0, 3);
        const left = w.node.probe_waiting.count(.{ g, 0 });
        try testing.expect(kept - left <= 3);
        kept = left;
        if (left == 0) break;
    }
    try testing.expectEqual(@as(usize, 0), kept);
    w.settle();
    try testing.expect(!w.node.promptDue());
}

/// Fills `peer`'s lanes, and with `owed` what it may be owed of answers.
fn crowd(w: *World, peer: PeerId, owed: bool) void {
    for (0..4096) |tag| {
        const holding: @import("message.zig").Have = .initHolding(group(@intCast(100 + tag % 100)), .singleton(1), false, false);
        if (!w.node.enqueue(peer, .fromHave(holding), false)) break;
    }
    if (!owed) return;
    for (0..4096) |tag| {
        if (w.node.sends.oweAnswer(peer, group(@intCast(100 + tag % 100)), 1, false)) |_| {} else |_| break;
    }
}

test "an answer no queue takes costs its asker nothing, and leaves its probe's exemption open" {
    // An answer that is counted is owed in the peer's ring: with none,
    // nothing takes it.
    var config = roomy();
    config.capacities.max_owed_single_per_peer = 0;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    w.holding(2, g, .singleton(0), false);
    crowd(&w, 2, true);
    crowd(&w, 3, true);

    w.want(2, .initProbe(g, .singleton(0)));
    w.want(3, .initDirect(g, .singleton(2)));
    try testing.expect(w.node.serve_count.isEmpty());
    try testing.expect(w.node.probe_answers.isEmpty() and !w.node.pairs.probeServed(.{ 2, g }));
    try testing.expectEqual(@as(u32, 0), w.node.servedNow(2) + w.node.servedNow(3));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .probe_answers));

    // With room again the same probe is answered, with its exemption.
    _ = chunksOf(&w, 2, true);
    _ = chunksOf(&w, 3, true);
    w.want(2, .initProbe(g, .singleton(0)));
    w.want(3, .initDirect(g, .singleton(2)));
    try testing.expect(w.node.pairs.probeServed(.{ 2, g }));
    try testing.expect(chunksOf(&w, 2, true).has(0) and chunksOf(&w, 3, true).has(2));
    try testing.expectEqual(@as(usize, 2), w.node.serve_count.len());
    try testing.expectEqual(@as(u32, 1), w.node.servedNow(3));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an answer the ring of single chunks lets go, or the write cuts, gives back what it was counted for" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.codec.n = 1;
    w.codec.k = 1;
    const ring = w.node.sends.queue.get(2).?.owed_single_answers.capacity();
    for (0..ring + 1) |tag| try testing.expect(w.recv(1, labChunk(group(@intCast(10 + tag)), 0, 0)));
    for (1..4) |peer| _ = w.take(peer);
    crowd(&w, 2, false);
    for (0..ring + 1) |tag| w.want(2, .initDirect(group(@intCast(10 + tag)), .singleton(0)));
    // The oldest went for the newest: its count is given back, and it
    // may be asked for again.
    const node_id = w.policy.nodeId(2);
    try testing.expectEqual(ring, w.node.serve_count.len());
    try testing.expect(!w.node.serve_count.containsKey(.{ node_id, labChunk(group(10), 0, 0).cached_id }));
    try testing.expect(w.node.serve_count.containsKey(.{ node_id, labChunk(group(11), 0, 0).cached_id }));

    // An answer queued, which its asker says it holds before the write.
    const late = group(11);
    w.want(3, .initDirect(late, .singleton(0)));
    const key = .{ w.policy.nodeId(3), labChunk(late, 0, 0).cached_id };
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(key).?.*);
    w.holding(3, late, .singleton(0), false);
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 3, true).popcount());
    try testing.expect(!w.node.serve_count.containsKey(key));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an answer owed of a group of many chunks keeps what it was counted for: a cut at the write and a closed connection give it back" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.codec.n = 8;
    w.codec.k = 8;
    const g = group(1);
    for (0..3) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    for (1..4) |peer| _ = w.take(peer);
    try testing.expect(!w.node.singleChunk(&g));
    crowd(&w, 2, false);
    crowd(&w, 3, false);
    w.want(2, .initDirect(g, .fromIndices(&.{ 0, 1 })));
    w.want(3, .initDirect(g, .singleton(2)));
    const two = w.policy.nodeId(2);
    const three = w.policy.nodeId(3);
    try testing.expect(w.node.sends.hasOwedAnswers(2) and w.node.sends.hasOwedAnswers(3));
    try testing.expectEqual(@as(usize, 3), w.node.serve_count.len());
    // Owed, then cut at the write: the asker holds it by then.
    w.holding(2, g, .singleton(0), false);
    const written = chunksOf(&w, 2, true);
    try testing.expect(written.has(1) and !written.has(0));
    try testing.expect(!w.node.serve_count.containsKey(.{ two, labChunk(g, 0, 0).cached_id }));
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(.{ two, labChunk(g, 1, 0).cached_id }).?.*);
    // The ring lets its oldest go for a newer one, with what it was
    // counted for.
    for (3..8) |index| try testing.expect(w.recv(1, labChunk(g, @intCast(index), 0)));
    _ = w.take(1);
    try testing.expectEqual(types.GroupState.decoding, w.node.groupState(&g).?);
    const ring = w.node.sends.queue.get(3).?.owed_single_answers.capacity();
    try testing.expectEqual(@as(usize, 4), ring);
    for (3..7) |index| w.want(3, .initDirect(g, .singleton(@intCast(index))));
    try testing.expect(!w.node.serve_count.containsKey(.{ three, labChunk(g, 2, 0).cached_id }));
    try testing.expect(w.node.serve_count.containsKey(.{ three, labChunk(g, 3, 0).cached_id }));
    try testing.expect(w.node.serve_count.containsKey(.{ three, labChunk(g, 6, 0).cached_id }));
    w.want(3, .initDirect(g, .singleton(2)));
    try testing.expect(w.node.serve_count.containsKey(.{ three, labChunk(g, 2, 0).cached_id }));
    try testing.expect(!w.node.serve_count.containsKey(.{ three, labChunk(g, 3, 0).cached_id }));
    // Owed still when its connection closes.
    w.node.disconnectPeer(w.node.slots.stamp(3), w.now);
    try testing.expect(!w.node.serve_count.containsKey(.{ three, labChunk(g, 6, 0).cached_id }));
    try testing.expect(!w.node.serve_count.containsKey(.{ three, labChunk(g, 2, 0).cached_id }));
    try testing.expectEqual(@as(usize, 1), w.node.serve_count.len());
    w.settle();
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "an answer the frame's later parts could not be told of is not given before the last part, and is counted once" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 1;
    w.codec.k = 1;
    const kept_groups = @import("host.zig").max_frame_groups;
    for (0..kept_groups + 1) |tag| try testing.expect(w.recv(1, labChunk(group(@intCast(10 + tag)), 0, 0)));
    _ = w.take(1);
    _ = w.take(2);
    const past = group(@intCast(10 + kept_groups));
    const key = .{ w.policy.nodeId(2), labChunk(past, 0, 0).cached_id };
    var result: @import("host.zig").FrameResult = .{};
    for (0..kept_groups + 1) |tag| {
        var part: World.NodeType.Rpc = .{};
        try part.wants.push(.initDirect(group(@intCast(10 + tag)), .singleton(0)));
        result = w.node.onFramePart(w.node.slots.stamp(2), &part, &result, false, w.now, w.catalog());
    }
    // The frame keeps no more groups: the answer past them waits for the
    // last part, where no later part can ask for it again.
    try testing.expectEqual(kept_groups, w.node.serve_count.len());
    try testing.expect(!w.node.serve_count.containsKey(key));
    var again: World.NodeType.Rpc = .{};
    try again.wants.push(.initDirect(past, .singleton(0)));
    result = w.node.onFramePart(w.node.slots.stamp(2), &again, &result, false, w.now, w.catalog());
    try testing.expect(!w.node.serve_count.containsKey(key));
    _ = w.node.onFramePart(w.node.slots.stamp(2), &again, &result, true, w.now, w.catalog());
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(key).?.*);
    try testing.expectEqual(@as(u32, @intCast(kept_groups + 1)), w.node.servedNow(2));
    // A frame of one part is answered whole, however many its groups.
    w.node.serve_count.clear();
    var whole: World.NodeType.Rpc = .{};
    for (0..kept_groups + 1) |tag| try whole.wants.push(.initDirect(group(@intCast(10 + tag)), .singleton(0)));
    _ = w.frame(2, &whole);
    try testing.expectEqual(kept_groups + 1, w.node.serve_count.len());
}

test "a chunk asked for in two parts of a frame, by either of its places, is answered and counted once" {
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
    var own: World.NodeType.Rpc = .{};
    try own.wants.push(.initDirect(g, .singleton(0)));
    var across: World.NodeType.Rpc = .{};
    try across.wants.push(.initDirect(row, .singleton(0)));

    const first = w.node.onFramePart(w.node.slots.stamp(2), &own, &.{}, false, w.now, w.catalog());
    const second = w.node.onFramePart(w.node.slots.stamp(2), &own, &first, false, w.now, w.catalog());
    _ = w.node.onFramePart(w.node.slots.stamp(2), &across, &second, true, w.now, w.catalog());
    const key = .{ w.policy.nodeId(2), labChunk(g, 0, 0).cached_id };
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(key).?.*);
    try testing.expectEqual(@as(u32, 1), w.node.servedNow(2));
    var written: usize = 0;
    for (0..64) |_| {
        switch (w.next(2)) {
            .send => |entry| written += @intFromBool(entry.chunk != null),
            .again => {},
            .wait, .empty => break,
        }
    }
    try testing.expectEqual(@as(usize, 1), written);
    // The next frame's ask is another.
    w.want(2, .initDirect(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 2), w.node.serve_count.get(key).?.*);
}

test "a probe's mark excuses an ask of a claimed chunk only where its exemption is open, whatever the order of the parts" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    w.holding(3, g, .singleton(1), false);
    var plain: World.NodeType.Rpc = .{};
    try plain.wants.push(.initDirect(g, .singleton(1)));
    var probe: World.NodeType.Rpc = .{};
    try probe.wants.push(.initProbe(g, .singleton(1)));
    // Peer 3 was sent no claim: its probe is open to no exemption.
    const first = w.node.onFramePart(w.node.slots.stamp(3), &plain, &.{}, false, w.now, w.catalog());
    const last = w.node.onFramePart(w.node.slots.stamp(3), &probe, &first, false, w.now, w.catalog());
    try testing.expect(last.probes.probed.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    _ = w.node.onFramePart(w.node.slots.stamp(3), &.{}, &last, true, w.now, w.catalog());
    try testing.expectEqual(types.PenaltyReason.asked_for_claimed_chunk, w.node.popPenalty().?.reason);
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // A group whose probes could not be kept is let go, alone.
    var probes: @import("host.zig").FrameProbes = .{};
    const kept_groups = @import("host.zig").max_frame_groups;
    probes.noteIndex(.suspect, &group(70), 0);
    probes.noteIndex(.suspect, &group(71), 0);
    for (0..kept_groups) |tag| probes.noteIndex(.probed, &group(@intCast(80 + tag)), 0);
    probes.noteIndex(.probed, &group(70), 0);
    try testing.expect(!probes.has(.probed, &group(70), 0));
    w.node.settleFrameProbes(3, &probes);
    try testing.expectEqual(@as(usize, 1), w.penalties());
}

test "an answer owed already is owed once, and counted once" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    const g = group(1);
    try claimant(&w, g);
    crowd(&w, 3, false);
    w.want(3, .initDirect(g, .singleton(2)));
    w.want(3, .initDirect(g, .singleton(2)));
    const key = .{ w.policy.nodeId(3), labChunk(g, 2, 0).cached_id };
    try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(key).?.*);
    try testing.expectEqual(@as(u32, 1), w.node.servedNow(3));
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 3, true).popcount());
}

test "a standing request is answered only within what this node serves when it answers" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    w.policy.derived = true;
    w.policy.interest = .allBits(4);
    try w.linkAs(1, .declared);
    try w.linkAs(2, .declared);
    const g = group(1);
    // Before the group's gate opens nothing is outside: both requests are
    // kept.
    w.domain.gate_open = false;
    w.want(1, .initPullAsk(.init(g, 6)));
    w.want(2, .initPullAsk(.init(g, 2)));
    try testing.expect(w.node.standing.contains(.{ g, 6 }, 1) and w.node.standing.contains(.{ g, 2 }, 2));
    w.domain.gate_open = true;
    // A chunk held at a place this node has not claimed, past its
    // interest: the request is looked at again as it is answered.
    for ([_]u32{ 2, 6 }) |index| {
        const stored = labChunk(g, index, 0);
        try w.node.keepBuffer();
        _ = try w.node.chunks.put(.{ g, index }, stored);
        _ = try w.node.known_id.put(.{ g, index }, stored.cached_id);
        _ = try w.node.stored.put(stored.cached_id, .{ .frame = stored.frame, .places = 1 });
    }
    w.node.serveStanding(g, 6, w.now, w.catalog());
    w.node.serveStanding(g, 2, w.now, w.catalog());
    try testing.expect(!w.node.standing.containsKey(.{ g, 6 }) and !w.node.standing.containsKey(.{ g, 2 }));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 1, true).popcount());
    try testing.expect(chunksOf(&w, 2, true).has(2));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

fn askedOfEach(w: *World, g: GroupId, comptime peers: usize) [peers]u32 {
    var counts: [peers]u32 = undefined;
    for (&counts, 1..) |*count, peer| count.* = w.asksOf(peer, g).popcount();
    return counts;
}

test "the asks of a group are retried over four nodes at a time, no index of two" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 6);
    const g = group(1);
    for (1..7) |peer| w.offer(peer, g, allBits(8));
    try testing.expectEqual([6]u32{ 8, 0, 0, 0, 0, 0 }, askedOfEach(&w, g, 6));

    // While the first's promises are open no index is asked of another.
    const slack = w.node.config.retry_slack;
    const window = w.node.config.scaledIwantWindow() + slack;
    _ = w.advance(window, 64);
    try testing.expectEqual([6]u32{ 0, 0, 0, 0, 0, 0 }, askedOfEach(&w, g, 6));

    // They run out. There are more announcers than the asks are spread
    // over, none of which has proved anything: each of four is given its
    // share, one index of the eight in a window of the promise's two, and
    // the rest are kept for the nodes of the next window.
    _ = w.advance(w.policy.type_params.promise - window + slack, 64);
    try testing.expect(w.node.parked(1, &g, w.now));
    var asked: Bitmap = .empty;
    var nodes: usize = 0;
    for (1..7) |peer| {
        const bits = w.asksOf(peer, g);
        try testing.expect(bits.bitAnd(&asked).isEmpty());
        asked.bitOrAssign(&bits);
        if (bits.isEmpty()) continue;
        nodes += 1;
        try testing.expectEqual(@as(u32, 1), bits.popcount());
    }
    try testing.expectEqual(@as(usize, 4), nodes);
    try testing.expectEqual(@as(u32, 4), asked.popcount());
    try testing.expectEqual(@as(usize, 4), w.node.reserved.len());
    try testing.expect(w.node.groups.get(&g).?.asks_timer != null);

    // The next window: the indices kept are asked, the node not asked
    // yet among those they go to, and no index of two.
    _ = w.advance(window, 64);
    w.settle();
    var later: Bitmap = .empty;
    for (1..7) |peer| {
        const bits = w.asksOf(peer, g);
        try testing.expect(bits.bitAnd(&asked).isEmpty() and bits.bitAnd(&later).isEmpty());
        try testing.expect(bits.popcount() <= 1);
        later.bitOrAssign(&bits);
    }
    try testing.expectEqual(@as(u32, 4), later.popcount());
    try testing.expectEqual(@as(usize, 8), w.node.reserved.len());
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount());
}

test "a node whose chunk of a group passed is asked ahead of the others, and one written an ask ahead of none" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    const g = group(1);
    const key = .{ w.policy.nodeId(4), g };
    for (1..5) |peer| w.offer(peer, g, allBits(8));
    try testing.expectEqual([4]u32{ 8, 0, 0, 0 }, askedOfEach(&w, g, 4));
    try testing.expect(w.node.kept_parks.get(.{ w.policy.nodeId(1), g }).?.state == .asked);
    try testing.expect(w.node.kept_parks.get(key) == null);

    // The last announcer sends a chunk nobody asked it for.
    try testing.expect(w.recv(4, labChunk(g, 0, 0)));
    try testing.expect(w.node.kept_parks.get(key).?.state == .proven);
    try testing.expect(std.mem.eql(u8, &w.node.groups.get(&g).?.provider.?, &w.policy.nodeId(4)));
    // What was written to the first is not asked of another within its
    // window.
    try testing.expectEqual([4]u32{ 0, 0, 0, 0 }, askedOfEach(&w, g, 4));

    // The first answers one of its asks: a provider too, on its record,
    // while the group names the latest.
    try testing.expect(w.recv(1, labChunk(g, 1, 0)));
    try testing.expect(w.node.kept_parks.get(.{ w.policy.nodeId(1), g }).?.state == .proven);
    try testing.expect(std.mem.eql(u8, &w.node.groups.get(&g).?.provider.?, &w.policy.nodeId(1)));

    // The rest wait with the first while its promises are open: no other
    // is asked for them, a provider or not.
    const slack = w.node.config.retry_slack;
    const window = w.node.config.scaledIwantWindow() + slack;
    _ = w.advance(window, 64);
    try testing.expectEqual([4]u32{ 0, 0, 0, 0 }, askedOfEach(&w, g, 4));
    // Its promises run out: they are asked of the other provider, and of
    // no node that has proved nothing.
    _ = w.advance(w.policy.type_params.promise - window + slack, 64);
    try testing.expect(w.node.parked(1, &g, w.now));
    try testing.expectEqual([4]u32{ 0, 0, 0, 6 }, askedOfEach(&w, g, 4));

    // A provider whose promise runs out is one no more.
    _ = w.advance(w.policy.type_params.promise, 64);
    try testing.expect(w.node.parked(4, &g, w.now));
    try testing.expect(w.node.groups.get(&g).?.provider == null);
    try testing.expect(w.node.kept_parks.get(key).?.state == .parked);
}

test "asks that wait unwritten with another node are made of a group's provider at its first chunk" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    w.offer(1, g, allBits(8));
    w.offer(2, g, allBits(8));
    try testing.expectEqual(@as(usize, 8), w.node.reserved.len());
    try testing.expect(w.node.sends.askWaiting(1, .init(g, 3)));

    try testing.expect(w.recv(2, labChunk(g, 0, 0)));
    try testing.expect(!w.node.sends.askWaiting(1, .init(g, 3)));
    try testing.expectEqual(@as(usize, 7), w.node.reserved.len());
    try testing.expect(w.node.tried.get(.init(g, 3), 1) == null and w.node.tried.get(.init(g, 3), 2) != null);
    try testing.expectEqual([2]u32{ 0, 7 }, askedOfEach(&w, g, 2));
    // Its later chunks move nothing: there is nothing unwritten to move.
    try testing.expect(w.recv(2, labChunk(g, 1, 0)));
    try testing.expectEqual([2]u32{ 0, 0 }, askedOfEach(&w, g, 2));
}

test "the asks outstanding of a group, and of all, stay within their bytes" {
    var config = roomy();
    config.max_ask_bytes_per_group = 4 * config.chunk_bytes;
    config.max_ask_bytes = 6 * config.chunk_bytes;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const other = group(2);
    w.offer(1, g, allBits(8));
    try testing.expectEqual(@as(u16, 4), w.node.groups.get(&g).?.asks_open);
    // The asks that had no room wait on their group's one timer.
    try testing.expectEqual(@as(usize, 4), w.node.retry_armed.len());
    try testing.expect(w.node.groups.get(&g).?.asks_timer != null);
    w.offer(1, other, allBits(8));
    try testing.expectEqual(@as(u16, 2), w.node.groups.get(&other).?.asks_open);
    try testing.expectEqual(@as(usize, 6), w.node.reserved.len());
    // A retry of its own is an ask's that is on record, and no other's.
    try testing.expectEqual(w.node.reserved.len(), w.node.retry_armed.len());
    const asked = w.asksOf(1, g);
    try testing.expectEqual(@as(u32, 4), asked.popcount());

    // An answer makes room for one more, at its retry.
    try testing.expect(w.recv(1, labChunk(g, asked.firstIndex().?, 0)));
    try testing.expectEqual(@as(u16, 3), w.node.groups.get(&g).?.asks_open);
    const window = w.node.config.scaledIwantWindow() + w.node.config.retry_slack;
    _ = w.advance(window, 256);
    try testing.expectEqual(@as(u16, 4), w.node.groups.get(&g).?.asks_open);
    try testing.expectEqual(@as(usize, 6), w.node.reserved.len());
}

test "an answer still waiting when its asker's connection closes gives back what it was counted for" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.n = 1;
    w.codec.k = 1;
    w.policy.type_params.serve_limit = 2;
    const ring = w.node.sends.queue.get(2).?.owed_single_answers.capacity();
    try testing.expect(ring >= 2);
    for (0..3) |tag| try testing.expect(w.recv(1, labChunk(group(@intCast(10 + tag)), 0, 0)));
    for (1..3) |peer| _ = w.take(peer);
    const node_id = w.policy.nodeId(2);
    const flaps = w.node.config.gossip_retransmission + 1;
    for (0..flaps) |_| {
        // One answer in the lane, and with the lane full two in the ring
        // of single chunks.
        w.want(2, .initDirect(group(10), .singleton(0)));
        crowd(&w, 2, false);
        w.want(2, .initDirect(group(11), .singleton(0)));
        w.want(2, .initDirect(group(12), .singleton(0)));
        try testing.expectEqual(@as(usize, 2), w.node.sends.queue.get(2).?.owed_single_answers.len);
        for (0..3) |tag| {
            const id = labChunk(group(@intCast(10 + tag)), 0, 0).cached_id;
            try testing.expectEqual(@as(u32, 1), w.node.serve_count.get(.{ node_id, id }).?.*);
        }
        // The connection closes with none of them written: the node was
        // served nothing, and asks again on its next connection.
        w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
        try testing.expectEqual(@as(usize, 0), w.node.serve_count.len());
        w.settle();
        try w.link(2);
        _ = w.take(2);
    }
    w.want(2, .initDirect(group(10), .singleton(0)));
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "where proofs are left to the host, a node is asked for no more than its answers have room to wait in" {
    var config = roomy();
    config.capacities.max_unverified_per_peer = 3;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const most = w.node.accounts.ledger(.unverified).limits.count_per_peer;
    try testing.expectEqual(@as(usize, 3), most);

    // With proofs checked on the chunk path every index offered is asked.
    w.offer(1, group(2), allBits(8));
    try testing.expectEqual(@as(u16, 8), w.node.groups.get(&group(2)).?.asks_open);

    w.codec.proof = .pending;
    try testing.expect(w.recv(2, labChunk(group(3), 0, 0)));
    const first = w.node.popUnverified().job;
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(first.job, .accept, w.now, w.catalog()));

    w.offer(2, g, allBits(8));
    try testing.expectEqual(@as(usize, most), w.node.accounts.count(2, .asked));
    const asked = w.asksOf(2, g);
    try testing.expectEqual(@as(usize, most), asked.popcount());
    // An ask that had no room has its retry, and is made once an answer
    // has passed.
    try testing.expect(w.recv(2, labChunk(g, asked.firstIndex().?, 0)));
    const job = w.node.popUnverified().job;
    try testing.expectEqual(types.Validated.kept, w.node.onValidated(job.job, .accept, w.now, w.catalog()));
    try testing.expectEqual(@as(usize, most - 1), w.node.accounts.count(2, .asked));
    const window = w.node.config.scaledIwantWindow() + w.node.config.retry_slack;
    _ = w.advance(window, 256);
    try testing.expectEqual(@as(usize, most), w.node.accounts.count(2, .asked));
}

test "an ask that waits unwritten past its window is taken back before another peer is asked for its index" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const ask: Ask = .init(g, 0);
    // The first announcer's writer does not take its ask.
    w.offer(1, g, .singleton(0));
    w.offer(2, g, .singleton(0));
    try testing.expect(w.node.sends.askWaiting(1, ask) and !w.node.sends.askWaiting(2, ask));
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(ask));
    try testing.expect(w.node.reserved.get(ask).?.held.state == .queued);

    _ = w.advance(w.node.config.scaledIwantWindow() + w.node.config.retry_slack, 64);
    // One ask of the index is out, with one peer, charged to its node.
    try testing.expect(!w.node.sends.askWaiting(1, ask) and w.node.sends.askWaiting(2, ask));
    try testing.expectEqual(@as(?PeerId, 2), w.node.reservedFor(ask));
    try testing.expectEqual(@as(usize, 1), w.node.reserved.len());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .asked));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .asked));
    try testing.expectEqual(w.node.config.chunk_bytes, w.node.reserved_bytes);
    // Whatever the first writes now, it is not the ask.
    try testing.expect(w.asksOf(1, g).isEmpty());
    try testing.expect(w.asksOf(2, g).has(0));
    try testing.expect(w.node.promises.contains(ask, 2) and !w.node.promises.contains(ask, 1));
    try testing.expect(w.node.reserved.get(ask).?.held.state == .promised);
}

test "the heartbeat gives back no ask's charge while its promise is open, and no other peer is asked meanwhile" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.node.start(w.now);
    const heartbeat = w.node.config.heartbeat;
    w.policy.type_params.promise = 3 * heartbeat;
    const g = group(1);
    const ask: Ask = .init(g, 0);
    w.offer(1, g, .singleton(0));
    w.offer(2, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    const written = w.now;

    // The ask's window is long past at the heartbeat.
    w.beat();
    w.beat();
    try testing.expect(w.now - written > w.node.config.scaledIwantWindow());
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(ask));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .asked));
    try testing.expectEqual(w.node.config.chunk_bytes, w.node.reserved_bytes);
    try testing.expectEqual(@as(u16, 1), w.node.groups.get(&g).?.asks_open);
    try testing.expect(w.asksOf(2, g).isEmpty());

    // Nor at the promise's end, by a pass that comes to the ask before
    // the promise's own timer has fired.
    w.now = written + 3 * heartbeat;
    w.node.tick(w.now);
    var budget: u32 = 1 << 20;
    try testing.expect(w.node.expireHeartbeatTtls(w.now, &budget, w.catalog()));
    try testing.expect(w.node.promises.contains(ask, 1));
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(ask));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .asked));

    // The promise runs out: the charge goes with the reservation to the
    // peer asked next.
    _ = w.advance(written + 3 * heartbeat + w.node.config.retry_slack - w.now, 1 << 20);
    w.settle();
    try testing.expect(w.node.parked(1, &g, w.now));
    try testing.expectEqual(@as(?PeerId, 2), w.node.reservedFor(ask));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .asked));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .asked));
}

test "the place of a node among those a group's asks are spread over counts its window from the write" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    w.offer(1, g, allBits(2));
    const queued = w.now;
    try testing.expectEqual(queued, w.node.groups.get(&g).?.spread[0].at);
    // The writer takes the asks later, within their window.
    _ = w.advance(w.node.config.scaledIwantWindow() / 2, 64);
    try testing.expectEqual(@as(u32, 2), w.asksOf(1, g).popcount());
    const place = w.node.groups.get(&g).?.spread[0];
    try testing.expectEqual(@as(u16, 2), place.count);
    try testing.expectEqual(w.now, place.at);
    try testing.expect(place.at > queued);
    // And the reservation is the promise's, to its end from the write.
    const held = w.node.reserved.get(.init(g, 0)).?;
    try testing.expectEqual(w.now + w.policy.type_params.promise, held.deadline);
}

test "asks are made within the room their answers would have to wait in: what waits there now, and the bytes of a frame" {
    var config = roomy();
    config.capacities.max_unverified_per_peer = 3;
    config.capacities.max_unverified_bytes_per_peer = 2500;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.codec.proof = .pending;
    // A frame is taken at the most its codec gives it.
    w.codec.max_frame = 1000;
    // Two chunks of the second peer's wait for their verdicts.
    try testing.expect(w.recv(2, labChunk(group(3), 0, 0)));
    try testing.expect(w.recv(2, labChunk(group(4), 0, 0)));
    try testing.expectEqual(@as(usize, 2), w.node.accounts.ledger(.unverified).count);
    const waiting = w.node.accounts.ledger(.unverified).bytes;

    // It is asked for no more than has room beside them.
    const g = group(1);
    w.offer(2, g, allBits(8));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .asked));
    try testing.expectEqual(@as(u32, 1), w.asksOf(2, g).popcount());

    // Another, with nothing waiting, is asked for as many as their
    // bytes have room.
    const other = group(2);
    w.offer(3, other, allBits(8));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(3, .asked));
    try testing.expectEqual(@as(usize, 3000), w.node.reserved_bytes);
    try testing.expectEqual(waiting, w.node.accounts.ledger(.unverified).bytes);
    // An answer takes its place in the room it was asked within.
    const asked = w.asksOf(3, other);
    try testing.expect(w.recv(3, labChunk(other, asked.firstIndex().?, 0)));
    try testing.expectEqual(@as(usize, 3), w.node.accounts.ledger(.unverified).count);
}

test "an announcer that cannot be asked takes no better one's place" {
    var config = roomy();
    config.capacities.max_unverified_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.codec.proof = .pending;
    w.policy.type_params.start_delay = types.millis(50);
    // The first announcer has no room for an answer to wait in.
    try testing.expect(w.recv(1, labChunk(group(3), 0, 0)));
    try testing.expectEqual(@as(usize, 1), w.node.accounts.ledger(.unverified).count);
    const g = group(1);
    w.offer(1, g, .singleton(0));
    w.offer(2, g, .singleton(0));
    try testing.expect(w.node.reserved.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.offers.get(.init(g, 0)).?.position(1).?);

    // First in the announcers' order, and passed over: the second is
    // asked at the ask's first retry, not a window later.
    _ = w.advance(types.millis(50) + types.millis(1), 64);
    try testing.expectEqual(@as(?PeerId, 2), w.node.reservedFor(.init(g, 0)));
    try testing.expect(w.asksOf(2, g).has(0) and w.asksOf(1, g).isEmpty());
}

test "with every announcer parked and asked its once more, an ask is taken up when a park ends" {
    var config = roomy();
    config.park_ttl = types.seconds(2);
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    const ask: Ask = .init(g, 0);
    const promise = w.policy.type_params.promise;
    try testing.expect(w.recv(1, labChunk(g, 5, 0)));
    w.offer(1, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    // Its promise runs out, and so does that of the last resort's ask.
    var asked_parked = false;
    for (0..40) |_| {
        _ = w.advance(promise / 4, 64);
        if (w.asksOf(1, g).has(0)) asked_parked = true;
        if (asked_parked and w.node.reserved.isEmpty() and w.node.promises.isEmpty()) break;
    }
    try testing.expect(asked_parked and w.node.parked(1, &g, w.now));
    try testing.expect(w.node.asked_parked.contains(.{ g, 0 }, 1));
    // Nothing is left of the ask's own timers: the group's one timer is
    // kept at the end of the park.
    try testing.expect(!w.node.retry_armed.containsKey(ask) and !w.node.last_resort_armed.containsKey(ask));
    const park = w.node.kept_parks.get(.{ w.policy.nodeId(1), g }).?;
    const timer = w.node.groups.get(&g).?.asks_timer.?;
    try testing.expectEqual(@as(?types.Timestamp, park.until), w.node.timers.deadlineOf(timer));

    // The park ends: the offer is live still, and its ask is made.
    _ = w.advance(park.until - w.now, 64);
    w.settle();
    try testing.expect(!w.node.parked(1, &g, w.now));
    try testing.expect(w.asksOf(1, g).has(0));
}

test "a group whose asks no table has room to hold is found by the heartbeat's pass over the groups" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    w.node.start(w.now);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 5, 0)));
    try testing.expect(w.node.addOffer(.init(g, 0), 1, w.now));
    var filler: u8 = 100;
    while (w.node.held_groups.hasRoom(g)) : (filler += 1) {
        _ = try w.node.held_groups.insert(support.groupOf(filler, 0));
    }
    w.node.holdGroup(g);
    try testing.expect(!w.node.held_groups.contains(g));
    try testing.expect(w.node.groups.get(&g).?.asks_held);
    try testing.expect(w.asksOf(1, g).isEmpty());

    w.beat();
    try testing.expect(!w.node.groups.get(&g).?.asks_held and w.node.held_groups.isEmpty());
    try testing.expect(w.asksOf(1, g).has(0));
}

test "what peers said they hold of a group before it opened is counted in steps, a peer and an index a unit" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 15);
    w.codec.n = 16;
    w.codec.k = 16;
    const g = group(1);
    for (2..15) |peer| w.holding(peer, g, allBits(16), peer == 2);
    try testing.expect(w.node.holders.isEmpty());

    // The first chunk counts a burst of them, and the rest is due at
    // once, in steps.
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    const counted = holdersOf(&w, g, 16);
    try testing.expect(counted > 0 and counted < @import("groups.zig").import_burst + 1);
    try testing.expect(w.node.groups.get(&g).?.import_next != null and w.node.promptDue());
    var calls: usize = 0;
    var last = counted;
    while (w.node.promptDue()) : (calls += 1) {
        try testing.expect(calls < 4096);
        _ = w.advance(0, 1);
        const now = holdersOf(&w, g, 16);
        // A unit of budget counts one, whatever is left to count.
        try testing.expect(now - last <= 1);
        last = now;
    }
    try testing.expectEqual(@as(usize, 13 * 16), last);
    try testing.expect(w.node.groups.get(&g).?.import_next == null);
    try testing.expect(w.node.claims.contains(g, 2));
}

fn holdersOf(w: *World, g: GroupId, n: u32) usize {
    var total: usize = 0;
    for (0..n) |index| total += w.node.holderCount(&g, @intCast(index));
    return total;
}

test "asks that fall due again and again keep neither a group's later indices nor another group waiting" {
    var config = roomy();
    config.capacities.max_unverified_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    w.node.start(w.now);
    w.codec.n = 32;
    w.codec.k = 32;
    w.codec.proof = .pending;
    // The first peer's answers have no room to wait in: what it alone
    // offers falls due again a window on, each time it is looked at.
    try testing.expect(w.recv(1, labChunk(group(9), 0, 0)));
    const a = group(1);
    const b = group(2);
    w.offer(1, a, allBits(32));
    try testing.expect(w.node.reserved.isEmpty());
    try testing.expect(w.node.groups.get(&a).?.asks_timer != null);
    // The last index of the group, and another group, have an announcer
    // that can be asked.
    try testing.expect(w.node.addOffer(.init(a, 31), 2, w.now));
    _ = try w.node.groups.rec(b);
    try testing.expect(w.node.addOffer(.init(b, 0), 3, w.now));
    w.node.holdGroup(b);

    var asked_a: Bitmap = .empty;
    var asked_b: Bitmap = .empty;
    var resumed = false;
    for (0..800) |_| {
        _ = w.advance(types.millis(20), 1);
        const record = w.node.groups.get(&a).?;
        // A walk under way is not begun again when the timer fires.
        if (record.asks_again) resumed = true;
        asked_a.bitOrAssign(&w.asksOf(2, a));
        asked_b.bitOrAssign(&w.asksOf(3, b));
        if (asked_a.has(31) and asked_b.has(0)) break;
    }
    try testing.expect(asked_a.has(31));
    try testing.expect(asked_b.has(0));
    try testing.expect(resumed);
}

test "the counts of what a node is served are charged to it: one asker's do not take the table from another's" {
    var config = roomy();
    config.capacities.max_seen_ids = 64;
    config.capacities.fill_quorum = 16;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    const share = w.node.accounts.limit(.served);
    try testing.expectEqual(@as(u32, 4), share);
    const g = group(1);
    for (0..8) |index| try w.store(g, @intCast(index), 10);

    // One node asks for more chunks than it has counts for: it is served
    // those it has, and a count is kept for no other.
    w.want(2, .initDirect(g, allBits(8)));
    try testing.expectEqual(@as(usize, share), w.take(2).chunks);
    try testing.expectEqual(share, w.node.accounts.count(2, .served));
    try testing.expectEqual(@as(usize, share), w.node.serve_count.len());
    // Another node's ask finds room.
    w.want(3, .initDirect(g, .singleton(7)));
    try testing.expectEqual(@as(usize, 1), w.take(3).chunks);
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(3, .served));
    try testing.expectEqual(@as(usize, 0), w.penalties());

    // The counts go with their group, and their charges with them.
    try w.node.endGroup(g, w.now);
    w.settle();
    try testing.expect(w.node.serve_count.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .served) + w.node.accounts.count(3, .served));
    w.node.accounts.assertSound();
}

test "what is kept of how a node did with a group's asks is charged to it, and given back when it lapses" {
    var config = roomy();
    config.capacities.max_kept_parks = 8;
    config.capacities.fill_quorum = 4;
    config.park_ttl = types.millis(100);
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.node.start(w.now);
    try testing.expectEqual(@as(u32, 2), w.node.accounts.limit(.parks));
    const liar = w.policy.nodeId(1);
    const until = w.now + w.node.config.park_ttl;
    // A node on record for as many groups as its share takes no more of
    // the table, whatever it offers.
    for (1..3) |tag| try testing.expect(w.node.putPark(.{ liar, group(@intCast(tag)) }, .{ .state = .asked, .until = until }));
    try testing.expect(!w.node.putPark(.{ liar, group(3) }, .{ .state = .parked, .until = until }));
    try testing.expectEqual(@as(usize, 2), w.node.kept_parks.len());
    // What it has on record changes without a charge.
    try testing.expect(w.node.putPark(.{ liar, group(1) }, .{ .state = .parked, .until = until }));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.countNode(liar, .parks));
    try testing.expect(w.node.parked(1, &group(1), w.now));
    // Another node has its own share.
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(2), group(3) }, .{ .state = .parked, .until = until }));
    w.node.dropPark(.{ w.policy.nodeId(2), group(3) });
    try testing.expectEqual(@as(u32, 0), w.node.accounts.countNode(w.policy.nodeId(2), .parks));

    w.beat();
    try testing.expect(w.node.kept_parks.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.countNode(liar, .parks));
    w.node.accounts.assertSound();
}

test "an offer of a chunk that another request of ours waits with its peer for is taken up at the group's timer" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    const ask: Ask = .init(g, 2);
    try testing.expect(w.recv(1, labChunk(g, 5, 0)));
    // A standing request for the chunk waits in the peer's queue: it is
    // no ask on record, and has no retry.
    try testing.expect(w.node.enqueue(1, .fromWant(.initStanding(g, .singleton(2))), false));
    w.offer(1, g, .singleton(2));
    try testing.expect(w.node.reserved.isEmpty() and !w.node.retry_armed.containsKey(ask));
    const timer = w.node.groups.get(&g).?.asks_timer.?;
    try testing.expect(w.node.timers.isArmed(timer));

    _ = w.take(1);
    _ = w.advance(w.node.config.scaledIwantWindow() + w.node.config.retry_slack, 64);
    w.settle();
    try testing.expectEqual(@as(?PeerId, 1), w.node.reservedFor(ask));
    try testing.expect(w.asksOf(1, g).has(2));
}

test "what was kept from nodes that had proved nothing is asked of the first that proves itself" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 6);
    const g = group(1);
    for (1..7) |peer| w.offer(peer, g, allBits(8));
    try testing.expectEqual([6]u32{ 8, 0, 0, 0, 0, 0 }, askedOfEach(&w, g, 6));
    const slack = w.node.config.retry_slack;
    const window = w.node.config.scaledIwantWindow() + slack;
    _ = w.advance(window, 64);
    _ = w.advance(w.policy.type_params.promise - window + slack, 64);
    var asked: [6]Bitmap = undefined;
    var first: ?PeerId = null;
    for (&asked, 1..) |*bits, peer| {
        bits.* = w.asksOf(peer, g);
        if (first == null and !bits.isEmpty()) first = peer;
    }
    try testing.expectEqual(@as(usize, 4), w.node.reserved.len());
    try testing.expect(w.node.groups.get(&g).?.asks_kept);

    // One of the four answers: the four indices kept are asked of it at
    // once, with no window's wait.
    const provider = first.?;
    try testing.expect(w.recv(provider, labChunk(g, asked[provider - 1].firstIndex().?, 0)));
    w.settle();
    try testing.expect(!w.node.groups.get(&g).?.asks_kept);
    try testing.expectEqual(@as(u32, 4), w.asksOf(provider, g).popcount());
    try testing.expectEqual(@as(usize, 3 + 4), w.node.reserved.len());
}

test "a walk of a group's asks that is under way when they fall due again is followed by another" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 7, 0)));
    const record = w.node.groups.getMut(&g).?;
    // The walk is past the first index when an offer of it comes on
    // record, and the group's asks fall due.
    record.asks_next = 5;
    _ = try w.node.busy.insert(g);
    try testing.expect(w.node.addOffer(.init(g, 0), 1, w.now));
    w.node.retryGroup(g, record);
    try testing.expectEqual(@as(?u32, 5), record.asks_next);
    try testing.expect(record.asks_again);

    w.settle();
    try testing.expect(record.asks_next == null and !record.asks_again);
    try testing.expect(w.asksOf(1, g).has(0));
}

test "a held group's ledger is walked an index a unit of budget" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    w.node.start(w.now);
    w.codec.n = 16;
    w.codec.k = 16;
    const g = group(1);
    _ = try w.node.groups.rec(g);
    for (0..16) |index| try testing.expect(w.node.addOffer(.init(g, @intCast(index)), 1, w.now));
    w.node.holdGroup(g);
    w.now += w.node.config.heartbeat;
    var calls: usize = 0;
    var last: usize = 0;
    while (w.node.reserved.len() < 16) : (calls += 1) {
        try testing.expect(calls < 4096);
        _ = w.advance(0, 1);
        try testing.expect(w.node.reserved.len() - last <= 1);
        last = w.node.reserved.len();
    }
    try testing.expectEqual(@as(u32, 16), w.asksOf(1, g).popcount());
}

test "an ask whose promise closed with its place empty keeps its index for its window from the write, and no longer" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    const ask: Ask = .init(g, 0);
    w.offer(1, g, .singleton(0));
    w.offer(2, g, .singleton(0));
    try testing.expect(w.asksOf(1, g).has(0));
    const written = w.now;
    _ = w.advance(types.millis(10), 64);
    w.node.closePromises(g, 0, 1);
    try testing.expect(!w.node.promises.contains(ask, 1));

    // The retry finds the ask written and unpromised, within its window.
    const window = w.node.config.scaledIwantWindow();
    _ = w.advance(written + window - types.millis(1) - w.now, 64);
    try testing.expect(w.node.reserved.get(ask).?.held.state == .promised);
    try testing.expect(w.asksOf(2, g).isEmpty());
    _ = w.advance(written + window + w.node.config.retry_slack - w.now, 64);
    try testing.expectEqual(@as(?PeerId, 2), w.node.reservedFor(ask));
    try testing.expect(w.asksOf(2, g).has(0));
    try testing.expect(!w.node.parked(1, &g, w.now));
}

test "a group whose asks were held while it had no record is taken up at the heartbeat" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = support.group(1);
    try testing.expect(w.node.addOffer(.init(g, 1), 1, w.now));
    w.node.holdGroup(g);
    try testing.expect(w.node.groups.get(&g) == null and w.node.held_groups.contains(g));
    try testing.expect(!w.node.retry_armed.containsKey(.init(g, 1)));
    w.beat();
    // Its offer has a wakeup again: an ask out, or the ask's retry.
    const ask: types.Ask = .init(g, 1);
    try testing.expect(w.node.reservedFor(ask) != null or w.node.retry_armed.containsKey(ask));
    try testing.expect(!w.node.held_groups.contains(g));
}

/// The strikes on the record of `peer`'s node now.
fn strikesOf(w: *World, peer: PeerId) u8 {
    const slot = w.node.accounts.bound(peer) orelse return 0;
    return w.node.accounts.at(slot).strikesAt(w.now, w.node.config.strike_decay);
}

test "a node that ended a group it was asked for whole and lost an answer of another is not unreliable: a third group makes it so, until its record decays" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.node.start(w.now);
    const promise = w.policy.type_params.promise;
    const threshold = w.node.config.unreliable_strikes;
    try testing.expectEqual(@as(u8, 3), threshold);

    // It offers a group, is asked for every chunk and has ended the group
    // since: eight promises run out, and it is parked for the group once.
    w.offer(1, group(1), allBits(8));
    try testing.expectEqual(@as(u32, 8), w.asksOf(1, group(1)).popcount());
    _ = w.advance(promise + types.millis(1), 1 << 20);
    try testing.expect(w.node.parked(1, &group(1), w.now));
    try testing.expectEqual(@as(u8, 1), strikesOf(&w, 1));

    // Of another group it answers every ask but one, which was lost.
    w.offer(1, group(2), allBits(8));
    const asked = w.asksOf(1, group(2)).finite().?;
    var answers = asked.iterator();
    _ = answers.next().?;
    while (answers.next()) |index| try testing.expect(w.recv(1, labChunk(group(2), index, 0)));
    _ = w.advance(promise + types.millis(1), 1 << 20);
    try testing.expect(w.node.parked(1, &group(2), w.now));
    // Two strikes, below the three that make a node unreliable: it is
    // asked for all it offers still.
    try testing.expectEqual(@as(u8, 2), strikesOf(&w, 1));
    try testing.expect(strikesOf(&w, 1) < threshold and !w.node.unreliable(1, w.now));
    w.offer(1, group(3), allBits(8));
    try testing.expectEqual(@as(u32, 8), w.asksOf(1, group(3)).popcount());

    // A third group it leaves unanswered makes it unreliable: at first
    // contact it is asked for its share of what it offers, one of eight.
    _ = w.advance(promise + types.millis(1), 1 << 20);
    try testing.expectEqual(threshold, strikesOf(&w, 1));
    try testing.expect(w.node.unreliable(1, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.offer(1, group(4), allBits(8));
    try testing.expectEqual(@as(u32, 1), w.asksOf(1, group(4)).popcount());
    // Another node is asked for all it offers of the rest, at once.
    w.offer(2, group(4), allBits(8));
    try testing.expectEqual(@as(u32, 7), w.asksOf(2, group(4)).popcount());

    // A strike lapses every `strike_decay`: the node is unreliable no
    // more, and is asked as any other.
    _ = w.advance(w.node.config.strike_decay, 1 << 20);
    w.settle();
    try testing.expect(strikesOf(&w, 1) < threshold and !w.node.unreliable(1, w.now));
    w.offer(1, group(5), allBits(8));
    try testing.expectEqual(@as(u32, 8), w.asksOf(1, group(5)).popcount());
}

test "an unreliable node is asked after every other announcer, whatever the order they offered in" {
    for ([_]bool{ false, true }) |struck| {
        var w = try World.init(gpa, roomy());
        defer w.deinit(gpa);
        try linkAll(&w, 2);
        w.node.start(w.now);
        if (struck) {
            for (0..w.node.config.unreliable_strikes) |_| w.node.strike(1, w.now);
        }
        try testing.expectEqual(struck, w.node.unreliable(1, w.now));
        // Both offer the group before anything may be asked for: the
        // first to offer is first in the announcers' order.
        const g = group(1);
        w.domain.gate_open = false;
        w.offer(1, g, allBits(8));
        w.offer(2, g, allBits(8));
        w.domain.gate_open = true;
        try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
        w.settle();
        const first = w.asksOf(1, g).popcount();
        const second = w.asksOf(2, g).popcount();
        // Two that keep their promises share the asks; one that does not
        // is given none while the other can be asked.
        try testing.expectEqual(@as(u32, if (struck) 0 else 4), first);
        try testing.expectEqual(@as(u32, if (struck) 8 else 4), second);
    }
}

test "an answer that waits for its verdict keeps its index from every other peer, however long the host takes, until the job is done with" {
    for ([_]bool{ false, true }) |cancelled| {
        var w = try World.init(gpa, roomy());
        defer w.deinit(gpa);
        try linkAll(&w, 2);
        w.node.start(w.now);
        w.codec.proof = .pending;
        const g = group(1);
        const ask: Ask = .init(g, 3);
        w.offer(1, g, allBits(8));
        w.offer(2, g, allBits(8));
        try testing.expectEqual(@as(u32, 8), w.asksOf(1, g).popcount());
        try testing.expect(w.recv(1, labChunk(g, 3, 0)));
        const job = w.node.popUnverified().job;
        // The host takes longer than the ask's window and its promise:
        // the other asks move on to the next announcer, this one does
        // not.
        _ = w.advance(w.policy.type_params.promise + types.millis(50), 1 << 20);
        _ = w.advance(types.millis(10), 1 << 20);
        const moved = w.asksOf(2, g);
        try testing.expect(moved.popcount() == 7 and !moved.has(3));
        try testing.expect(w.node.reserved.get(ask).?.held.state == .verifying);
        // The job ends without the chunk: by a verdict against it, or
        // cancelled with its connection. The index is asked of another.
        if (cancelled) {
            w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
            w.settle();
            try testing.expect(std.meta.eql(w.node.popCancelled().?.verify, job.job));
        } else {
            try testing.expectEqual(types.Validated.returned, w.node.onValidated(job.job, .reject, w.now, w.catalog()));
        }
        try testing.expect(!w.node.reserved.containsKey(ask));
        _ = w.advance(w.node.config.scaledIwantWindow() + w.node.config.retry_slack, 1 << 20);
        try testing.expect(w.asksOf(2, g).has(3));
    }
}

test "a group whose asks found no place to wait in, and has no record to say so, is found again by the heartbeat" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    w.node.start(w.now);
    const g = group(1);
    try testing.expect(w.node.addOffer(.init(g, 2), 1, w.now));
    try testing.expect(w.node.groups.get(&g) == null);
    // No place among the groups held, and no record.
    for (0..w.node.held_groups.capacity()) |tag| _ = try w.node.held_groups.insert(support.groupOf(@intCast(tag), 7));
    w.node.holdGroup(g);
    try testing.expect(w.node.held_lost and !w.node.held_groups.contains(g));
    // The heartbeat looks the offers through and holds the group again;
    // the next asks for what was offered of it.
    w.beat();
    try testing.expect(!w.node.held_lost and w.node.held_groups.contains(g));
    w.beat();
    try testing.expect(w.asksOf(1, g).has(2));
}

test "a node that keeps its promises is not kept waiting by the places of unreliable ones among those a group's asks are spread over" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 5);
    w.node.start(w.now);
    for (1..5) |peer| {
        for (0..w.node.config.unreliable_strikes) |_| w.node.strike(peer, w.now);
    }
    const g = group(1);
    // Four unreliable nodes offer the group: each is asked its share, one
    // of eight, and they have the four places.
    for (1..5) |peer| {
        w.offer(peer, g, allBits(8));
        try testing.expectEqual(@as(u32, 1), w.asksOf(peer, g).popcount());
    }
    // A fifth that is not unreliable is asked for the rest at once.
    w.offer(5, g, allBits(8));
    try testing.expectEqual(@as(u32, 4), w.asksOf(5, g).popcount());
}

test "a promise whose answer the host had not handed over when it ran out parks nobody while the timers are held" {
    var w = try World.init(gpa, roomy());
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    w.node.start(w.now);
    const promise = w.policy.type_params.promise;

    w.offer(1, group(1), allBits(8));
    const asked = w.asksOf(1, group(1)).finite().?;
    try testing.expectEqual(@as(u32, 8), asked.popcount());
    const read_until = w.now;
    w.now += promise + types.millis(1);
    const held = w.node.advanceHeld(w.now, read_until, 1 << 20, w.catalog());
    try testing.expectEqual(@as(u32, 0), held.fired);
    try testing.expect(!held.due);
    try testing.expect(w.node.nextDeadline().? <= w.now);
    try testing.expect(!w.node.parked(1, &group(1), w.now));

    var answers = asked.iterator();
    while (answers.next()) |index| try testing.expect(w.recv(1, labChunk(group(1), index, 0)));
    _ = w.advance(0, 1 << 20);
    try testing.expect(!w.node.parked(1, &group(1), w.now));
    try testing.expectEqual(@as(u8, 0), strikesOf(&w, 1));

    // The same with nothing held: the promise runs out before its answer is taken.
    w.offer(1, group(2), allBits(8));
    try testing.expectEqual(@as(u32, 8), w.asksOf(1, group(2)).popcount());
    w.now += promise + types.millis(1);
    const fired = w.node.advanceHeld(w.now, w.now, 1 << 20, w.catalog());
    try testing.expect(fired.fired > 0);
    try testing.expect(w.node.parked(1, &group(2), w.now));
    try testing.expectEqual(@as(u8, 1), strikesOf(&w, 1));
}
