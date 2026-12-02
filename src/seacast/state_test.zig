const std = @import("std");
const testing = std.testing;

const Bitmap = @import("bitmap.zig").Bitmap;
const collections = @import("collections.zig");
const state = @import("state.zig");
const Accounts = state.Accounts;
const AskPeers = state.AskPeers;
const GossipHistory = state.GossipHistory;
const Groups = state.Groups;
const Ledger = state.Ledger;
const Owed = state.Owed;
const Pairs = state.Pairs;
const PeerQueue = state.PeerQueue;
const Relations = state.Relations;
const types = @import("types.zig");
const Ask = types.Ask;
const GroupId = types.GroupId;
const PeerId = types.PeerId;

const gpa = testing.allocator;

fn group(tag: u8) GroupId {
    return .init(0, @splat(tag), 0);
}

fn expectBits(expected: Bitmap, actual: ?Bitmap) !void {
    try testing.expect(actual != null);
    try testing.expect(expected.eql(&actual.?));
}

test "a wide bitmap takes a row, which its group's end frees" {
    var groups = try Groups.init(gpa, 4, 1, 0);
    defer groups.deinit(gpa);
    const a = group(1);
    const b = group(2);
    const narrow = Bitmap.fromIndices(&.{ 0, 63 });
    const wide = Bitmap.fromIndices(&.{ 0, 64, 1023 });

    try groups.putBits(a, .mine, narrow);
    try groups.putBits(a, .interest, .every_index);
    try expectBits(narrow, groups.bits(&a, .mine));
    try expectBits(.every_index, groups.bits(&a, .interest));
    try testing.expect(groups.bits(&a, .received) == null);
    try testing.expect(!groups.hasBits(&a, .received));
    try testing.expectEqual(@as(usize, 1), groups.free_len);

    try groups.putBits(a, .mine, wide);
    try groups.setBit(a, .received, 700);
    try expectBits(wide, groups.bits(&a, .mine));
    try expectBits(.singleton(700), groups.bits(&a, .received));
    try testing.expect(groups.hasBit(&a, .received, 700));
    try testing.expectEqual(@as(usize, 0), groups.free_len);

    // With no row left the write is refused, and the bitmap stays as it was.
    try groups.putBits(b, .mine, narrow);
    try testing.expect(!groups.canPutBits(&b, &wide));
    try testing.expectError(error.Full, groups.putBits(b, .mine, wide));
    try testing.expectError(error.Full, groups.setBit(b, .mine, 64));
    try testing.expectError(error.Full, groups.reserveWide(b));
    try expectBits(narrow, groups.bits(&b, .mine));

    _ = groups.remove(&a).?;
    try groups.reserveWide(b);
    try groups.putBits(b, .mine, wide);
    try expectBits(wide, groups.bits(&b, .mine));
    groups.clearBit(b, .mine, 1023);
    try testing.expect(!groups.hasBit(&b, .mine, 1023));
}

test "open groups and named groups have each their own limit" {
    var groups = try Groups.init(gpa, 2, 0, 0);
    defer groups.deinit(gpa);
    _ = try groups.rec(group(1));
    _ = try groups.rec(group(2));
    try testing.expectError(error.Full, groups.rec(group(3)));
    try testing.expect(!groups.canRecord(&group(3)));
    try testing.expectError(error.Full, groups.putBits(group(3), .mine, .singleton(1)));
    try testing.expectEqual(@as(usize, 2), groups.len());

    try groups.open(group(10), 0);
    try groups.open(group(1), 0);
    try testing.expect(!groups.canOpen(&group(11)) and !groups.canOpen(&group(2)) and groups.canOpen(&group(1)));
    try testing.expectError(error.Full, groups.open(group(11), 0));
    try testing.expectError(error.Full, groups.open(group(2), 0));
    try testing.expectEqual(@as(usize, 2), groups.openCount());
    try groups.open(group(1), 0);
    _ = try groups.rec(group(3));

    _ = groups.remove(&group(10)).?;
    try groups.open(group(2), 0);
    try testing.expectEqual(@as(usize, 2), groups.openCount());
    try testing.expect(groups.remove(&group(77)) == null);
}

test "a record's generation names it and no later record of its group" {
    var groups = try Groups.init(gpa, 4, 0, 0);
    defer groups.deinit(gpa);
    const g = group(5);
    try groups.open(g, 0);
    const first = groups.token(&g).?;
    try testing.expect(groups.resolve(first) != null);
    _ = try groups.rec(g);
    try testing.expectEqual(first.generation, groups.token(&g).?.generation);

    _ = groups.remove(&g).?;
    try testing.expect(groups.resolve(first) == null);
    try testing.expect(groups.token(&g) == null);
    try groups.open(g, 0);
    const second = groups.token(&g).?;
    try testing.expect(second.generation != first.generation);
    try testing.expect(groups.resolve(first) == null);
    try testing.expect(groups.resolve(second) != null);
}

test "groups are shown to a sweep in steps" {
    var groups = try Groups.init(gpa, 8, 0, 3);
    defer groups.deinit(gpa);
    for (0..8) |tag| try groups.open(group(@intCast(tag)), 0);
    const Mark = struct {
        fn visit(seen: *usize, _: *const GroupId, record: *state.Group) void {
            if (record.asks_open == 0) seen.* += 1;
            record.asks_open = 1;
        }
    };
    var seen: usize = 0;
    var laps: usize = 0;
    for (0..64) |_| {
        var budget: u32 = 2;
        if (groups.sweep(.reclaim, &budget, &seen, Mark.visit)) laps += 1;
        if (laps == 1) break;
    }
    try testing.expectEqual(@as(usize, 1), laps);
    try testing.expectEqual(@as(usize, 8), seen);
}

test "what is owed to one peer takes no room of another's" {
    var owed = try Owed.init(gpa, 8, 4);
    defer owed.deinit(gpa);
    try testing.expectEqual(@as(usize, 2), owed.share);
    const one = Bitmap.singleton(1);
    try owed.add(1, group(9), &one, 1);
    try owed.add(1, group(3), &Bitmap.fromIndices(&.{ 5, 2 }), 1);
    try testing.expectError(error.Full, owed.add(1, group(4), &one, 1));
    try owed.add(1, group(9), &Bitmap.singleton(0), 4);
    try owed.add(1, group(4), &Bitmap.empty, 1);
    try owed.add(2, group(4), &one, 1);
    try testing.expect(owed.any(1) and owed.any(2) and !owed.any(0));
    try testing.expectEqual(@as(usize, 2), owed.count(1));
    try testing.expectEqual(@as(u64, 4), owed.get(1, &group(9)).?.epoch);

    const lowest = owed.lowest(1).?;
    try testing.expect(lowest[0].eql(&group(3)));
    try testing.expectEqual(@as(u32, 2), lowest[1]);
    owed.takeIndex(1, &group(3), 2);
    try testing.expectEqual(@as(u32, 5), owed.lowest(1).?[1]);
    owed.takeIndex(1, &group(3), 5);
    try testing.expect(owed.lowest(1).?[0].eql(&group(9)));
    const taken = owed.take(1, &group(9)).?;
    try testing.expect(taken.bits.has(0) and taken.bits.has(1));
    try testing.expect(!owed.any(1));
    try testing.expect(owed.take(1, &group(9)) == null);

    owed.dropPeer(2);
    try testing.expect(!owed.any(2));
    try testing.expect(owed.lowest(2) == null);
}

test "relations count and are read by word" {
    var relations = try Relations.init(gpa, 8, 130, 0);
    defer relations.deinit(gpa);
    try testing.expect(try relations.insert(.{ 1, 0, 0, 0 }));
    try testing.expect(!try relations.insert(.{ 1, 0, 0, 0 }));
    try testing.expect(try relations.insert(.{ 1, 0, 0, 1 }));
    try testing.expect(try relations.insert(.{ 1, 1, 0, 0 }));
    try testing.expect(try relations.insert(.{ 129, 0, 0, 1 }));
    try testing.expectEqual(@as(usize, 4), relations.len());
    try testing.expect(relations.contains(.{ 129, 0, 0, 1 }));
    try testing.expect(relations.hasRoom(.{ 5, 7, 7, 7 }));
    try testing.expectEqual(@as(u64, 2), relations.word(.{ 0, 0, 1 }, 0));
    try testing.expectEqual(@as(u64, 2), relations.word(.{ 0, 0, 1 }, 2));
    try testing.expectEqual(@as(u64, 2), relations.familyWord(0, 0, 2, 0));
    try testing.expectEqual(@as(usize, 2), relations.count(.{ 0, 0, 1 }));
    try testing.expect(relations.anyColour(129, 0, 0, 2));
    try testing.expect(!relations.anyColour(129, 0, 0, 1));
    try testing.expect(relations.related(1) and !relations.related(2));

    var of_type: usize = 0;
    var it = relations.of(1, 0);
    while (it.next()) |set| : (of_type += 1) try testing.expectEqual(@as(types.TypeId, 0), set[0]);
    try testing.expectEqual(@as(usize, 2), of_type);

    try testing.expect(relations.remove(.{ 1, 0, 0, 0 }) and relations.remove(.{ 1, 0, 0, 1 }));
    try testing.expectEqual(@as(usize, 2), relations.len());
    try testing.expect(relations.contains(.{ 1, 1, 0, 0 }));
    try testing.expect(relations.remove(.{ 1, 1, 0, 0 }));
    try testing.expect(!relations.remove(.{ 1, 1, 0, 0 }));
    try testing.expectEqual(@as(usize, 1), relations.len());
}

test "relations lose the peers that are linked no more, in steps" {
    var relations = try Relations.init(gpa, 16, 70, 0);
    defer relations.deinit(gpa);
    var linked = try collections.PeerSets(types.TypeId).init(gpa, 2, 70, 0);
    defer linked.deinit(gpa);
    for (0..10) |fam| {
        _ = try relations.insert(.{ 3, 0, @intCast(fam), 0 });
        _ = try relations.insert(.{ 69, 0, @intCast(fam), 0 });
    }
    _ = try relations.insert(.{ 69, 1, 0, 0 });
    try linked.insert(0, 69);
    var steps: usize = 0;
    for (0..100) |_| {
        var budget: u32 = 3;
        steps += 1;
        if (relations.sweepPeers(.reclaim, &budget, &linked)) break;
    }
    try testing.expect(steps > 1);
    // Peer 3 is linked for no type, and peer 69 not for type 1.
    try testing.expectEqual(@as(usize, 10), relations.len());
    try testing.expect(!relations.related(3) and relations.related(69));
    try testing.expect(!relations.contains(.{ 69, 1, 0, 0 }));
}

fn testAccounts(share: u32) !Accounts {
    var accounts = try Accounts.init(gpa, 16, 8, 3, .{
        .held = @splat(share),
        .ledgers = @splat(.{ .count = 3, .bytes = 100, .count_per_peer = 2, .bytes_per_peer = 60 }),
    });
    for (1..6) |peer| accounts.open(peer, nodeOf(peer));
    return accounts;
}

fn nodeOf(peer: PeerId) types.NodeId {
    var id: types.NodeId = @splat(0);
    id[0] = @intCast(peer);
    return id;
}

test "ask records are bounded for the node and for one node's account" {
    var asks = try AskPeers(u64, .promises).init(gpa, 4, 8, 0);
    defer asks.deinit(gpa);
    var accounts = try testAccounts(2);
    defer accounts.deinit(gpa);
    const acc = &accounts;
    const a: Ask = .init(group(1), 0);
    const b: Ask = .init(group(1), 1);
    const c: Ask = .init(group(2), 0);
    try asks.insert(acc, a, 1, 10);
    try asks.insert(acc, b, 1, 11);
    try testing.expect(!asks.hasRoom(acc, c, 1));
    try testing.expectError(error.Full, asks.insert(acc, c, 1, 12));
    try asks.insert(acc, a, 1, 20);
    try testing.expectEqual(@as(?u64, 20), asks.get(a, 1));
    try testing.expectEqual(@as(u32, 2), accounts.count(1, .promises));
    try asks.insert(acc, a, 2, 30);
    try asks.insert(acc, c, 3, 31);
    try testing.expectError(error.Full, asks.insert(acc, c, 4, 32));
    try testing.expectEqual(@as(usize, 4), asks.len());

    var peers: [2]PeerId = undefined;
    var n: usize = 0;
    var it = asks.peersOf(a);
    while (it.next()) |peer| : (n += 1) peers[n] = peer;
    try testing.expectEqualSlices(PeerId, &.{ 1, 2 }, peers[0..n]);

    const Sum = struct {
        fn dropped(total: *u64, _: PeerId, value: u64) void {
            total.* += value;
        }
    };
    var total: u64 = 0;
    asks.removeAsk(acc, a, &total, Sum.dropped);
    try testing.expectEqual(@as(u64, 50), total);
    try testing.expectEqual(@as(u32, 1), accounts.count(1, .promises));
    try testing.expectEqual(@as(u32, 0), accounts.count(2, .promises));
    try testing.expectEqual(@as(?u64, 11), asks.remove(acc, b, 1));
    try testing.expectEqual(@as(?u64, null), asks.remove(acc, b, 1));

    try asks.insert(acc, a, 5, 1);
    try asks.insert(acc, b, 5, 2);
    const NotPeer = struct {
        fn keep(gone: PeerId, _: Ask, peer: PeerId, _: *u64) bool {
            return peer != gone;
        }
    };
    var budget: u32 = 1 << 20;
    try testing.expect(asks.sweep(acc, .reclaim, &budget, @as(PeerId, 5), NotPeer.keep));
    try testing.expectEqual(@as(u32, 0), accounts.count(5, .promises));
    try testing.expect(!asks.contains(a, 5));
    asks.retain(acc, @as(PeerId, 3), NotPeer.keep);
    try testing.expect(asks.isEmpty());
    for (1..6) |peer| accounts.close(peer);
    try testing.expectEqual(@as(usize, 0), accounts.len());
}

test "gossip history slides a window a heartbeat" {
    var history = try GossipHistory.init(gpa, 3, 2, 4);
    defer history.deinit(gpa);
    history.put(group(1), 0);
    history.put(group(1), 5);
    history.put(group(2), 1);
    history.put(group(2), 1 << 20);
    history.shift();
    history.put(group(1), 9);
    var batch: state.GossipBatch = .{};
    history.gossipGroupBits(&batch);
    try testing.expectEqual(@as(usize, 2), batch.len);
    for (batch.constSlice()) |entry| {
        if (entry.group.eql(&group(1))) {
            try testing.expect(entry.bits.eql(&Bitmap.fromIndices(&.{ 0, 5, 9 })));
        } else {
            try testing.expect(entry.bits.eql(&Bitmap.singleton(1)));
        }
    }
    history.shift();
    history.gossipGroupBits(&batch);
    try testing.expectEqual(@as(usize, 1), batch.len);
    try testing.expect(batch.data[0].bits.eql(&Bitmap.singleton(9)));
    try testing.expectEqual(@as(usize, 3), history.len());
    history.removeGroup(&group(1));
    try testing.expectEqual(@as(usize, 1), history.len());
    history.gossipGroupBits(&batch);
    try testing.expect(batch.isEmpty());
}

test "a ledger bounds the node and one node's share, in count and in bytes" {
    var ledger: Ledger = .{ .limits = .{ .count = 3, .bytes = 100, .count_per_peer = 2, .bytes_per_peer = 60 } };
    var shares: [4]Ledger.Share = @splat(.{});
    try ledger.reserve(&shares[1], 30);
    try testing.expectError(error.Full, ledger.reserve(&shares[1], 31));
    try ledger.reserve(&shares[1], 30);
    try testing.expectError(error.Full, ledger.reserve(&shares[1], 0));
    try testing.expectError(error.Full, ledger.reserve(&shares[2], 41));
    try ledger.reserve(&shares[2], 40);
    try testing.expectError(error.Full, ledger.reserve(&shares[3], 0));
    ledger.release(&shares[1], 30);
    try testing.expectEqual(@as(usize, 1), shares[1].count);
    try ledger.reserve(&shares[3], 30);
    try testing.expectEqual(@as(usize, 3), ledger.count);
    try testing.expectEqual(@as(usize, 100), ledger.bytes);
}

test "a peer's queue has room across both lanes" {
    var queue = try PeerQueue.init(gpa, 2, 1, 1);
    defer queue.deinit(gpa);
    try testing.expect(queue.isEmpty() and queue.hasRoom());
    try queue.urgent.pushBack(.{ .item = .fromJoin(.{}), .epoch = 1 });
    try queue.normal.push(.{ .item = .{ .chunk = .{ .group = group(1), .index = 0, .solicited = false } }, .epoch = 1 });
    try testing.expect(!queue.hasRoom() and queue.hasChunks());
    try testing.expectEqual(@as(usize, 2), queue.len());
    try testing.expectEqual(@as(usize, 3), queue.owed_relations.capacity());
    const chunk = queue.normal.constSlice()[0];
    try testing.expect(chunk.cancelGroup().?.eql(&group(1)));
    try testing.expect(queue.urgent.front().?.cancelGroup() == null);
    const holding: state.Waiting = .{ .item = .fromHave(.initHolding(group(1), .empty, false, false)), .epoch = 1 };
    const offer: state.Waiting = .{ .item = .fromHave(.initOffer(group(1), .empty)), .epoch = 1 };
    try testing.expect(holding.cancelGroup() == null);
    try testing.expect(offer.cancelGroup() != null);
    queue.clear();
    try testing.expect(queue.isEmpty());
}

/// Pairs with the accounts their shares are counted in: a node a peer id.
const HeldPairs = struct {
    accounts: Accounts,
    pairs: Pairs,

    fn deinit(self: *HeldPairs) void {
        self.pairs.deinit(gpa);
        self.accounts.deinit(gpa);
    }
};

fn pairAccounts(allocator: std.mem.Allocator, peers: usize) !Accounts {
    const ledger: Ledger.Limits = .{ .count = 1, .bytes = 1, .count_per_peer = 1, .bytes_per_peer = 1 };
    var accounts = try Accounts.init(allocator, peers, peers, 3, .{ .held = @splat(1), .ledgers = .{ ledger, ledger } });
    for (0..peers) |peer| {
        var node_id: types.NodeId = @splat(0);
        node_id[0] = @intCast(peer + 1);
        accounts.open(peer, node_id);
    }
    return accounts;
}

fn makePairs(pairs: usize, wide: usize, peers: usize) !HeldPairs {
    var accounts = try pairAccounts(gpa, peers);
    errdefer accounts.deinit(gpa);
    return .{ .accounts = accounts, .pairs = try Pairs.init(gpa, pairs, wide, 16, &accounts, 7) };
}

test "a pair's bitmaps move to a block at the first index past its record" {
    var held_pairs = try makePairs(8, 2, 2);
    defer held_pairs.deinit();
    const pairs = &held_pairs.pairs;
    const key: state.PairKey = .{ 1, group(1) };
    const narrow = Bitmap.fromIndices(&.{ 0, 127 });
    const wide = Bitmap.fromIndices(&.{ 0, 128, 1000 });
    try pairs.setSentTo(key, narrow);
    try pairs.setWantP(key, .every_index);
    try testing.expectEqual(@as(usize, 2), pairs.free_len);
    try pairs.setPeerHas(key, .{ .bits = wide, .ttl = 3, .claim_all = true });
    try testing.expectEqual(@as(usize, 1), pairs.free_len);
    try expectBits(narrow, pairs.sentTo(key));
    try expectBits(.every_index, pairs.wantP(key));
    const has = pairs.peerHas(key).?;
    try testing.expect(has.bits.eql(&wide) and has.claim_all and !has.complete);
    try testing.expectEqual(@as(u32, 3), has.ttl);
    try testing.expect(pairs.hasBits(key).has(1000));
    try testing.expect(pairs.hasBits(.{ 0, group(1) }).isEmpty());

    // One block a peer here: a second wide pair of the peer is refused.
    const other: state.PairKey = .{ 1, group(2) };
    try testing.expectError(error.Full, pairs.setSentTo(other, wide));
    try testing.expect(pairs.sentTo(other) == null);
    try pairs.setSentTo(.{ 0, group(2) }, wide);
    try testing.expectEqual(@as(usize, 0), pairs.free_len);

    const All = struct {
        fn keepNone(_: void, _: *const state.PairKey) bool {
            return false;
        }
    };
    pairs.retain({}, All.keepNone);
    try testing.expect(pairs.isEmpty());
    try testing.expectEqual(@as(usize, 2), pairs.free_len);
    try testing.expectEqual(@as(usize, 0), pairs.countOf(1));
}

test "every peer has its share of the pairs" {
    var held_pairs = try makePairs(8, 0, 4);
    defer held_pairs.deinit();
    const pairs = &held_pairs.pairs;
    try pairs.addServed(.{ 1, group(1) });
    try pairs.addServed(.{ 1, group(2) });
    try testing.expect(!pairs.hasRoom(.{ 1, group(3) }));
    try testing.expectError(error.Full, pairs.addServed(.{ 1, group(3) }));
    try testing.expectError(error.Full, pairs.setOfferAt(.{ 1, group(3) }, 5));
    try testing.expectError(error.Full, pairs.setProbeServed(.{ 1, group(3) }));
    try pairs.addServed(.{ 1, group(1) });
    try testing.expectEqual(@as(usize, 2), pairs.served(.{ 1, group(1) }));
    try pairs.addServed(.{ 2, group(3) });
    try testing.expectEqual(@as(usize, 2), pairs.countOf(1));
    try testing.expectEqual(@as(usize, 3), pairs.len());
}

test "pairs are found by their group, and a pair left with nothing goes" {
    var held_pairs = try makePairs(16, 0, 4);
    defer held_pairs.deinit();
    const pairs = &held_pairs.pairs;
    const g = group(1);
    try pairs.setOffered(.{ 1, g }, .fromIndices(&.{ 1, 2 }));
    try pairs.setOffered(.{ 3, g }, .fromIndices(&.{ 2, 3 }));
    try pairs.setOfferAt(.{ 3, g }, 50);
    try pairs.setPeerHas(.{ 2, g }, .{ .bits = .singleton(7), .ttl = 1 });
    var offering: [4]PeerId = undefined;
    var n: usize = 0;
    var it = pairs.offering(&g);
    while (it.next()) |peer| : (n += 1) offering[n] = peer;
    try testing.expectEqualSlices(PeerId, &.{ 1, 3 }, offering[0..n]);
    var having = pairs.having(&g);
    try testing.expectEqual(@as(?PeerId, 2), having.next());

    pairs.clearOffered(&g, 2);
    try expectBits(.singleton(1), pairs.offered(.{ 1, g }));
    try expectBits(.singleton(3), pairs.offered(.{ 3, g }));
    try expectBits(.singleton(3), pairs.takeOffered(.{ 3, g }));
    try testing.expect(pairs.offerAt(.{ 3, g }) == null);
    try testing.expectEqual(@as(usize, 2), pairs.len());
    try testing.expect(pairs.takeOffered(.{ 3, g }) == null);

    try pairs.setWantP(.{ 1, g }, .fromIndices(&.{ 4, 5, 6 }));
    const Even = struct {
        fn keep(_: void, index: u32) bool {
            return index % 2 == 0;
        }
        fn none(_: void, _: u32) bool {
            return false;
        }
    };
    pairs.retainWantP(&g, &.{ 1, 3 }, {}, Even.keep);
    try expectBits(.fromIndices(&.{ 4, 6 }), pairs.wantP(.{ 1, g }));
    pairs.retainWantP(&g, &.{1}, {}, Even.none);
    try testing.expect(pairs.wantP(.{ 1, g }) == null);
    _ = pairs.takeOffered(.{ 1, g });
    try testing.expectEqual(@as(usize, 1), pairs.len());

    try pairs.addOfferedTo(.{ 2, g }, &Bitmap.singleton(1));
    try pairs.addOfferedTo(.{ 2, g }, &Bitmap.singleton(9));
    try pairs.addOfferedTo(.{ 2, g }, &Bitmap.empty);
    try expectBits(.fromIndices(&.{ 1, 9 }), pairs.offeredTo(.{ 2, g }));
    try testing.expect(!pairs.firstWritten(.{ 2, g }));
    pairs.setFirstWritten(.{ 2, g });
    pairs.setFirstWritten(.{ 0, g });
    try testing.expect(pairs.firstWritten(.{ 2, g }) and !pairs.firstWritten(.{ 0, g }));
    try testing.expect(!pairs.claimSent(.{ 2, g }, 7));
    try pairs.setClaimSent(.{ 2, g }, 7);
    try testing.expect(pairs.claimSent(.{ 2, g }, 7) and !pairs.probeServed(.{ 2, g }));
    // A claim is of one record of the group, and of no later one.
    try testing.expect(!pairs.claimSent(.{ 2, g }, 8));
}

const Beat = struct {
    holdings: usize = 0,
    offers: usize = 0,
    last: Bitmap = .empty,

    fn expired(beat: *Beat, _: PeerId, _: GroupId, what: Pairs.Expired) void {
        switch (what) {
            .holding => |bits| {
                beat.holdings += 1;
                beat.last = bits;
            },
            .offers => |bits| {
                beat.offers += 1;
                beat.last = bits;
            },
        }
    }
};

test "a heartbeat counts a pair down once, however many steps it takes" {
    var held_pairs = try makePairs(64, 0, 4);
    defer held_pairs.deinit();
    const pairs = &held_pairs.pairs;
    for (0..12) |tag| {
        const key: state.PairKey = .{ 1, group(@intCast(tag)) };
        try pairs.setPeerHas(key, .{ .bits = .singleton(1), .ttl = 2, .claim_all = true });
        try pairs.setSentTo(key, .singleton(2));
        try pairs.setPushed(key, .{ .bits = .singleton(3), .first_push = 9, .ttl = 3 });
    }
    try pairs.setOffered(.{ 2, group(1) }, .singleton(4));
    try pairs.setOfferAt(.{ 2, group(1) }, 100);
    try pairs.setOffered(.{ 2, group(2) }, .singleton(4));
    try pairs.setOfferAt(.{ 2, group(2) }, 300);

    var beat: Beat = .{};
    var number: u32 = 1;
    var steps: usize = 0;
    for (0..1000) |_| {
        var budget: u32 = 2;
        steps += 1;
        if (pairs.heartbeat(number, 200, &budget, &beat, Beat.expired)) break;
    }
    try testing.expect(steps > 3);
    try testing.expectEqual(@as(usize, 0), beat.holdings);
    try testing.expectEqual(@as(usize, 1), beat.offers);
    try testing.expect(beat.last.eql(&Bitmap.singleton(4)));
    try testing.expectEqual(@as(u32, 1), pairs.peerHas(.{ 1, group(0) }).?.ttl);
    try testing.expectEqual(@as(u32, 2), pairs.pushed(.{ 1, group(0) }).?.ttl);
    try testing.expect(pairs.offered(.{ 2, group(1) }) == null);
    try testing.expect(pairs.offered(.{ 2, group(2) }) != null);
    try testing.expectEqual(@as(usize, 13), pairs.len());

    number += 1;
    var budget: u32 = 1 << 20;
    try testing.expect(pairs.heartbeat(number, 200, &budget, &beat, Beat.expired));
    try testing.expectEqual(@as(usize, 12), beat.holdings);
    try testing.expect(pairs.peerHas(.{ 1, group(0) }) == null);
    try testing.expect(pairs.sentTo(.{ 1, group(0) }) == null);
    try testing.expectEqual(@as(?types.Timestamp, 9), pairs.pushed(.{ 1, group(0) }).?.first_push);
    var having = pairs.having(&group(0));
    try testing.expect(having.next() == null);

    number += 1;
    budget = 1 << 20;
    try testing.expect(pairs.heartbeat(number, 200, &budget, &beat, Beat.expired));
    try testing.expectEqual(@as(usize, 1), pairs.len());
    try testing.expectEqual(@as(usize, 0), pairs.countOf(1));
}

fn initAll(allocator: std.mem.Allocator) !void {
    var groups = try Groups.init(allocator, 4, 2, 0);
    defer groups.deinit(allocator);
    var pair_accounts = try pairAccounts(allocator, 4);
    defer pair_accounts.deinit(allocator);
    var pairs = try Pairs.init(allocator, 8, 2, 4, &pair_accounts, 0);
    defer pairs.deinit(allocator);
    var asks = try AskPeers(u64, .tried).init(allocator, 4, 4, 0);
    defer asks.deinit(allocator);
    var history = try GossipHistory.init(allocator, 3, 2, 4);
    defer history.deinit(allocator);
    var queue = try PeerQueue.init(allocator, 4, 2, 2);
    defer queue.deinit(allocator);
    var owed = try Owed.init(allocator, 8, 4);
    defer owed.deinit(allocator);
    var relations = try Relations.init(allocator, 4, 4, 0);
    defer relations.deinit(allocator);
    var accounts = try Accounts.init(allocator, 4, 4, 0, .{
        .held = @splat(1),
        .ledgers = @splat(.{ .count = 1, .bytes = 1, .count_per_peer = 1, .bytes_per_peer = 1 }),
    });
    defer accounts.deinit(allocator);
    var peer = try state.Peer.init(allocator, 2, 0);
    defer peer.deinit(allocator);
}

test "a failed allocation at init leaks nothing" {
    try testing.checkAllAllocationFailures(gpa, initAll, .{});
}

test "an account is its node's: another connection finds what the first holds, and renews nothing" {
    var accounts = try Accounts.init(gpa, 4, 8, 3, .{
        .held = @splat(2),
        .ledgers = @splat(.{ .count = 4, .bytes = 100, .count_per_peer = 2, .bytes_per_peer = 60 }),
    });
    defer accounts.deinit(gpa);
    accounts.open(1, nodeOf(7));
    try accounts.charge(1, .standing);
    try accounts.charge(1, .standing);
    try testing.expectError(error.Full, accounts.charge(1, .standing));
    const slot = try accounts.reserve(.deferred, 1, 50);
    accounts.at(slot).served_now = 3;

    // The node connects again under another peer id, and under the first
    // one's while the first connection's records are still held.
    accounts.open(2, nodeOf(7));
    try testing.expectEqual(@as(usize, 1), accounts.len());
    try testing.expect(!accounts.hasRoom(2, .standing) and accounts.hasRoom(2, .offers));
    try testing.expectError(error.Full, accounts.charge(2, .standing));
    try testing.expect(!accounts.canReserve(.deferred, 2, 11) and accounts.canReserve(.deferred, 2, 10));
    try testing.expectEqual(@as(u32, 3), accounts.at(accounts.bound(2).?).served_now);
    accounts.close(1);
    accounts.close(2);
    try testing.expectEqual(@as(u32, 2), accounts.count(1, .standing));
    try testing.expectEqual(@as(usize, 50), accounts.ledger(.deferred).bytes);

    // What the closed connection held is given back as it is dropped, and
    // the buffer's charge when the buffer goes: only then is the account
    // done with, the heartbeat's allowance having started again.
    accounts.release(1, .standing);
    accounts.release(1, .standing);
    accounts.resetBeat();
    try testing.expectEqual(@as(usize, 1), accounts.len());
    accounts.giveBack(.deferred, slot, 50);
    try testing.expectEqual(@as(usize, 0), accounts.len());
    try testing.expect(accounts.bound(1) == null and accounts.bound(2) == null);
    try testing.expectEqual(@as(usize, 0), accounts.ledger(.deferred).count);
    accounts.assertSound();
}

test "with no account free nothing charged is kept, until one is" {
    var accounts = try Accounts.init(gpa, 2, 8, 3, .{
        .held = @splat(2),
        .ledgers = @splat(.{ .count = 4, .bytes = 100, .count_per_peer = 2, .bytes_per_peer = 60 }),
    });
    defer accounts.deinit(gpa);
    for (1..4) |peer| accounts.open(peer, nodeOf(peer));
    try testing.expectEqual(@as(usize, 2), accounts.len());
    try testing.expect(accounts.bound(3) == null and !accounts.hasRoom(3, .offers));
    try testing.expectError(error.Full, accounts.charge(3, .offers));
    try testing.expectError(error.Full, accounts.reserve(.unverified, 3, 1));
    accounts.close(1);
    try testing.expect(accounts.hasRoom(3, .offers));
    try accounts.charge(3, .offers);
    accounts.release(3, .offers);
    accounts.close(3);
    accounts.close(2);
    try testing.expectEqual(@as(usize, 0), accounts.len());
}

test "gossip history is cleared of groups where they stand, in steps" {
    var history = try GossipHistory.init(gpa, 3, 3, 8);
    defer history.deinit(gpa);
    for (0..3) |window| {
        for (0..6) |tag| history.put(group(@intCast(tag)), @intCast(window));
        if (window < 2) history.shift();
    }
    const Odd = struct {
        fn keep(_: void, of: *const GroupId) bool {
            return of.key[0] % 2 == 0;
        }
    };
    var cursor: GossipHistory.Cursor = .{};
    var steps: usize = 0;
    var spent: usize = 0;
    while (true) {
        steps += 1;
        var budget: u32 = 4;
        const done = history.sweep(&cursor, &budget, {}, Odd.keep);
        spent += 4 - budget;
        // What is put between the steps moves nothing.
        history.put(group(40 + @as(u8, @intCast(steps % 2))), 1);
        if (done) break;
        try testing.expectEqual(@as(u32, 0), budget);
    }
    try testing.expect(steps >= 5 and spent <= 3 * 8);
    var batch: state.GossipBatch = .{};
    history.gossipGroupBits(&batch);
    for (batch.constSlice()) |entry| try testing.expect(entry.group.key[0] % 2 == 0 or entry.group.key[0] >= 40);
    try testing.expect(batch.len >= 3);
}

test "each joined type keeps its open groups, whatever the others open" {
    var groups = try Groups.init(gpa, 8, 0, 3);
    defer groups.deinit(gpa);
    groups.reserve = 2;
    const joined = [_]types.TypeId{ 0, 1, 2 };
    const Of = struct {
        fn group(t: types.TypeId, tag: u8) GroupId {
            return .init(t, @splat(tag), 0);
        }
    };
    // One type opens what the others' places leave: four of eight.
    var opened: usize = 0;
    for (0..8) |tag| {
        if (groups.openIn(Of.group(0, @intCast(tag)), &joined)) |_| opened += 1 else |_| {}
    }
    try testing.expectEqual(@as(usize, 4), opened);
    try testing.expect(!groups.typeRoom(0, &joined));
    // The others have theirs, and what is left over goes to whoever
    // comes.
    for (0..2) |tag| try groups.openIn(Of.group(1, @intCast(tag)), &joined);
    try testing.expect(!groups.typeRoom(1, &joined) and !groups.typeRoom(0, &joined));
    for (0..2) |tag| try groups.openIn(Of.group(2, @intCast(tag)), &joined);
    try testing.expectEqual(@as(usize, 8), groups.openCount());
    try testing.expectError(error.Full, groups.openIn(Of.group(2, 9), &joined));
    // A place given up by one type is another's only past its reserve.
    _ = groups.remove(&Of.group(1, 0));
    try testing.expect(!groups.typeRoom(0, &joined) and groups.typeRoom(1, &joined));
    // A group that is open stays so.
    try groups.openIn(Of.group(0, 0), &joined);
    try testing.expectEqual(@as(u32, 4), groups.open_of[0]);
    // A type joined alone has every place.
    var alone = try Groups.init(gpa, 8, 0, 3);
    defer alone.deinit(gpa);
    alone.reserve = 2;
    for (0..8) |tag| try alone.openIn(Of.group(5, @intCast(tag)), &.{5});
}

test "a connection that has no account yet is measured against its node's, which another connection opened" {
    var accounts = try Accounts.init(gpa, 1, 8, 3, .{
        .held = @splat(1),
        .ledgers = @splat(.{ .count = 4, .bytes = 100, .count_per_peer = 1, .bytes_per_peer = 60 }),
    });
    defer accounts.deinit(gpa);
    accounts.open(1, nodeOf(1));
    // No account is free for the node of the second connection.
    accounts.open(2, nodeOf(9));
    try testing.expect(accounts.bound(2) == null);
    accounts.close(1);
    // Its node's other connection finds one, and takes the node's share.
    accounts.open(3, nodeOf(9));
    const slot = try accounts.reserve(.deferred, 3, 10);
    try accounts.charge(3, .offers);
    try testing.expect(accounts.bound(2) == null);
    try testing.expect(!accounts.canReserve(.deferred, 2, 10));
    try testing.expect(!accounts.hasRoom(2, .offers));
    try testing.expectError(error.Full, accounts.reserve(.deferred, 2, 10));
    try testing.expectError(error.Full, accounts.charge(2, .offers));
    accounts.giveBack(.deferred, slot, 10);
    accounts.release(3, .offers);
    try testing.expect(accounts.canReserve(.deferred, 2, 10) and accounts.hasRoom(2, .offers));
    accounts.assertSound();
}

test "a node's strikes lapse one a period, keep the time towards the next, and are kept to their most" {
    const decay = types.seconds(60);
    const at: types.Timestamp = types.seconds(1000);
    var account: state.Account = .{};
    try testing.expectEqual(@as(u8, 0), account.strikesAt(at, decay));
    account.strike(at, decay, 6);
    account.strike(at + types.seconds(30), decay, 6);
    try testing.expectEqual(@as(u8, 2), account.strikesAt(at + types.seconds(59), decay));
    try testing.expectEqual(@as(u8, 1), account.strikesAt(at + types.seconds(60), decay));
    try testing.expectEqual(@as(u8, 0), account.strikesAt(at + types.seconds(120), decay));
    // A strike after one lapsed: the next lapses a period after the last
    // did, not a period after this strike.
    account.strike(at + types.seconds(90), decay, 6);
    try testing.expectEqual(@as(u8, 2), account.strikesAt(at + types.seconds(119), decay));
    try testing.expectEqual(@as(u8, 1), account.strikesAt(at + types.seconds(120), decay));
    try testing.expectEqual(@as(u8, 0), account.strikesAt(at + types.seconds(180), decay));
    // After all lapsed the count starts again.
    account.strike(at + types.seconds(400), decay, 6);
    try testing.expectEqual(@as(u8, 1), account.strikesAt(at + types.seconds(459), decay));
    for (0..10) |_| account.strike(at + types.seconds(400), decay, 6);
    try testing.expectEqual(@as(u8, 6), account.strikesAt(at + types.seconds(400), decay));
    // With no period no record is kept.
    var none: state.Account = .{};
    none.strike(at, 0, 6);
    try testing.expectEqual(@as(u8, 0), none.strikesAt(at, 0));
}
