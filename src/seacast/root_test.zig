//! The cases of the blueprint's `tests/limits.rs` that are of no one
//! module: what a peer sends, in any amount, stays within the node's
//! bounds. The others are with the module they test.

const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const support = @import("test_support.zig");
const World = support.LabWorld;
const allBits = support.allBits;
const group = support.group;
const labChunk = support.labChunk;
const types = @import("types.zig");
const GroupId = types.GroupId;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

test "a peer cannot overflow the tables" {
    var config = support.smallConfig();
    config.max_pending_groups = 8;
    config.capacities.max_wide_pairs = 64;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.n = 400;
    w.codec.k = 400;
    try w.linkAs(1, .declared);
    try w.link(2);
    const limit = config.max_pending_groups;

    // Grafts in both directions for thousands of families, and for
    // colours the type does not have. The one relation the type has is
    // kept; every other is answered no, and what is owed of the answers
    // is bounded by the link's queue.
    for (0..6000) |family| {
        var rpc: World.NodeType.Rpc = .{};
        for ([_]types.Colour{ 0, 1, 7 }) |colour| {
            try rpc.grafts.push(.{
                .object_type = object_type,
                .family = @intCast(family),
                .colour = colour,
                .direction = .both,
            });
        }
        _ = w.frame(2, &rpc);
        if (family % 1000 == 0) _ = w.take(2);
    }
    const per_link = w.policy.type_params.max_relations;
    try testing.expect(w.node.push_in.len() <= per_link and w.node.push_out.len() <= per_link);
    try testing.expect(w.node.push_in.len() <= 1 and w.node.push_out.len() <= 1);
    var related = w.node.push_in.keys();
    while (related.next()) |set| try testing.expect(set[1] == 0 and set[2] == 0);
    related = w.node.push_out.keys();
    while (related.next()) |set| try testing.expect(set[1] == 0 and set[2] == 0);
    try testing.expect(w.node.backoff.isEmpty() and w.node.grafted_in.isEmpty() and w.node.grafted_out.isEmpty());
    const flooded = w.node.sends.queue.get(2).?;
    try testing.expect(flooded.len() + flooded.owed_relations.len <= 2 * flooded.max_entries);
    try testing.expectEqual(@as(usize, 0), w.take(1).prunes.len);
    _ = w.take(2);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.node.accounts.assertSound();

    // Offers, holdings and asks of every index for hundreds of groups
    // nobody has a header for.
    const every = allBits(400);
    for (0..300) |at| {
        const tag: u8 = @intCast(at % 250);
        var rpc: World.NodeType.Rpc = .{};
        try rpc.haves.push(.initOffer(GroupId.init(object_type, @splat(tag), 1), every));
        try rpc.haves.push(.initHolding(GroupId.init(object_type, @splat(tag), 2), every, true, true));
        try rpc.wants.push(.initStanding(GroupId.init(object_type, @splat(tag), 3), every));
        // An offer of nothing keeps nothing.
        try rpc.haves.push(.initOffer(GroupId.init(object_type, @splat(tag), 4), .empty));
        _ = w.frame(1, &rpc);
        _ = w.take(1);
    }
    // Up to `limit` unknown groups from HAVEs and offers, and `limit`
    // from WANTs.
    try testing.expect(w.node.named.len() <= limit and w.node.wanted_groups.len() <= limit);
    try testing.expect(w.node.pairs.countOf(1) <= 2 * limit);
    try testing.expect(w.node.groups.len() <= 2 * limit);
    try testing.expectEqual(@as(usize, 0), w.node.groups.openCount());
    // Holders are counted for groups the node has open, and it has opened
    // none.
    try testing.expect(w.node.holders.isEmpty() and w.node.claims.isEmpty());
    try testing.expect(w.node.accounts.count(1, .standing) <= w.node.accounts.limit(.standing));
    try testing.expect(w.node.accounts.count(1, .asked) <= w.node.accounts.limit(.asked));
    try testing.expect(w.node.timers.len() <= w.node.timers.capacity());
    w.node.accounts.assertSound();

    // Junk chunks: every one fails level 1, each with an id of its own,
    // and none is kept in any way.
    for (0..1000) |at| {
        const of = GroupId.init(object_type, @splat(@intCast(at % 250)), @intCast(10 + at / 250));
        try testing.expect(!w.recv(2, labChunk(of, 400, 0)));
    }
    try testing.expect(w.node.seen_ids.isEmpty() and w.node.chunks.isEmpty());
    // Chunks of more groups than the node tracks.
    var kept: usize = 0;
    for (0..60) |at| {
        kept += @intFromBool(w.recv(2, labChunk(GroupId.init(object_type, @splat(@intCast(at)), 20), 0, 0)));
        _ = w.take(2);
        _ = w.take(1);
    }
    const max_groups = config.capacities.max_groups;
    try testing.expect(kept > 0 and kept <= max_groups);
    try testing.expectEqual(kept, w.node.chunks.len());
    try testing.expectEqual(kept, w.node.buffers_kept);
    try testing.expect(w.node.groups.openCount() <= max_groups);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    // And the node goes on: its upkeep runs to the end, and what the peer
    // had it keep goes with the connection.
    w.beat();
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try testing.expect(w.node.named.isEmpty() and w.node.wanted_groups.isEmpty() and w.node.standing.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.pairs.countOf(1));
    w.node.accounts.assertSound();
    w.node.auditBuffers();
}

test "on a link that has not joined the type, chunks and holdings are taken, offers and WANTs are not" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.connect(2);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    var rpc: World.NodeType.Rpc = .{};
    rpc.chunk = labChunk(g, 1, 0);
    try rpc.haves.push(.initOffer(g, allBits(8)));
    try rpc.haves.push(.initHolding(g, .singleton(4), true, false));
    try rpc.wants.push(.initPullAsk(.init(g, 0)));
    const result = w.frame(2, &rpc);
    try testing.expect(result.chunk_kept and !result.offered);
    try testing.expect(w.node.accepted(&g, 1));
    const held = w.node.pairs.peerHas(.{ 2, g }).?;
    try testing.expect(held.has(4) and held.claim_all);
    // A claim of the whole group makes no claimant of it.
    try testing.expect(!w.node.inSet(.{ .claims = g }, 2));
    try testing.expect(w.node.pairs.offered(.{ 2, g }) == null and w.node.reserved.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.take(2).chunks);
    w.node.auditBuffers();
}

test "a group of a type not joined is ignored" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    var other = group(1);
    other.type_id = 9;
    w.offer(1, other, allBits(8));
    try testing.expect(w.node.groups.get(&other) == null and w.node.reserved.isEmpty());
    w.offer(1, group(1), allBits(8));
    try testing.expectEqual(@as(usize, 8), w.node.reserved.len());
}

test "a tie on a group the domain never tells of expires" {
    var config = support.smallConfig();
    config.group_ttl = 4 * config.heartbeat;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    w.domain.installed = @splat(9);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 5)));
    try testing.expect(w.node.tiedToRoot(1, .init(g, 0)));
    try testing.expect(w.node.groups.get(&g) == null);
    for (0..7) |_| w.beat();
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expect(!w.node.tiedToRoot(1, .init(g, 0)));
    try testing.expect(w.node.pending.isEmpty() and w.node.buffers_kept == w.node.releases.len);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(1, .ties));
    w.node.auditBuffers();
}

test "the chunks that wait are counted once each, for the node that sent them" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    w.domain.installed = @splat(9);
    const ledger = w.node.accounts.ledger(.deferred);
    const waiting = labChunk(group(1), 0, 5);
    try testing.expect(w.recv(1, waiting));
    // The same chunk from another peer is not kept twice.
    try testing.expect(!w.recv(2, waiting));
    try testing.expectEqual(@as(usize, 1), ledger.count);
    try testing.expectEqual(@as(usize, 100), ledger.bytes);
    try w.node.endGroup(group(1), w.now);
    w.settle();
    try testing.expectEqual(@as(usize, 0), ledger.count + ledger.bytes);
    // Its place is free: another chunk of the second peer waits.
    try testing.expect(w.recv(2, labChunk(group(2), 0, 5)));
    try testing.expectEqual(@as(usize, 1), ledger.count);
    w.node.accounts.assertSound();
    w.node.auditBuffers();
}

test "a sample's wait on a connection that closed parks nobody, though another has its id" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.interest = .empty;
    w.policy.declared = true;
    try w.linkAs(1, .derived);
    const g = group(1);
    w.node.sample(g, .singleton(3), w.now, w.catalog());
    try testing.expect(w.asksOf(1, g).has(3));
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try w.linkAs(1, .derived);
    _ = w.advance(w.policy.type_params.sample_retry, 64);
    try testing.expect(!w.node.parked(1, &g, w.now));
    try testing.expectEqual(@as(usize, 0), w.penalties());
}

test "every peer that may push a group is told of a chunk of it, past a word of the bitmask" {
    var config = support.smallConfig();
    config.capacities.max_peers = 200;
    config.capacities.max_pairs = 200 * 4;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const peers: PeerId = 150;
    for (1..peers + 1) |peer| try w.link(peer);
    const g = group(1);
    for (2..peers + 1) |peer| _ = try w.node.push_in.insert(.{ peer, object_type, 0, 0 });
    try testing.expectEqual(@as(usize, 149), w.node.countOf(w.node.suppressionScope(&g, w.catalog())));
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    // A burst of them at once, and the rest by `advance`, which is due
    // for them now and not at the heartbeat.
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.nextDeadline());
    w.settle();
    try testing.expect(!w.node.promptDue());
    var told: usize = 0;
    for (1..peers + 1) |peer| told += @intFromBool(w.take(peer).held.has(0));
    try testing.expectEqual(@as(usize, 150), told);
}

test "what is asked of a slow link is its share of the coded set" {
    var config = support.smallConfig();
    config.capacities.fill_quorum = 1;
    config.link_adaptive = true;
    config.slow_ask_pct = 75;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.k = 4;
    try w.link(1);
    w.node.setLinkSlow(w.node.slots.stamp(1), true);
    const g = group(1);
    try testing.expect(w.recv(1, labChunk(g, 0, 0)));
    _ = w.take(1);
    w.offer(1, g, allBits(8));
    try testing.expectEqual(@as(u32, 5), w.asksOf(1, g).popcount());
    try testing.expect(w.node.held_groups.contains(g));
}

test "a chunk that is not stored is not counted" {
    var config = support.smallConfig();
    config.capacities.max_stored_chunks = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    for (0..3) |index| _ = w.recv(1, labChunk(g, @intCast(index), 0));
    const two: Bitmap = .allBits(2);
    try testing.expectEqual(@as(usize, 2), w.node.chunks.len());
    try testing.expect(w.node.groups.bits(&g, .received).?.eql(&two));
    try testing.expect(w.node.groups.bits(&g, .mine).?.eql(&two));
    try testing.expectEqual(@as(usize, 2), w.node.seen_ids.len());
    w.node.auditBuffers();
}

test "the ask records of the node are bounded" {
    var config = support.smallConfig();
    config.capacities.max_stored_chunks = 512;
    config.capacities.max_asks = 512;
    config.capacities.max_ask_peers = 16;
    config.capacities.max_wide_pairs = 8;
    // One node may fill the table: the node's bound is what binds, not a
    // node's share of it.
    config.capacities.fill_quorum = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.n = 300;
    w.codec.k = 300;
    try w.link(1);
    try w.link(2);
    for (1..3) |peer| w.offer(peer, group(@intCast(peer)), allBits(300));
    try testing.expectEqual(@as(usize, 16), w.node.tried.len());
    try testing.expectEqual(@as(usize, 16), w.node.reserved.len());
    try testing.expectEqual(@as(usize, 16), w.node.retry_armed.len());
    // The asks that could not be recorded were not made: their groups are
    // the next heartbeat's.
    const asked = w.asksOf(1, group(1)).popcount() + w.asksOf(2, group(2)).popcount();
    try testing.expectEqual(@as(u32, 16), asked);
    try testing.expect(w.node.promises.len() <= 16);
    try testing.expect(w.node.held_groups.len() > 0);
    try testing.expectEqual(@as(usize, 0), w.penalties());
    w.node.accounts.assertSound();
}
