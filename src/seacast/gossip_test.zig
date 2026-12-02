const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const state = @import("state.zig");
const support = @import("test_support.zig");
const World = support.RichWorld;
const Node = World.NodeType;
const chunkOf = support.chunkOf;
const group = support.group;
const types = @import("types.zig");
const Ask = types.Ask;
const GroupId = types.GroupId;
const NodeConfig = types.NodeConfig;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

fn roomy(max_peers: usize) NodeConfig {
    var config = support.smallConfig();
    config.capacities.max_peers = max_peers;
    config.capacities.max_pairs = max_peers * 16;
    config.capacities.max_owed_pairs = max_peers * 8;
    config.capacities.max_relation_keys = 64;
    config.capacities.max_queue_entries_per_peer = 64;
    return config;
}

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

/// A chunk held and kept for the heartbeat's gossip, pushed to nobody.
fn gossiped(w: *World, g: GroupId, index: u32) !void {
    try w.store(g, index, 10);
    w.node.forward(&chunkOf(g, index, 10), null, &.{.{ g, index }}, w.now, w.catalog());
}

fn offeredTo(w: *World, from: PeerId, to: PeerId) usize {
    var told: usize = 0;
    for (from..to + 1) |peer| told += @intFromBool(w.take(peer).offers > 0);
    return told;
}

/// A heartbeat, and its paced gossip to the last peer.
fn beatPaced(w: *World) void {
    w.beat();
    for (0..w.node.pace_queue.len) |_| _ = w.advance(w.node.config.heartbeat / 16, 1 << 20);
}

test "the heartbeat's gossip goes to its share of the links outside the relations" {
    var config = roomy(16);
    config.d_lazy = 3;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 12);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.push_out.insert(.{ 2, object_type, 0, 0 });
    try w.connect(13);
    try gossiped(&w, group(1), 0);
    _ = w.take(2);

    // `D_LAZY` of the ten links in no relation: more than the factor's
    // quarter. The chunk is gossiped for three heartbeats.
    for (0..3) |_| {
        beatPaced(&w);
        try testing.expectEqual(@as(usize, 3), offeredTo(&w, 3, 12));
        try testing.expectEqual(@as(usize, 0), offeredTo(&w, 1, 2) + offeredTo(&w, 13, 13));
    }
    beatPaced(&w);
    try testing.expectEqual(@as(usize, 0), offeredTo(&w, 1, 13));

    // The factor's share where that is more.
    w.node.config.d_lazy = 1;
    w.node.config.gossip_factor_percent = 50;
    try gossiped(&w, group(2), 0);
    _ = w.take(2);
    beatPaced(&w);
    try testing.expectEqual(@as(usize, 5), offeredTo(&w, 3, 12));
    try testing.expect(w.node.pace_queue.isEmpty() and w.node.pace_timer == null);
}

test "the gossip is drawn from every link, past a word of the bitmask" {
    var w = try World.init(gpa, roomy(200));
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 150);
    try gossiped(&w, group(1), 0);
    w.beat();
    const share = 150 * @as(usize, w.node.config.gossip_factor_percent) / 100;
    try testing.expectEqual(share, w.node.pace_queue.len);
    var beyond: usize = 0;
    for (0..share) |at| beyond += @intFromBool(w.node.pace_queue.get(at).?.peer.peerId() >= 64);
    try testing.expect(beyond > 0);
}

test "paced gossip leaves one peer a tick" {
    var config = roomy(16);
    config.d_lazy = 3;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 12);
    try gossiped(&w, group(1), 0);
    w.beat();
    try testing.expectEqual(@as(usize, 3), w.node.pace_queue.len);
    try testing.expect(w.node.pace_timer != null);
    try testing.expectEqual(@as(usize, 0), offeredTo(&w, 1, 12));
    const tick = w.node.config.heartbeat / 16;
    // One whose connection has closed is not told: the others are, a
    // tick each.
    const closed = w.node.slots.resolve(w.node.pace_queue.get(1).?.peer).?;
    w.node.disconnectPeer(w.node.slots.stamp(closed), w.now);
    _ = w.advance(tick, 1 << 20);
    try testing.expectEqual(@as(usize, 1), offeredTo(&w, 1, 12));
    try testing.expect(w.node.pace_timer != null);
    _ = w.advance(tick, 1 << 20);
    try testing.expectEqual(@as(usize, 1), offeredTo(&w, 1, 12));
    try testing.expect(w.node.pace_queue.isEmpty() and w.node.pace_timer == null);

    // Gossip a heartbeat old is not sent.
    const beat = w.node.upkeep.beat;
    try testing.expect(!w.node.gossip_batches.buf[beat % w.node.gossip_batches.len].isEmpty());
    const stamp = w.node.slots.stamp(1);
    try w.node.pace_queue.pushBack(.{ .peer = stamp, .beat = beat, .at = w.now - w.node.config.heartbeat });
    w.node.onPaceTick(w.now, w.catalog());
    try testing.expect(w.node.pace_queue.isEmpty() and w.node.pace_timer == null);
    try testing.expectEqual(@as(usize, 0), offeredTo(&w, 1, 12));
}

test "only the types that are gossiped are, and no group that has ended" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const items = [_]state.GroupBitmap{
        .{ .group = group(1), .bits = .singleton(0) },
        .{ .group = group(2), .bits = .singleton(1) },
        .{ .group = GroupId.init(9, @splat(1), 0), .bits = .singleton(0) },
    };
    try w.node.retireGroup(group(2), w.now + 100);
    w.node.sendGossip(1, &items, w.catalog());
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 1), sent.offers);
    try testing.expect(sent.offered.eql(&Bitmap.singleton(0)));
    w.policy.type_params.announce_extra = .none;
    w.node.sendGossip(1, &items, w.catalog());
    try testing.expect(w.next(1) == .empty);
}

test "upkeep runs within the budget, a family and colour of a type at a time" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.joined = &.{ 0, 1 };
    w.policy.type_params.m = 2;
    w.policy.known_families = &.{ 0, 3 };
    w.policy.duty_families = &.{ 0, 3 };
    try linkAll(&w, 3);
    for (1..4) |peer| {
        try w.join(peer, w.policy.ourJoin(1));
        try testing.expect(w.node.isLinked(peer, 1));
    }
    w.node.start(w.now);
    try testing.expect(!w.advance(0, 1 << 20).upkeep);

    // The heartbeat's timer takes the one unit: the pass has begun, and
    // nothing of it has run.
    const fired = w.advance(w.node.config.heartbeat, 1);
    try testing.expectEqual(@as(u32, 1), fired.fired);
    try testing.expect(fired.upkeep);
    try testing.expectEqual(@as(u32, 1), w.node.upkeep.beat);
    try testing.expect(w.node.grafted_in.isEmpty());
    try testing.expect(w.advance(0, 0).upkeep);

    var steps: usize = 0;
    var partly = false;
    for (0..100_000) |_| {
        steps += 1;
        const more = w.advance(0, 1);
        const made = w.node.grafted_in.len();
        partly = partly or (made > 0 and made < 24 and more.upkeep);
        if (!more.upkeep) break;
    }
    try testing.expect(steps > 16);
    try testing.expect(partly);
    // Two types, two families, two colours, three links: each way.
    try testing.expectEqual(@as(usize, 24), w.node.grafted_in.len());
    try testing.expectEqual(@as(usize, 24), w.node.grafted_out.len());
    for ([_]types.TypeId{ 0, 1 }) |t| {
        for ([_]types.FamilyId{ 0, 3 }) |fam| {
            for (0..2) |colour| try testing.expect(w.node.grafted_in.contains(.{ 3, t, fam, @intCast(colour) }));
        }
    }

    // A heartbeat that fires while a pass runs is followed by another
    // pass, and no more than one.
    _ = w.advance(w.node.config.heartbeat, 1);
    _ = w.advance(w.node.config.heartbeat, 1);
    _ = w.advance(w.node.config.heartbeat, 1);
    try testing.expectEqual(@as(u32, 2), w.node.upkeep.beat);
    try testing.expect(w.node.upkeep.due);
    w.settle();
    try testing.expectEqual(@as(u32, 3), w.node.upkeep.beat);
    try testing.expect(!w.node.upkeep.active and !w.node.upkeep.due);
}

test "what a peer may send in a heartbeat starts again at the next" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    for (1..3) |peer| {
        const account = w.node.accounts.at(w.node.accounts.bound(peer).?);
        account.ihave_frames = 500;
        account.ihave_asked = 5000;
        account.unwanted_now = 7;
        account.served_now = 9;
    }
    try testing.expect(w.node.overIhaveLimits(1));
    w.beat();
    for (1..3) |peer| {
        const account = w.node.accounts.at(w.node.accounts.bound(peer).?);
        try testing.expectEqual(@as(u32, 0), account.ihave_frames + account.ihave_asked);
        try testing.expectEqual(@as(u32, 0), account.unwanted_now + account.served_now);
    }
    try testing.expect(!w.node.overIhaveLimits(1));
}

test "a holding, a push and an offer of a pair lapse" {
    var config = roomy(16);
    config.have_ttl = 2;
    config.push_ttl = 3;
    config.offer_ttl = 2 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    const g = group(1);
    try w.open(g);
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .fromIndices(&.{ 0, 5 }), .ttl = config.have_ttl });
    try w.node.holders.insert(.{ g, 0 }, 1);
    try w.node.holders.insert(.{ g, 5 }, 1);
    try w.node.holders.insert(.{ g, 5 }, 2);
    w.node.notePush(1, g, 3, w.now, w.catalog());
    try w.node.pairs.setOffered(.{ 2, g }, .singleton(4));
    try w.node.pairs.setOfferAt(.{ 2, g }, w.now);

    w.beat();
    try testing.expect(w.node.pairs.peerHas(.{ 1, g }) != null);
    try testing.expectEqual(@as(usize, 2), w.node.holderCount(&g, 5));
    w.beat();
    // The peer leaves the holders of what it claimed.
    try testing.expect(w.node.pairs.peerHas(.{ 1, g }) == null);
    try testing.expectEqual(@as(usize, 0), w.node.holderCount(&g, 0));
    try testing.expectEqual(@as(usize, 1), w.node.holderCount(&g, 5));
    try testing.expect(w.node.pairs.pushed(.{ 1, g }) != null);
    try testing.expect(w.node.pairs.offered(.{ 2, g }) != null);
    w.beat();
    try testing.expect(w.node.pairs.pushed(.{ 1, g }) == null);
    try testing.expect(w.node.pairs.offered(.{ 2, g }) == null);
    try testing.expect(w.node.pairs.isEmpty());
}

test "the groups a peer named, and its places for unknown groups it wants, lapse" {
    var config = roomy(16);
    config.group_ttl = 3 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    const g = group(1);
    try testing.expect(w.node.admitGroup(1, &g));
    try testing.expect(w.node.admitGroup(2, &g));
    try testing.expect(w.node.admitWantGroup(1, &g, w.now));
    try w.node.addStanding(g, 2, 1);
    try w.node.addStanding(g, 2, 2);
    try w.node.addRoutedStanding(g, 2, 1);
    try w.node.pairs.setWantP(.{ 1, g }, .singleton(2));

    w.beat();
    w.beat();
    // Naming the group again keeps its place.
    try testing.expect(w.node.admitGroup(2, &g));
    try testing.expectEqual(@as(usize, 2), w.node.named.len());
    try testing.expectEqual(@as(usize, 1), w.node.wanted_groups.len());
    w.beat();
    try testing.expectEqual(@as(usize, 1), w.node.named.len());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .named));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .named));
    // The place goes with the asker's standing requests, route marks and
    // interest bits for the group, and no other peer's.
    try testing.expect(w.node.wanted_groups.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .wanted));
    try testing.expect(w.node.pairs.wantP(.{ 1, g }) == null);
    try testing.expect(!w.node.standing.contains(.{ g, 2 }, 1) and w.node.standing.contains(.{ g, 2 }, 2));
    try testing.expect(w.node.routed_standing.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .standing) + w.node.accounts.count(1, .routed_standing));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(2, .standing));
    for (0..3) |_| w.beat();
    try testing.expect(w.node.named.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .named));
}

test "tries, asks, sample asks, parks and backoffs lapse at their times" {
    var config = roomy(16);
    config.offer_ttl = 2 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 1);
    const g = group(1);
    try w.open(g);
    const ask: Ask = .init(g, 2);
    try w.node.tried.insert(&w.node.accounts, ask, 1, w.now);
    try w.node.asked_parked.insert(.{ g, 2 }, 1);
    try w.node.reserveAsk(ask, 1, 100, w.now + w.node.config.scaledIwantWindow());
    try testing.expectEqual(@as(u16, 1), w.node.groups.get(&g).?.asks_open);
    _ = try w.node.sampled_from.put(.{ g, 1 }, w.now + config.heartbeat);
    _ = try w.node.sampled_from.put(.{ g, 2 }, w.now + 10 * config.heartbeat);
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(1), g }, .{ .state = .parked, .until = w.now + config.heartbeat }));
    _ = try w.node.backoff.put(.{ 1, object_type, 0, 0, true }, w.now + config.heartbeat);
    _ = try w.node.backoff.put(.{ 1, object_type, 0, 0, false }, w.now + 10 * config.heartbeat);

    w.beat();
    // An ask that waits unwritten lives its window, which a heartbeat is
    // past.
    try testing.expect(w.node.reserved.isEmpty());
    try testing.expectEqual(@as(u16, 0), w.node.groups.get(&g).?.asks_open);
    try testing.expectEqual(@as(usize, 1), w.node.sampled_from.len());
    try testing.expect(w.node.kept_parks.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.backoff.len());
    try testing.expect(w.node.tried.contains(ask, 1));
    w.beat();
    w.beat();
    // A try lives as long as an offer does, and `asked_parked` with it.
    try testing.expect(w.node.tried.isEmpty());
    try testing.expect(w.node.asked_parked.isEmpty());
}

test "an unwanted id lapses, and a peer holds its share of them at most" {
    var config = roomy(16);
    config.have_ttl = 2;
    config.max_unwanted_ids = 3;
    config.capacities.max_seen_ids = 64;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    const g = group(1);
    try w.open(g);
    // Three a heartbeat, and four held: a sixteenth of the table.
    for (0..3) |index| try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, @intCast(index))));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 3)));
    w.beat();
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 3)));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 4)));
    try testing.expectEqual(@as(u32, 4), w.node.accounts.count(1, .unwanted));
    // Another peer's are its own.
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(2), support.chunkId(g, 4)));
    try testing.expectEqual(@as(usize, 5), w.node.unwanted.len());

    w.beat();
    try testing.expectEqual(@as(usize, 2), w.node.unwanted.len());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .unwanted));
    // Said again, an id is kept on.
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 3)));
    w.beat();
    try testing.expectEqual(@as(usize, 1), w.node.unwanted.len());
    try testing.expect(w.node.unwanted.containsKey(.{ 1, support.chunkId(g, 3) }));
    w.beat();
    try testing.expect(w.node.unwanted.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .unwanted));

    // What is left when the connection closes goes with it.
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(2), support.chunkId(g, 5)));
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
    w.settle();
    try testing.expect(w.node.unwanted.isEmpty());
    try testing.expect(w.node.popPenalty() == null);
}

test "a duty left without a timer is armed again at the heartbeat" {
    var config = roomy(16);
    config.capacities.max_timers = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    const g = group(1);
    try w.open(g);
    // The heartbeat has its own slot, whatever the timers hold.
    w.node.start(w.now);
    try testing.expect(w.node.heartbeat_timer != null);
    // The timers have no room: the duty has its time and no timer.
    const filler = try w.node.timers.arm(w.now + types.seconds(100), .pace_tick);
    try testing.expectError(error.Full, w.node.arm(g, w.now + types.seconds(5), w.now));
    const record = w.node.groups.get(&g).?;
    try testing.expect(record.reconsider_at != null and record.reconsider_timer == null);
    w.beat();
    try testing.expect(record.reconsider_timer == null);
    try testing.expect(w.node.timers.cancel(filler));
    w.beat();
    try testing.expect(w.node.timers.isArmed(record.reconsider_timer.?));
    try testing.expectEqual(record.reconsider_at.?, w.node.timers.deadlineOf(record.reconsider_timer.?).?);
}

fn graftIn(w: *World, peer: PeerId, colour: types.Colour) void {
    var rpc: Node.Rpc = .{};
    rpc.grafts.push(.{ .colour = colour, .direction = .in }) catch unreachable;
    _ = w.node.onFrame(w.node.slots.stamp(peer), &rpc, w.now, w.catalog());
}

fn pruneIn(w: *World, peer: PeerId, colour: types.Colour) void {
    var rpc: Node.Rpc = .{};
    rpc.prunes.push(.{ .colour = colour, .direction = .in }) catch unreachable;
    _ = w.node.onFrame(w.node.slots.stamp(peer), &rpc, w.now, w.catalog());
}

test "a peer that enters a relation is told what we hold at the next upkeep, once" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.m = 2;
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    w.policy.known_families = &.{ 0, 3 };
    w.policy.duty_families = &.{ 0, 3 };
    try linkAll(&w, 3);
    for (0..4) |index| {
        try w.store(group(1), @intCast(index), 10);
        try w.store(group(2), @intCast(index), 10);
        try w.store(support.groupOf(3, 3), @intCast(index), 10);
        try w.store(group(4), @intCast(index), 10);
    }
    w.node.groups.getMut(&group(4)).?.state = .invalid;
    try w.node.pairs.setPeerHas(.{ 1, group(2) }, .{ .bits = .singleton(0), .ttl = 3 });

    // Grafted again and again, the groups are walked no sooner and no
    // more often: the peer is told once, by the upkeep.
    for (0..10) |_| {
        graftIn(&w, 1, 0);
        pruneIn(&w, 1, 0);
    }
    graftIn(&w, 1, 0);
    graftIn(&w, 2, 1);
    pruneIn(&w, 2, 1);
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.outPushees(object_type, 0, 0)));
    for (1..4) |peer| try testing.expectEqual(@as(usize, 0), w.take(peer).offers);

    w.beat();
    // The relation's colour of the family's groups, but what the peer
    // holds: nothing of another family, or of a group that was dropped.
    const told = w.take(1);
    try testing.expectEqual(@as(usize, 2), told.offers);
    try testing.expect(told.offered.eql(&Bitmap.fromIndices(&.{ 0, 2 })));
    try testing.expectEqual(@as(usize, 0), w.take(2).offers + w.take(3).offers);
    try testing.expect(w.node.joins_pending.isEmpty() and w.node.joins_announcing.isEmpty());
    w.beat();
    for (1..4) |peer| try testing.expectEqual(@as(usize, 0), w.take(peer).offers);
    try testing.expect(w.node.popPenalty() == null);
}

test "a tie on a group never told of is dropped once its sender names it no more" {
    var config = roomy(16);
    config.group_ttl = 2 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 1);
    const stale = group(1);
    const known = group(2);
    try w.open(known);
    for ([_]GroupId{ stale, known }) |g| {
        try testing.expect(w.node.admitGroup(1, &g));
        w.node.tie(1, g, 1, null);
    }
    w.beat();
    try testing.expectEqual(@as(usize, 2), w.node.tied.len());
    for (0..2) |_| {
        w.node.groups.getMut(&known).?.last_activity = w.now;
        w.beat();
    }
    // A tie on a group with state goes at the group's expiry.
    try testing.expect(!w.node.tied.containsKey(.{ 1, stale, null }) and w.node.tied.containsKey(.{ 1, known, null }));
    try testing.expect(!w.node.tiedToRoot(1, .init(stale, 1)) and w.node.tiedToRoot(1, .init(known, 1)));
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .ties));
}

test "asks held back are taken up at the heartbeat, as many as waited" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 1);
    for (0..40) |index| _ = try w.node.held_back.put(.{ group(1), @intCast(index) }, .init(group(1), @intCast(index)));
    for (0..12) |tag| _ = try w.node.held_groups.insert(group(@intCast(tag)));
    w.node.start(w.now);
    _ = w.advance(w.node.config.heartbeat, 20);
    try testing.expect(w.node.upkeep.active);
    try testing.expect(w.node.held_back.len() > 0);
    w.settle();
    try testing.expect(w.node.held_back.isEmpty() and w.node.held_groups.isEmpty());
}

test "what lapses is counted once, in passes of any size, while tables are cleared beside it" {
    var config = roomy(16);
    config.group_ttl = config.heartbeat;
    config.have_ttl = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 7);
    for (1..7) |peer| {
        for (1..9) |tag| {
            const g = group(@intCast(tag));
            try testing.expect(w.node.admitGroup(peer, &g));
            try testing.expect(w.node.admitWantGroup(peer, &g, w.now));
            try w.node.pairs.setPeerHas(.{ peer, g }, .{ .bits = .singleton(1), .ttl = 1 });
        }
        try testing.expectEqual(@as(u32, 8), w.node.accounts.count(peer, .named));
    }
    w.node.start(w.now);
    w.node.disconnectPeer(w.node.slots.stamp(7), w.now);
    var more = w.advance(config.heartbeat, 1);
    try testing.expect(more.upkeep and more.reclaiming);
    var steps: usize = 0;
    for (0..100_000) |_| {
        if (!more.upkeep and !more.reclaiming) break;
        // Entries come and go while the passes run.
        if (steps == 40) try testing.expect(w.node.admitGroup(1, &group(1)));
        if (steps == 41) w.node.disconnectPeer(w.node.slots.stamp(6), w.now);
        more = w.advance(0, 2);
        steps += 1;
    }
    try testing.expect(steps > 50);
    try testing.expect(w.node.peerFree(6) and w.node.peerFree(7));
    try testing.expect(w.node.wanted_groups.isEmpty());
    try testing.expect(w.node.pairs.isEmpty());
    for (1..6) |peer| {
        try testing.expectEqual(w.node.named.len() * @intFromBool(peer == 1), w.node.accounts.count(peer, .named));
        try testing.expectEqual(@as(u32, 0), w.node.accounts.count(peer, .wanted));
    }
    try testing.expect(w.node.named.len() <= 1);
}

test "a paced send names its pass's gossip, and is dropped once the batch is another pass's" {
    var config = roomy(16);
    config.d_lazy = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 6);
    try gossiped(&w, group(1), 0);
    w.beat();
    try testing.expectEqual(@as(usize, 2), w.node.pace_queue.len);
    const beat = w.node.upkeep.beat;
    const at = beat % w.node.gossip_batches.len;
    try testing.expectEqual(beat, w.node.pace_queue.get(0).?.beat);
    try testing.expectEqual(beat, w.node.gossip_beats[at]);
    try testing.expectEqual(@as(usize, 1), w.node.gossip_batches.buf[at].len);
    // The third pass after takes the batch's place: what still waits of
    // the first is not sent as the later one's.
    w.node.gossip_beats[at] = beat + 3;
    _ = w.advance(config.heartbeat / 16, 1 << 20);
    _ = w.advance(config.heartbeat / 16, 1 << 20);
    try testing.expect(w.node.pace_queue.isEmpty());
    try testing.expectEqual(@as(usize, 0), offeredTo(&w, 1, 6));
}

test "a peer that enters a relation is told what we hold by an advance that is due at once" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    for (0..4) |index| try w.store(group(1), @intCast(index), 10);
    try testing.expect(w.node.nextDeadline() == null);
    graftIn(&w, 1, 0);
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
    // No heartbeat: the node has not been started.
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    var steps: usize = 0;
    for (0..1000) |_| {
        if (!w.node.promptDue()) break;
        _ = w.advance(0, 1);
        steps += 1;
    }
    try testing.expect(steps > 1 and !w.node.promptDue());
    const told = w.take(1);
    try testing.expectEqual(@as(usize, 1), told.offers);
    try testing.expect(told.offered.eql(&Bitmap.allBits(4)));
    try testing.expect(w.node.joins_pending.isEmpty() and w.node.joins_announcing.isEmpty());
    try testing.expect(w.node.nextDeadline() == null);
}

test "a peer a join table had no room for is on record with itself, and told what we hold a heartbeat on" {
    var config = roomy(16);
    config.capacities.max_relation_keys = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    w.node.start(w.now);
    for (0..4) |index| try w.store(group(1), @intCast(index), 10);
    // The table of the peers to tell is full of another relation's.
    try w.node.joins_pending.insert(.{ object_type, 7, 0 }, 2);
    graftIn(&w, 1, 0);
    try testing.expect(!w.node.joins_pending.contains(.{ object_type, 0, 0 }, 1));
    try testing.expect(w.node.slots.get(1).?.joins_dirty and w.node.joins_dirty);
    w.settle();
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
    try testing.expect(w.node.slots.get(1).?.joins_dirty and !w.node.promptDue());

    // The heartbeat has the relations looked through for it. With the
    // table full when they are, it stays on record for the heartbeat
    // after.
    try w.node.joins_pending.insert(.{ object_type, 7, 0 }, 2);
    w.node.joins_rescan = true;
    w.settle();
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
    try testing.expect(w.node.slots.get(1).?.joins_dirty and w.node.joins_dirty and !w.node.joins_rescan);
    w.beat();
    const told = w.take(1);
    try testing.expectEqual(@as(usize, 1), told.offers);
    try testing.expect(told.offered.eql(&Bitmap.allBits(4)));
    try testing.expect(!w.node.slots.get(1).?.joins_dirty and !w.node.joins_dirty and !w.node.joins_rescan);
    w.beat();
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
}

test "a peer that enters a relation with no room for all it is told is told the rest once its writer has room" {
    var config = roomy(16);
    config.capacities.max_queue_entries_per_peer = 4;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.type_params.d_out = 0;
    w.policy.type_params.f_lo = 0;
    try linkAll(&w, 2);
    const share = w.node.sends.owed.share;
    const groups = share + 2;
    for (0..groups) |tag| try w.store(group(@intCast(1 + tag)), 0, 10);
    for (0..64) |tag| {
        const holding: @import("message.zig").Have = .initHolding(group(@intCast(100 + tag)), .singleton(1), false, false);
        if (!w.node.enqueue(1, .fromHave(holding), false)) break;
    }
    graftIn(&w, 1, 0);
    for (0..1000) |_| {
        if (!w.node.promptDue()) break;
        _ = w.advance(0, 4);
    }
    // The queue is full and the peer is owed its share of groups: the
    // rest is kept for it, and nothing is due while it has no room.
    try testing.expect(!w.node.promptDue());
    try testing.expectEqual(share, w.node.sends.owed.count(1));
    try testing.expect(w.node.joins_unserved.contains(.{ object_type, 0, 0 }, 1));
    try testing.expectEqual(share, w.take(1).offers);
    // Its writer took everything: `advance` is due at once, and offers
    // what was not offered, and that alone.
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    var steps: usize = 0;
    for (0..1000) |_| {
        if (!w.node.promptDue()) break;
        _ = w.advance(0, 1);
        steps += 1;
    }
    try testing.expect(steps > 1 and !w.node.promptDue());
    try testing.expectEqual(@as(usize, 2), w.take(1).offers);
    try testing.expect(w.node.joins_unserved.isEmpty() and w.node.joins_pending.isEmpty());
    try testing.expect(!w.node.slots.get(1).?.joins_retold and !w.node.slots.get(1).?.joins_unserved);
    try testing.expect(w.node.nextDeadline() == null);
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
}
