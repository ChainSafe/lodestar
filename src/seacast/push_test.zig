const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const push = @import("push.zig");
const support = @import("test_support.zig");
const World = support.RichWorld;
const Chunk = support.Chunk;
const chunkOf = support.chunkOf;
const group = support.group;
const types = @import("types.zig");
const GroupId = types.GroupId;
const NodeConfig = types.NodeConfig;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

/// Tables for `max_peers` peers and a few dozen groups.
fn roomy(max_peers: usize) NodeConfig {
    var config = support.smallConfig();
    config.capacities.max_peers = max_peers;
    config.capacities.max_groups = 64;
    config.capacities.max_pairs = max_peers * 64;
    config.capacities.max_owed_pairs = max_peers * 8;
    config.capacities.max_stored_chunks = 512;
    config.capacities.max_seen_ids = 512;
    config.capacities.max_sent = 2048;
    return config;
}

fn linkAll(w: *World, peers: PeerId) !void {
    for (1..peers + 1) |peer| try w.link(peer);
}

/// Puts `peer` in the relation we push family 0 in.
fn relate(w: *World, peer: PeerId) !void {
    _ = try w.node.push_out.insert(.{ peer, object_type, 0, 0 });
}

/// Stores chunk `index` of `g` and forwards it as `from` had sent it.
fn forwardChunk(w: *World, g: GroupId, index: u32, from: ?PeerId) !void {
    try w.store(g, index, 10);
    w.node.forward(&chunkOf(g, index, 10), from, &.{.{ g, index }}, w.now, w.catalog());
}

fn shardsOf(g: GroupId, comptime n: u32) [n]Chunk {
    var shards: [n]Chunk = undefined;
    for (&shards, 0..) |*shard, index| shard.* = chunkOf(g, @intCast(index), 10);
    return shards;
}

fn publish(w: *World, g: GroupId, comptime n: u32) !void {
    w.codec.n = n;
    w.codec.k = n;
    const shards = shardsOf(g, n);
    try w.node.publish(g, .{ .n = n, .k = n }, &shards, w.now, w.catalog());
}

test "a forwarded chunk goes to every peer of its relation, as a push or an offer" {
    for ([_]usize{ std.math.maxInt(usize), 2 }) |offer_peers| {
        var config = roomy(16);
        config.offer_peers = offer_peers;
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        w.codec.k = 4;
        try linkAll(&w, 12);
        for (1..13) |peer| try relate(&w, peer);
        const g = group(1);
        try forwardChunk(&w, g, 0, 1);
        var pushed: usize = 0;
        var offered: usize = 0;
        for (2..13) |peer| {
            const sent = w.take(peer);
            pushed += sent.chunks;
            offered += sent.offers;
            try testing.expect(sent.chunks + sent.offers <= 1);
            // A push is noted, an offer is not.
            try testing.expectEqual(sent.chunks == 1, w.node.pairs.pushedBits(.{ peer, g }).has(0));
        }
        // The sender is neither pushed nor offered what it sent.
        const back = w.take(1);
        try testing.expectEqual(@as(usize, 0), back.chunks + back.offers);
        try testing.expectEqual(w.node.config.rNode(), pushed);
        try testing.expectEqual(@min(offer_peers, 11 - pushed), offered);
        // Kept for the heartbeat's gossip.
        try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());

        // The peers that hold a chunk count against its budget.
        try w.node.pairs.setPeerHas(.{ 2, g }, .{ .bits = .singleton(1), .ttl = 3 });
        try w.node.pairs.setPeerHas(.{ 3, g }, .{ .bits = .singleton(1), .ttl = 3 });
        try forwardChunk(&w, g, 1, null);
        pushed = 0;
        for (1..13) |peer| {
            const sent = w.take(peer);
            pushed += sent.chunks;
            if (peer == 2 or peer == 3) try testing.expectEqual(@as(usize, 0), sent.chunks + sent.offers);
        }
        try testing.expectEqual(@as(usize, 0), pushed);
    }
}

test "a set of peers is not cut at a word of its bitmask" {
    var w = try World.init(gpa, roomy(200));
    defer w.deinit(gpa);
    const peers: PeerId = 150;
    try linkAll(&w, peers);
    try testing.expectEqual(@as(usize, 150), w.node.countOf(w.node.links(object_type)));
    const g = group(1);
    for (1..peers + 1) |peer| try relate(&w, peer);
    for (2..peers + 1) |peer| _ = try w.node.push_in.insert(.{ peer, object_type, 0, 0 });
    try testing.expectEqual(@as(usize, 149), w.node.countOf(w.node.suppressionScope(&g, w.catalog())));

    try forwardChunk(&w, g, 0, 1);
    var pushed: usize = 0;
    var offered: usize = 0;
    for (2..peers + 1) |peer| {
        const sent = w.take(peer);
        pushed += sent.chunks;
        offered += sent.offers;
    }
    try testing.expect(pushed <= w.node.config.rNode());
    try testing.expectEqual(@as(usize, 149), pushed + offered);
}

test "a chunk is not forwarded for a group that has ended, was dropped, or the node has no duty for" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    for (1..5) |peer| try relate(&w, peer);
    const ended = group(1);
    try w.store(ended, 0, 10);
    try w.node.retireGroup(ended, w.now + 100);
    w.node.forward(&chunkOf(ended, 0, 10), null, &.{.{ ended, 0 }}, w.now, w.catalog());
    const dropped = group(2);
    try w.store(dropped, 0, 10);
    w.node.groups.getMut(&dropped).?.state = .invalid;
    w.node.forward(&chunkOf(dropped, 0, 10), null, &.{.{ dropped, 0 }}, w.now, w.catalog());
    w.policy.join.duty = .none;
    try forwardChunk(&w, group(3), 0, null);
    for (1..5) |peer| {
        const sent = w.take(peer);
        try testing.expectEqual(@as(usize, 0), sent.chunks + sent.offers);
    }
    // Only an axis that was stored is gossiped: the chunk's own.
    try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());
    w.policy.join.duty = .forward;
    try w.store(group(4), 2, 10);
    w.node.forward(&chunkOf(group(5), 2, 10), null, &.{.{ group(4), 2 }}, w.now, w.catalog());
    try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());
    var pushed: usize = 0;
    for (1..5) |peer| pushed += w.take(peer).chunks;
    try testing.expectEqual(w.node.config.rNode(), pushed);

    // A type that is not pushed is offered.
    w.policy.type_params.eager = false;
    try forwardChunk(&w, group(6), 0, null);
    for (1..5) |peer| {
        const sent = w.take(peer);
        try testing.expectEqual(@as(usize, 0), sent.chunks);
        try testing.expectEqual(@as(usize, 1), sent.offers);
    }
}

fn adaptive(peers: PeerId, k: u32) !World {
    var config = roomy(16);
    config.link_adaptive = true;
    var w = try World.init(gpa, config);
    errdefer w.deinit(gpa);
    w.codec.k = k;
    try linkAll(&w, peers);
    for (1..peers + 1) |peer| {
        try relate(&w, peer);
        w.node.setLinkSlow(w.node.slots.stamp(peer), peer >= 6);
    }
    return w;
}

test "a slow link is not pushed to while fast ones fill the budget" {
    var w = try adaptive(9, 4);
    defer w.deinit(gpa);
    for (1..33) |tag| {
        try forwardChunk(&w, group(@intCast(tag)), 0, 1);
        for (2..10) |peer| {
            const pushed = w.take(peer).chunks;
            // More of the fast than the push degree alone takes.
            try testing.expectEqual(@as(usize, if (peer >= 6) 0 else 1), pushed);
        }
    }
}

test "pushes go to fast links, and a slow one is pushed and offered no more than it lacks to decode" {
    var w = try adaptive(9, 4);
    defer w.deinit(gpa);
    const g = group(1);
    var pushed: [10]usize = @splat(0);
    var offered: [10]usize = @splat(0);
    for (0..8) |index| {
        try forwardChunk(&w, g, @intCast(index), 1);
        for (2..10) |peer| {
            const sent = w.take(peer);
            pushed[peer] += sent.chunks;
            offered[peer] += sent.offered.popcount();
        }
    }
    for (2..10) |peer| {
        if (peer < 6) {
            try testing.expect(pushed[peer] >= 2);
        } else {
            try testing.expect(pushed[peer] + offered[peer] <= 4);
        }
    }
}

fn pushedToSlow(slow_push_pct: u8) ![5]usize {
    var config = roomy(16);
    config.link_adaptive = true;
    config.r = 3;
    config.slow_push_pct = slow_push_pct;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.codec.k = 4;
    try linkAll(&w, 4);
    for (1..5) |peer| {
        try relate(&w, peer);
        w.node.setLinkSlow(w.node.slots.stamp(peer), true);
    }
    var pushed: [5]usize = @splat(0);
    for (0..8) |index| {
        try forwardChunk(&w, group(1), @intCast(index), 1);
        for (2..5) |peer| pushed[peer] += w.take(peer).chunks;
    }
    return pushed;
}

test "pushes to a slow link stop at its share of the group" {
    const all = try pushedToSlow(100);
    // A tenth of eight is one chunk.
    const bounded = try pushedToSlow(10);
    for (bounded[2..]) |count| try testing.expect(count <= 1);
    try testing.expect(all[2] + all[3] + all[4] > bounded[2] + bounded[3] + bounded[4]);
}

test "the guard demotes a peer that was pushed its share and sent no holding" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    const catalog = w.catalog();
    try testing.expect(!w.node.guardFails(1, &g, w.now));
    w.node.notePush(1, g, 0, w.now, catalog);
    const grace = w.node.config.guard_grace;
    try testing.expect(!w.node.guardFails(1, &g, w.now + grace + 1));
    w.node.notePush(1, g, 1, w.now + 5, catalog);
    // From the first push, not the last.
    try testing.expectEqual(@as(?types.Timestamp, w.now), w.node.pairs.pushed(.{ 1, g }).?.first_push);
    try testing.expect(!w.node.guardFails(1, &g, w.now + grace));
    try testing.expect(w.node.guardFails(1, &g, w.now + grace + 1));
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .empty, .ttl = 3 });
    try testing.expect(!w.node.guardFails(1, &g, w.now + grace + 1));

    // An index no bitmap names is not noted, nor a push of a group that
    // has ended.
    w.node.notePush(1, g, 1 << 20, w.now, catalog);
    try testing.expectEqual(@as(u32, 2), w.node.pairs.pushed(.{ 1, g }).?.popcount());
    try w.node.retireGroup(group(2), w.now + 100);
    w.node.notePush(1, group(2), 0, w.now, catalog);
    try testing.expect(w.node.pairs.pushed(.{ 1, group(2) }) == null);
}

test "a push is noted under every group it fills, and taken back under each" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    const g = group(1);
    const across = group(2);
    w.codec.cross_group = across;
    try linkAll(&w, 4);
    try publish(&w, g, 2);
    var noted: usize = 0;
    for (1..5) |peer| {
        const sent = w.take(peer);
        var indices = sent.pushed.iterator();
        while (indices.next()) |index| {
            try testing.expect(w.node.pairs.pushedBits(.{ peer, across }).has(index));
            noted += 1;
            w.node.unpush(peer, g, index, w.catalog());
            try testing.expect(!w.node.pairs.pushedBits(.{ peer, across }).has(index));
            try testing.expect(!w.node.pairs.pushedBits(.{ peer, g }).has(index));
        }
    }
    try testing.expectEqual(@as(usize, 4), noted);
}

test "a push that is not made is owed as an offer to a peer of the relation" {
    var config = roomy(16);
    config.capacities.max_queue_entries_per_peer = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    try relate(&w, 1);
    const g = group(1);
    try w.store(g, 0, 10);
    try w.store(g, 1, 10);
    const catalog = w.catalog();
    // A full queue: the push is owed as an offer instead.
    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(group(9), .singleton(0), false, false)), false));
    w.node.forward(&chunkOf(g, 0, 10), null, &.{.{ g, 0 }}, w.now, catalog);
    try testing.expect(!w.node.pairs.pushedBits(.{ 1, g }).has(0));
    try testing.expect(w.node.sends.hasOwedOffers(1));
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 0), sent.chunks);
    try testing.expect(sent.offered.has(0));

    // Taken back at the write: owed to a relation peer, not to another.
    w.node.notePush(1, g, 1, w.now, catalog);
    w.node.notePush(2, g, 1, w.now, catalog);
    w.node.unpush(1, g, 1, catalog);
    w.node.unpush(2, g, 1, catalog);
    w.node.unpush(1, g, 1 << 20, catalog);
    try testing.expect(w.node.sends.hasOwedOffers(1) and !w.node.sends.hasOwedOffers(2));
    try testing.expect(w.take(1).offered.has(1));
    try testing.expect(w.node.plan_refused.isEmpty());
    try testing.expect(w.node.popPenalty() == null);
    w.node.auditBuffers();
}

test "an offer leaves out what the peer holds, was pushed or does not want" {
    var config = roomy(16);
    config.capacities.max_queue_entries_per_peer = 1;
    config.capacities.max_owed_pairs = 16;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    try w.open(g);
    const catalog = w.catalog();
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(1), .ttl = 3 });
    w.node.notePush(1, g, 2, w.now, catalog);
    w.node.announce(1, g, .fromIndices(&.{ 0, 1, 2, 3 }), catalog);
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 1), sent.offers);
    try testing.expect(sent.offered.eql(&Bitmap.fromIndices(&.{ 0, 3 })));
    w.node.announce(1, g, .fromIndices(&.{ 1, 2 }), catalog);
    try testing.expect(w.next(1) == .empty);

    // Only what a declared interest asked for.
    var declared = w.policy.ourJoin(object_type);
    declared.interest = .declared;
    try w.join(2, declared);
    w.node.announce(2, g, .fromIndices(&.{ 0, 5 }), catalog);
    try testing.expect(w.next(2) == .empty);
    try w.node.pairs.setWantP(.{ 2, g }, .singleton(5));
    w.node.announce(2, g, .fromIndices(&.{ 0, 5 }), catalog);
    try testing.expect(w.take(2).offered.eql(&Bitmap.singleton(5)));

    // To no connection, and of a group that has ended: nothing.
    w.node.announce(7, g, .singleton(0), catalog);
    try w.node.retireGroup(group(2), w.now + 100);
    w.node.announce(1, group(2), .singleton(0), catalog);
    try testing.expect(w.next(1) == .empty);

    // A full queue owes the offer; past the peer's share of what is owed
    // it is dropped, and nobody is penalised for that.
    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(group(9), .singleton(0), false, false)), false));
    for (10..30) |tag| w.node.announce(1, group(@intCast(tag)), .singleton(0), catalog);
    try testing.expectEqual(w.node.sends.owed.share, w.node.sends.owed.count(1));
    try testing.expect(w.node.popPenalty() == null);
}

test "a type announced to all its links offers past the relation" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.announce_extra = .all_joined;
    try linkAll(&w, 4);
    try relate(&w, 1);
    _ = try w.node.push_in.insert(.{ 2, object_type, 0, 0 });
    try w.connect(5);
    const g = group(1);
    try w.node.pairs.setPeerHas(.{ 3, g }, .{ .bits = .singleton(0), .ttl = 3 });
    try forwardChunk(&w, g, 0, null);
    // The relation's peer is pushed; of the links outside it, the one that
    // lacks the chunk is offered it.
    try testing.expectEqual(@as(usize, 1), w.take(1).chunks);
    try testing.expectEqual(@as(usize, 0), w.take(2).offers + w.take(3).offers + w.take(5).offers);
    try testing.expectEqual(@as(usize, 1), w.take(4).offers);
    // Not kept for gossip: every link has been told.
    try testing.expectEqual(@as(usize, 0), w.node.gossip_history.len());
}

test "a holding says what we hold, and whether that is all" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 1);
    const g = group(1);
    const catalog = w.catalog();
    try testing.expect(w.node.haveBits(&g).isEmpty());
    try w.store(g, 0, 10);
    try w.store(g, 3, 10);
    var holding = w.node.holdingOf(g, w.node.haveBits(&g), catalog);
    try testing.expect(!holding.offer and !holding.claim_all and !holding.complete);
    try testing.expect(holding.bits.toBitmap().eql(&Bitmap.fromIndices(&.{ 0, 3 })));
    w.node.groups.getMut(&g).?.stop_pull = true;
    try testing.expect(w.node.holdingOf(g, w.node.haveBits(&g), catalog).complete);

    w.node.sendHave(1, g, catalog);
    try testing.expectEqual(@as(usize, 1), w.node.sends.queue.get(1).?.urgent.len);
    var sent = w.take(1);
    try testing.expectEqual(@as(usize, 1), sent.holdings);
    try testing.expect(sent.held.eql(&Bitmap.fromIndices(&.{ 0, 3 })) and !sent.claim_all);
    try testing.expect(!w.node.groups.get(&g).?.claimed_all);

    for ([_]u32{ 1, 2, 4, 5, 6, 7 }) |index| try w.store(g, index, 10);
    holding = w.node.holdingOf(g, w.node.haveBits(&g), catalog);
    try testing.expect(holding.claim_all);
    w.node.sendHave(1, g, catalog);
    sent = w.take(1);
    try testing.expect(sent.claim_all and w.node.groups.get(&g).?.claimed_all);
    try testing.expect(w.node.pairs.claimSent(.{ 1, g }, w.node.groups.get(&g).?.generation));

    // Nothing of a group that has ended.
    try w.node.retireGroup(g, w.now + 100);
    w.node.sendHave(1, g, catalog);
    try testing.expect(w.next(1) == .empty);
}

test "publish keeps every shard or none" {
    var config = roomy(16);
    config.capacities.max_stored_chunks = 6;
    config.capacities.max_wide_groups = 0;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    const g = group(1);
    try publish(&w, g, 4);
    try testing.expectEqual(@as(usize, 4), w.node.buffers_kept);
    const record = w.node.groups.get(&g).?;
    try testing.expect(record.isOpen() and record.authentic);
    try testing.expectEqual(@as(?types.GroupState, .complete), record.state);
    try testing.expectEqual(@as(?bool, true), record.stop_pull);
    try testing.expectEqual(@as(?types.Timestamp, w.now), record.known_at);
    try testing.expect(w.node.groups.bits(&g, .mine).?.eql(&Bitmap.allBits(4)));
    try testing.expect(w.node.groups.bits(&g, .origin).?.isEmpty());
    for (0..4) |index| {
        try testing.expect(w.node.accepted(&g, @intCast(index)));
        try testing.expect(w.node.acceptedId(&support.chunkId(g, @intCast(index)), &g, @intCast(index)));
        try testing.expect(w.node.seen_ids.contains(support.chunkId(g, @intCast(index))));
        // Ours from the start: neither received nor rebuilt.
        try testing.expect(w.node.ownChunk(&.{ .chunk = .{ .group = g, .index = @intCast(index), .solicited = false } }));
    }

    // No room for every chunk: nothing is kept, and the group is not open.
    const second = group(2);
    try testing.expectError(error.Full, publish(&w, second, 4));
    try testing.expect(w.node.groups.get(&second) == null);
    try testing.expectEqual(@as(usize, 4), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 4), w.node.buffers_kept);
    try testing.expectEqual(@as(usize, 4), w.node.seen_ids.len());
    // No row for a group of more than 64 indices.
    const wide = group(3);
    var shard = [_]Chunk{chunkOf(wide, 70, 10)};
    try testing.expectError(error.Full, w.node.publish(wide, .{ .n = 100, .k = 50 }, &shard, w.now, w.catalog()));
    try testing.expect(w.node.groups.get(&wide) == null);
    // A group that has ended is kept out.
    try w.node.retireGroup(second, w.now + 100);
    try testing.expectError(error.Ended, publish(&w, second, 2));
    try testing.expectEqual(@as(usize, 4), w.node.buffers_kept);

    // A chunk the node holds already keeps the one buffer of its id: the
    // shard's own, which the node took, comes straight back.
    const third = group(4);
    try w.store(third, 0, 77);
    try publish(&w, third, 2);
    try testing.expectEqual(@as(u32, 77), w.node.resolveChunk(&third, 0).?.frame.size);
    try testing.expect(w.node.popRelease().?.size != 77 and w.node.popRelease() == null);
    try testing.expectEqual(@as(usize, 6), w.node.chunks.len());
    try testing.expectEqual(@as(usize, 6), w.node.buffers_kept);
    w.node.auditBuffers();
    try testing.expect(w.node.popPenalty() == null);
}

const Spread = struct {
    pushed: [8]Bitmap = @splat(.empty),
    offered: [8]Bitmap = @splat(.empty),
    offers: [8]usize = @splat(0),
    holdings: [8]usize = @splat(0),

    fn take(w: *World, peers: PeerId) Spread {
        var spread: Spread = .{};
        for (1..peers + 1) |peer| {
            const sent = w.take(peer);
            spread.pushed[peer] = sent.pushed;
            spread.offered[peer] = sent.offered;
            spread.offers[peer] = sent.offers;
            spread.holdings[peer] = sent.holdings;
        }
        return spread;
    }

    fn copies(spread: *const Spread, index: u32) usize {
        var total: usize = 0;
        for (spread.pushed) |bits| total += @intFromBool(bits.has(index));
        return total;
    }

    fn offersIn(spread: *const Spread) usize {
        var total: usize = 0;
        for (spread.offers) |count| total += count;
        return total;
    }
};

test "a source pushes each chunk to its budget of the links, each led by its holding" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    const g = group(1);
    try publish(&w, g, 2);
    const spread = Spread.take(&w, 4);
    try testing.expectEqual(@as(usize, 2), spread.copies(0));
    try testing.expectEqual(@as(usize, 2), spread.copies(1));
    // Nobody is offered anything before a copy is known to have arrived.
    try testing.expectEqual(@as(usize, 0), spread.offersIn());
    for (1..5) |peer| {
        try testing.expectEqual(@as(usize, @intFromBool(!spread.pushed[peer].isEmpty())), spread.holdings[peer]);
        try testing.expect(w.node.pairs.pushedBits(.{ peer, g }).eql(&spread.pushed[peer]));
    }
    try testing.expect(w.node.haveBits(&g).isEmpty());
    w.node.auditBuffers();
}

test "a source offers a chunk at its acknowledgement: a holding of a peer it was written to, once" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    const g = group(1);
    try publish(&w, g, 2);
    const spread = Spread.take(&w, 4);
    var holder: PeerId = 0;
    var other: PeerId = 0;
    for (1..5) |peer| {
        if (spread.pushed[peer].has(0)) holder = peer else other = peer;
    }
    try testing.expect(holder != 0 and other != 0);
    const catalog = w.catalog();

    // A holding of a peer that was written nothing of the index releases
    // nothing: no window bytes, no acknowledgement, no offer.
    const in_flight = w.node.sends.in_flight;
    w.node.holdingReleases(other, g, &.fromIndices(&.{0}), catalog);
    try testing.expectEqual(in_flight, w.node.sends.in_flight);
    try testing.expect(w.node.haveBits(&g).isEmpty());
    try testing.expectEqual(@as(usize, 0), Spread.take(&w, 4).offersIn());

    // The peer it was written to names both indices: the one written is
    // acknowledged, and the links not pushed it are offered it.
    const names_one = !spread.pushed[holder].has(1);
    w.node.holdingReleases(holder, g, &.fromIndices(&.{ 0, 1 }), catalog);
    try testing.expect(w.node.haveBits(&g).has(0));
    try testing.expectEqual(!names_one, w.node.haveBits(&g).has(1));
    try testing.expect(w.node.sends.in_flight < in_flight);
    const offered = Spread.take(&w, 4);
    for (1..5) |peer| {
        const lacks = !spread.pushed[peer].has(0);
        try testing.expectEqual(lacks, offered.offered[peer].has(0));
        try testing.expect(offered.offers[peer] <= 1);
    }
    // Once.
    w.node.holdingReleases(holder, g, &.fromIndices(&.{ 0, 1 }), catalog);
    w.node.originAcked(g, &.singleton(0), catalog);
    try testing.expectEqual(@as(usize, 0), Spread.take(&w, 4).offersIn());
    try testing.expect(w.node.popPenalty() == null);
    w.node.auditBuffers();
}

test "a source offers a chunk when the room of its copy times out" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    const g = group(1);
    try publish(&w, g, 2);
    const spread = Spread.take(&w, 4);
    try testing.expect(w.node.sends.in_flight > 0);
    _ = w.advance(w.node.config.window_timeout, 1 << 20);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.haveBits(&g).eql(&Bitmap.allBits(2)));
    const offered = Spread.take(&w, 4);
    for (1..5) |peer| {
        try testing.expect(spread.pushed[peer].bitOr(&offered.offered[peer]).eql(&Bitmap.allBits(2)));
        try testing.expect(spread.pushed[peer].bitAnd(&offered.offered[peer]).isEmpty());
    }
    // The peer that may push us the family is told our holding as it grows.
    try testing.expect(offered.holdings[1] >= 1 and offered.holdings[2] == 0);
    _ = w.advance(w.node.config.window_timeout, 1 << 20);
    try testing.expectEqual(@as(usize, 0), Spread.take(&w, 4).offersIn());
    w.node.auditBuffers();
}

test "the acknowledgements of one holding are offered in one offer a peer" {
    var config = roomy(16);
    config.r = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 3);
    const g = group(1);
    try publish(&w, g, 2);
    const spread = Spread.take(&w, 3);
    try testing.expectEqual(@as(usize, 1), spread.copies(0));
    try testing.expectEqual(@as(usize, 1), spread.copies(1));
    w.node.originAcked(g, &.allBits(2), w.catalog());
    const offered = Spread.take(&w, 3);
    for (1..4) |peer| {
        try testing.expectEqual(@as(usize, 1), offered.offers[peer]);
        try testing.expect(spread.pushed[peer].bitOr(&offered.offered[peer]).eql(&Bitmap.allBits(2)));
        try testing.expect(spread.pushed[peer].bitAnd(&offered.offered[peer]).isEmpty());
    }
    w.node.auditBuffers();
}

test "a push a source planned and could not make is owed, and not offered again" {
    var config = roomy(16);
    config.capacities.max_queue_entries_per_peer = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    const g = group(1);
    // Two chunks to each of two peers, whose queues take the holding and
    // one chunk.
    try publish(&w, g, 2);
    try testing.expectEqual(@as(usize, 2), w.node.plan_refused.len());
    for (1..3) |peer| {
        try testing.expectEqual(@as(usize, 1), w.node.pairs.pushedBits(.{ peer, g }).popcount());
        const sent = w.take(peer);
        try testing.expectEqual(@as(usize, 1), sent.chunks);
        try testing.expectEqual(@as(usize, 1), sent.offers);
        try testing.expect(sent.pushed.bitOr(&sent.offered).eql(&Bitmap.allBits(2)));
    }
    w.node.originAcked(g, &.allBits(2), w.catalog());
    try testing.expectEqual(@as(usize, 0), w.take(1).offers + w.take(2).offers);
    w.node.auditBuffers();
}

test "a source may offer at the publish, and its holding grows at the write" {
    var config = roomy(16);
    config.source_offers = .publish;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    _ = try w.node.push_in.insert(.{ 4, object_type, 0, 0 });
    const g = group(1);
    try publish(&w, g, 2);
    try testing.expect(w.node.haveBits(&g).isEmpty());
    const spread = Spread.take(&w, 4);
    for (1..5) |peer| {
        try testing.expect(spread.pushed[peer].bitOr(&spread.offered[peer]).eql(&Bitmap.allBits(2)));
        try testing.expect(spread.pushed[peer].bitAnd(&spread.offered[peer]).isEmpty());
    }
    try testing.expect(w.node.haveBits(&g).eql(&Bitmap.allBits(2)));
    // An acknowledgement offers nothing more.
    _ = w.advance(w.node.config.window_timeout, 1 << 20);
    const later = Spread.take(&w, 4);
    try testing.expectEqual(@as(usize, 0), later.offersIn());
    try testing.expect(spread.holdings[4] + later.holdings[4] >= 1);
    w.node.auditBuffers();
}

test "a source of a type that is not pushed offers every chunk at the publish" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.eager = false;
    // Two colours, each pool the links: chunk 0 is colour 0, chunk 1
    // colour 1.
    w.policy.type_params.m = 2;
    try linkAll(&w, 4);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 1 });
    const g = group(1);
    try publish(&w, g, 2);
    try testing.expect(w.node.haveBits(&g).eql(&Bitmap.allBits(2)));
    for (1..5) |peer| {
        const sent = w.take(peer);
        try testing.expectEqual(@as(usize, 0), sent.chunks);
        try testing.expectEqual(@as(usize, 1), sent.offers);
        try testing.expect(sent.offered.eql(&Bitmap.allBits(2)));
        try testing.expectEqual(@as(usize, @intFromBool(peer == 1)), sent.holdings);
        try testing.expectEqual(peer == 1, sent.claim_all);
    }
    try testing.expect(w.node.groups.get(&g).?.claimed_all);
    w.node.auditBuffers();
}

test "a source that follows its links pushes every target it notes" {
    var config = roomy(16);
    config.link_adaptive = true;
    config.r = 2;
    config.r_fast = 4;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 6);
    const g = group(1);
    try publish(&w, g, 4);
    const spread = Spread.take(&w, 6);
    for (0..4) |index| try testing.expectEqual(@as(usize, 4), spread.copies(@intCast(index)));
    for (1..7) |peer| try testing.expect(w.node.pairs.pushedBits(.{ peer, g }).eql(&spread.pushed[peer]));
    try testing.expect(4 <= push.max_plan_targets);
    w.node.auditBuffers();
}

test "a source that follows its links stripes over those that keep up" {
    for ([_]bool{ false, true }) |follows| {
        var config = roomy(16);
        config.link_adaptive = follows;
        config.r = 2;
        config.r_fast = 2;
        try testing.expect(config.uplink_bps < config.stripe_uplink_bps);
        var w = try World.init(gpa, config);
        defer w.deinit(gpa);
        try linkAll(&w, 6);
        // The relation is peers 1 and 2, on slow links.
        for (1..3) |peer| {
            try relate(&w, peer);
            w.node.setLinkSlow(w.node.slots.stamp(peer), true);
        }
        try publish(&w, group(1), 4);
        const spread = Spread.take(&w, 6);
        const expected: [6]u32 = if (follows) .{ 0, 0, 2, 2, 2, 2 } else .{ 4, 4, 0, 0, 0, 0 };
        for (1..7) |peer| try testing.expectEqual(expected[peer - 1], spread.pushed[peer].popcount());
    }
}

test "a source at the stripe uplink deals its chunks over every link" {
    var config = roomy(16);
    config.uplink_bps = config.stripe_uplink_bps;
    config.r = 1;
    config.r_fast = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 4);
    try relate(&w, 1);
    try publish(&w, group(1), 4);
    const spread = Spread.take(&w, 4);
    for (1..5) |peer| try testing.expectEqual(@as(u32, 1), spread.pushed[peer].popcount());
    w.node.auditBuffers();
}

test "holdings of a source merge while they wait, where the node merges them" {
    var config = roomy(16);
    config.merge_holdings = true;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try linkAll(&w, 2);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    const g = group(1);
    try publish(&w, g, 2);
    _ = w.take(1);
    _ = w.take(2);
    const catalog = w.catalog();
    w.node.originAcked(g, &.singleton(0), catalog);
    w.node.originAcked(g, &.singleton(1), catalog);
    try testing.expectEqual(@as(usize, 1), w.node.sends.queue.get(1).?.urgent.len);
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 1), sent.holdings);
    try testing.expect(sent.held.eql(&Bitmap.allBits(2)) and sent.claim_all);
    w.node.auditBuffers();
}

fn spreadChunks(w: *World) !void {
    try linkAll(w, 6);
    for (1..4) |peer| try relate(w, peer);
    try publish(w, group(1), 4);
    for (0..4) |index| try forwardChunk(w, group(2), @intCast(index), 1);
    w.node.originAcked(group(1), &.allBits(4), w.catalog());
    for (1..7) |peer| _ = w.take(peer);
    w.beat();
    w.beat();
}

test "the same seeds make the same choices" {
    var pushed: [2][7]Bitmap = undefined;
    for (&pushed) |*seen| {
        var w = try World.init(gpa, roomy(16));
        defer w.deinit(gpa);
        try linkAll(&w, 6);
        for (1..7) |peer| try relate(&w, peer);
        for (0..8) |index| try forwardChunk(&w, group(1), @intCast(index), null);
        for (1..7) |peer| seen[peer] = w.node.pairs.pushedBits(.{ peer, group(1) });
    }
    for (1..7) |peer| try testing.expect(pushed[0][peer].eql(&pushed[1][peer]));
}

test "nothing allocates in a publish, a forward or the upkeep" {
    var failing = std.testing.FailingAllocator.init(gpa, .{});
    const allocator = failing.allocator();
    var w = try World.init(allocator, roomy(16));
    defer w.deinit(allocator);
    const allocations = failing.allocations;
    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;

    try spreadChunks(&w);

    try testing.expectEqual(allocations, failing.allocations);
    try testing.expectEqual(@as(usize, 0), failing.deallocations);
    try testing.expect(!failing.has_induced_failure);
}

test "a source that publishes some of a group's chunks tells and offers those alone" {
    var w = try World.init(gpa, roomy(16));
    defer w.deinit(gpa);
    w.policy.type_params.eager = false;
    try linkAll(&w, 2);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    const g = group(1);
    w.codec.n = 4;
    w.codec.k = 2;
    const shards = shardsOf(g, 2);
    try w.node.publish(g, .{ .n = 4, .k = 2 }, &shards, w.now, w.catalog());
    const some: Bitmap = .fromIndices(&.{ 0, 1 });
    try testing.expect(w.node.haveBits(&g).eql(&some));
    for (1..3) |peer| {
        const sent = w.take(peer);
        try testing.expect(sent.offered.eql(&some));
        try testing.expect(!sent.claim_all and sent.held.andNot(&some).isEmpty());
    }
    try testing.expect(!w.node.groups.get(&g).?.claimed_all);
    w.node.auditBuffers();
}

test "publish does not bring back a group whose idle time has run out" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try publish(&w, g, 2);
    _ = w.advance(w.node.config.group_ttl + 1, 4);
    try testing.expect(w.node.ended(&g) and !w.node.expired(&g));
    const before = w.node.groups.get(&g).?.last_activity;
    try testing.expectError(error.Ended, publish(&w, g, 2));
    try testing.expectEqual(before, w.node.groups.get(&g).?.last_activity);
    try testing.expect(w.node.ended(&g));
}
