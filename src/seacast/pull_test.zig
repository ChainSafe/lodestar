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
    try testing.expect(w.node.probe_answers.contains(.{ 2, g, 0 }));
    try testing.expectEqual(@as(u32, 1), chunksOf(&w, 2, true).popcount());
    try testing.expect(w.node.probe_answers.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // Once for the group: a second probe is an ask for a chunk it holds.
    w.want(2, .initProbe(g, .singleton(0)));
    try testing.expectEqual(@as(u32, 0), chunksOf(&w, 2, true).popcount());
    try testing.expectEqual(@as(usize, 1), w.penalties());

    // Peer 3 was sent no claim: its probe is an ask like any other, which
    // for a chunk it says it holds is its fault, and is not written past
    // what it holds.
    w.holding(3, g, .singleton(1), false);
    w.want(3, .initProbe(g, .singleton(1)));
    try testing.expectEqual(@as(usize, 1), w.penalties());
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

test "a chunk that arrives answers a bounded number of standing requests at once, and the heartbeat the rest" {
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
    // The rest wait for the upkeep, which serves them within its budget.
    w.beat();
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
