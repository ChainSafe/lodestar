const std = @import("std");
const testing = std.testing;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const FiniteBitmap = bitmap.FiniteBitmap;
const message = @import("message.zig");
const Control = message.Control;
const Have = message.Have;
const Queued = message.Queued;
const Want = message.Want;
const support = @import("test_support.zig");
const World = support.World;
const group = support.group;
const types = @import("types.zig");
const GroupId = types.GroupId;
const PeerId = types.PeerId;

const gpa = testing.allocator;

/// The peer id of the next connection with something for its writer.
fn writable(w: *World) ?PeerId {
    const handle = w.node.nextWritablePeer() orelse return null;
    return handle.peerId();
}

fn chunkItem(of: GroupId, index: u32, solicited: bool) Queued {
    return .{ .chunk = .{ .group = of, .index = index, .solicited = solicited } };
}

fn prune(family: u16) Control {
    return .{ .prune = .{ .object_type = support.object_type, .family = family } };
}

fn expectSend(outcome: support.Node.Outcome) !support.Node.Entry {
    try testing.expect(outcome == .send);
    return outcome.send;
}

/// Every byte in flight is under a record of a connected peer, and every
/// record has its timer.
fn expectWindowTracked(w: anytype) !void {
    var tracked: usize = 0;
    var it = w.node.sends.sent.iterator();
    while (it.next()) |entry| {
        if (!w.node.slots.contains(entry.key[0])) continue;
        tracked += entry.value.bytes;
        try testing.expect(w.node.timers.isArmed(entry.value.timer));
    }
    try testing.expectEqual(tracked, w.node.sends.in_flight);
    var by_peer: usize = 0;
    for (w.node.sends.in_flight_of) |bytes| by_peer += bytes;
    try testing.expectEqual(by_peer, w.node.sends.in_flight);
}

fn world(config: types.NodeConfig, peers: PeerId) !World {
    var w = try World.init(gpa, config);
    errdefer w.deinit(gpa);
    for (1..peers + 1) |peer| try w.link(peer);
    return w;
}

test "control leaves as one entry ahead of the chunks, urgent first" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{ .family = 1 }), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{ .family = 2 }), false));
    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(g, .singleton(0), false, false)), true));
    try testing.expect(w.node.enqueue(1, .fromGraft(.{ .family = 3 }), true));
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expectEqual(@as(?PeerId, 1), writable(&w));

    const urgent = try expectSend(w.next(1));
    try testing.expect(urgent.chunk == null);
    try testing.expectEqual(@as(usize, 1), urgent.haves.len);
    try testing.expectEqual(@as(usize, 1), urgent.grafts.len);
    const chunk = try expectSend(w.next(1));
    try testing.expectEqual(@as(u32, 0), chunk.chunk.?.index);
    try testing.expect(chunk.solicited and !chunk.first_of_group);
    const control = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, 2), control.prunes.len);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expectEqual(@as(?PeerId, null), writable(&w));
    try testing.expect(!w.node.enqueue(5, .fromPrune(.{}), false));
}

test "the first unsolicited chunk of a group to a peer is marked" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    try w.store(g, 1, 10);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, false), false));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 1, false), false));
    const first = try expectSend(w.next(1));
    const second = try expectSend(w.next(1));
    try testing.expect(first.first_of_group and !second.first_of_group);
    try testing.expect(w.node.pairs.sentTo(.{ 1, g }).?.eql(&Bitmap.fromIndices(&.{ 0, 1 })));
}

test "the rarest chunk leaves first, and a source's own before any" {
    var w = try world(support.smallConfig(), 3);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..3) |index| try w.store(g, @intCast(index), 10);
    try w.node.holders.insert(.{ g, 0 }, 2);
    try w.node.holders.insert(.{ g, 0 }, 3);
    try w.node.holders.insert(.{ g, 2 }, 2);
    for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), false), false));
    try testing.expectEqual(@as(usize, 1), w.node.chooseNormalIndex(1));

    // Index 2 was not received nor rebuilt: it is ours as the source.
    w.node.groups.clearBit(g, .received, 2);
    try testing.expect(w.node.ownChunk(&chunkItem(g, 2, false)));
    try testing.expect(!w.node.ownChunk(&chunkItem(g, 2, true)));
    try testing.expectEqual(@as(usize, 2), w.node.chooseNormalIndex(1));
    try testing.expectEqual(@as(u32, 2), (try expectSend(w.next(1))).chunk.?.index);
    try testing.expectEqual(@as(u32, 1), (try expectSend(w.next(1))).chunk.?.index);
    try testing.expectEqual(@as(u32, 0), (try expectSend(w.next(1))).chunk.?.index);
}

test "the window line skips a writer mid-write" {
    var config = support.smallConfig();
    config.chunk_bytes = 32;
    const window: u32 = @intCast(config.windowBytes());
    var w = try world(config, 3);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, window);
    for (1..4) |peer| try testing.expect(w.node.enqueue(peer, chunkItem(g, 0, false), false));

    // Peer 1 fills the window; peers 2 and 3 join the line in order.
    _ = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, window), w.node.sends.in_flight);
    try testing.expect(w.next(2) == .wait);
    try testing.expect(w.next(3) == .wait);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(2)) and !w.node.hasPending(w.node.slots.stamp(3)));

    // Peer 2 is mid-write when the window is full: nobody is woken.
    w.node.setWriting(w.node.slots.stamp(2), true);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(2)) and !w.node.hasPending(w.node.slots.stamp(3)));

    // Freeing peer 1's room skips peer 2 and wakes peer 3.
    _ = w.node.sends.windowRelease(1, g, 0, &w.node.timers);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(2)) and w.node.hasPending(w.node.slots.stamp(3)));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expectEqual(@as(usize, 0), w.node.timers.len());

    // Peer 3 takes the room while peer 2 keeps its place in line.
    _ = try expectSend(w.next(3));
    try testing.expect(w.node.sends.inLine(2) and !w.node.sends.inLine(3));
    try expectWindowTracked(&w);

    // Peer 2 finishes its write and peer 3's room frees: peer 2 is woken.
    w.node.setWriting(w.node.slots.stamp(2), false);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(2)));
    _ = w.node.sends.windowRelease(3, g, 0, &w.node.timers);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(2)));

    // Behind peer 2 in line with room free, peer 3 waits; when peer 2
    // starts a write, peer 3 is woken.
    try testing.expect(w.node.enqueue(3, chunkItem(g, 0, false), false));
    try testing.expect(w.next(3) == .wait);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(3)));
    w.node.setWriting(w.node.slots.stamp(2), true);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(3)));
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(?PeerId, 3), writable(&w));
    _ = try expectSend(w.next(3));
}

test "a write that times out gives its bytes back, and a holding does sooner" {
    var config = support.smallConfig();
    config.chunk_bytes = 32;
    const window: u32 = @intCast(config.windowBytes());
    var w = try world(config, 2);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, window);
    try w.store(g, 1, window);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expect(w.node.enqueue(2, chunkItem(g, 1, true), false));
    _ = try expectSend(w.next(1));
    try testing.expect(w.next(2) == .wait);
    try testing.expectEqual(@as(?types.Timestamp, w.now + config.window_timeout), w.node.nextDeadline());

    try testing.expectEqual(@as(u32, 0), w.advance(config.window_timeout - 1, 8).fired);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(2)));
    try testing.expectEqual(@as(u32, 1), w.advance(1, 8).fired);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.sends.sent.isEmpty());
    try testing.expect(w.node.hasPending(w.node.slots.stamp(2)));

    _ = try expectSend(w.next(2));
    _ = w.node.sends.windowRelease(2, g, 1, &w.node.timers);
    try testing.expectEqual(@as(?types.Timestamp, null), w.node.nextDeadline());
    try testing.expectEqual(@as(u32, 0), w.advance(config.window_timeout * 2, 8).fired);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
}

test "one chunk larger than the window still leaves when nothing is in flight" {
    var config = support.smallConfig();
    config.chunk_bytes = 32;
    const window: u32 = @intCast(config.windowBytes());
    var w = try world(config, 1);
    defer w.deinit(gpa);
    try w.store(group(1), 0, window * 3);
    try w.store(group(1), 1, 1);
    try testing.expect(w.node.enqueue(1, chunkItem(group(1), 0, true), false));
    try testing.expect(w.node.enqueue(1, chunkItem(group(1), 1, true), false));
    w.node.config.rarest_enabled = false;
    _ = try expectSend(w.next(1));
    try testing.expect(w.next(1) == .wait);
}

test "every write is tracked: a second copy in flight adds to the first's record" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 2), w.drain(1));
    try testing.expectEqual(@as(usize, 1), w.node.sends.sent.len());
    try testing.expectEqual(@as(usize, 200), w.node.sends.sent.get(.{ 1, g, 0 }).?.bytes);
    try testing.expectEqual(@as(usize, 200), w.node.sends.in_flight);
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try expectWindowTracked(&w);
    _ = w.advance(w.node.config.window_timeout, 8);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
}

test "a write that cannot be tracked waits: no record, or no timer" {
    inline for (.{ "max_sent", "max_timers" }) |limit| {
        var config = support.smallConfig();
        @field(config.capacities, limit) = 1;
        var w = try world(config, 2);
        defer w.deinit(gpa);
        const g = group(1);
        try w.store(g, 0, 10);
        try w.store(g, 1, 10);
        try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
        try testing.expect(w.node.enqueue(2, chunkItem(g, 1, true), false));
        _ = try expectSend(w.next(1));
        try testing.expect(w.next(2) == .wait);
        try testing.expectEqual(@as(usize, 10), w.node.sends.in_flight);
        try testing.expect(w.node.sends.inLine(2));
        _ = w.advance(config.window_timeout, 8);
        try testing.expect(w.node.hasPending(w.node.slots.stamp(2)));
        _ = try expectSend(w.next(2));
        try testing.expectEqual(@as(usize, 1), w.node.sends.sent.len());
    }
}

test "a chunk of no bytes is tracked too" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    try w.store(group(1), 0, 0);
    try testing.expect(w.node.enqueue(1, chunkItem(group(1), 0, true), false));
    _ = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, 1), w.node.sends.sent.len());
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
}

test "a queued chunk is not written to a peer that holds it" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 50);
    try testing.expect(w.node.enqueue(2, chunkItem(g, 0, true), false));
    try w.node.pairs.setPeerHas(.{ 2, g }, .{ .bits = .singleton(0), .ttl = 3 });
    try testing.expectEqual(@as(usize, 0), w.drain(2));
    try testing.expect(w.node.sends.queue.get(2).?.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.sends.sent.isEmpty());
}

test "a probe is answered past what the peer holds only against a claim sent to it" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 50);
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(0), .ttl = 3 });

    try testing.expect(try w.node.addProbeAnswer(1, g, 0, w.node.groups.token(&g).?));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 0), w.drain(1));
    try testing.expect(w.node.probe_answers.isEmpty());

    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(g, .singleton(0), true, false)), true));
    try testing.expectEqual(@as(usize, 0), w.drain(1));
    try testing.expect(w.node.pairs.claimSent(.{ 1, g }, w.node.groups.get(&g).?.generation));
    try testing.expect(try w.node.addProbeAnswer(1, g, 0, w.node.groups.token(&g).?));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    try testing.expect(w.node.probe_answers.isEmpty());
}

test "an unsolicited chunk is not written to a peer projected to decode" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    w.codec.k = 2;
    const g = group(1);
    for (0..4) |index| try w.store(g, @intCast(index), 10);
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(7), .ttl = 3 });
    try testing.expect(!w.node.projected(1, &g));
    for (0..4) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), false), false));
    // One held and one sent at FAN_IN two reach K: the rest stay.
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    try testing.expect(w.node.projected(1, &g));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 3, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
}

/// The asks of `indices` of `g` are reserved for `peer`, as `mayAsk` leaves
/// them: an offer's ask is written while it is the one reserved for its
/// peer.
fn reserve(w: anytype, peer: types.PeerId, g: GroupId, indices: []const u32) !void {
    for (indices) |index| try w.node.reserveAsk(.init(g, index), peer, 100, w.now + 1);
}

test "an ask starts its promise when it is written, or is not written" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    var bits: FiniteBitmap = .fromIndices(&.{ 0, 3 });
    _ = bits.setChecked(4);
    var want: Want = .initPullAsk(.init(g, 3));
    want.bits = bits;
    try reserve(&w, 1, g, &.{ 0, 3, 4 });
    try testing.expect(w.node.enqueue(1, .fromWant(want), false));
    try testing.expect(w.node.promises.isEmpty());
    const entry = try expectSend(w.next(1));
    // Index 0 is held: it is not asked for.
    try testing.expect(entry.wants.data[0].bits.eql(&FiniteBitmap.fromIndices(&.{ 3, 4 })));
    // The reservation is the promise's from the write, to the promise's end.
    const held = w.node.reserved.get(.init(g, 3)).?;
    try testing.expect(held.held.state == .promised);
    try testing.expectEqual(w.now + w.policy.type_params.promise, held.deadline);
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(1, .promises));
    try testing.expectEqual(@as(usize, 2), w.node.timers.len());
    const token = w.node.promises.get(.init(g, 3), 1).?;
    try testing.expectEqual(@as(?types.Timestamp, w.now + w.policy.type_params.promise), w.node.timers.deadlineOf(token));

    // An offer's ask that is not the one reserved for the peer is not
    // written: it was taken back, or the index is another's now.
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 9))), false));
    try reserve(&w, 2, g, &.{8});
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 8))), false));
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(usize, 2), w.node.promises.len());
    try testing.expect(w.node.reserved.get(.init(g, 8)).?.held.state == .queued);

    // A standing request tracks no promise.
    try testing.expect(w.node.enqueue(1, .fromWant(.initStanding(g, .singleton(5))), false));
    _ = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, 2), w.node.promises.len());

    // With the group gated the ask is not written.
    w.node.groups.getMut(&g).?.stop_pull = true;
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 6))), false));
    try testing.expect(w.next(1) == .empty);

    // The promise's timer fires into the handler, once.
    try testing.expectEqual(@as(u32, 2), w.advance(w.policy.type_params.promise, 8).fired);
    try testing.expectEqual(@as(u32, 0), w.advance(w.policy.type_params.promise, 8).fired);
}

test "an ask whose promise has no timer is not written" {
    var config = support.smallConfig();
    config.capacities.max_timers = 1;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.open(g);
    var want: Want = .initPullAsk(.init(g, 3));
    _ = want.bits.setChecked(4);
    try reserve(&w, 1, g, &.{ 3, 4, 5 });
    try testing.expect(w.node.enqueue(1, .fromWant(want), false));
    const entry = try expectSend(w.next(1));
    try testing.expectEqual(@as(u32, 1), entry.wants.data[0].bits.popcount());
    try testing.expectEqual(@as(usize, 1), w.node.promises.len());
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 5))), false));
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(usize, 1), w.node.promises.len());
}

test "a promise's timer does not outlive its group" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    w.policy.type_params.promise = types.seconds(100);
    const g = group(1);
    try w.open(g);
    w.node.groups.getMut(&g).?.deadline = w.now + 5;
    try reserve(&w, 1, g, &.{3});
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 3))), false));
    _ = try expectSend(w.next(1));
    try testing.expectEqual(@as(?types.Timestamp, w.now + 5), w.node.nextDeadline());
    try w.node.armPromise(.init(g, 3), 1, w.now + 2, w.now);
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try testing.expectEqual(@as(?types.Timestamp, w.now + 2), w.node.nextDeadline());

    const other = group(2);
    try reserve(&w, 1, other, &.{0});
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(other, 0))), false));
    _ = try expectSend(w.next(1));
    const token = w.node.promises.get(.init(other, 0), 1).?;
    try testing.expectEqual(@as(?types.Timestamp, w.now + w.node.config.group_ttl), w.node.timers.deadlineOf(token));
}

test "what a group of another type asks reaches no catalog" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const other = GroupId.init(9, @splat(1), 0);
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(other, 3))), false));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(w.node.promises.isEmpty());
}

test "offers owed are never dropped within a peer's share, and leave lowest group first" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const share = w.node.sends.owed.share;
    try testing.expectEqual(@as(usize, 8), share);
    for (0..share) |tag| {
        const g = group(@intCast(share - tag));
        try w.open(g);
        try w.node.owe(1, g, .singleton(@intCast(tag)));
    }
    try testing.expectError(error.Full, w.node.owe(1, group(100), .singleton(1)));
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    const entry = try expectSend(w.next(1));
    try testing.expectEqual(share, entry.haves.len);
    for (entry.haves.constSlice(), 1..) |have, tag| {
        try testing.expect(have.offer);
        try testing.expect(have.group.eql(&group(@intCast(tag))));
    }
    try testing.expect(!w.node.sends.owed.any(1));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(w.node.pairs.offeredTo(.{ 1, group(1) }) != null);
}

test "an offer owed is cut to what the peer lacks and was not pushed" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(1), .ttl = 3 });
    try w.node.pairs.setPushed(.{ 1, g }, .{ .bits = .singleton(2), .ttl = 3 });
    try w.node.owe(1, g, .fromIndices(&.{ 0, 1, 2, 3 }));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    const entry = try expectSend(w.next(1));
    try testing.expect(entry.chunk != null);
    try testing.expect(entry.haves.data[0].bits.eql(&FiniteBitmap.singleton(3)));

    try w.node.owe(1, g, .fromIndices(&.{ 1, 2 }));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(!w.node.sends.hasOwedOffers(1));
}

test "offers owed of single chunks are kept in a ring, the oldest going first" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    w.codec.n = 1;
    w.codec.k = 1;
    for (0..6) |tag| try w.store(group(@intCast(tag)), 0, 10);
    for (0..6) |tag| {
        try w.node.owe(2, group(@intCast(tag)), .singleton(0));
        try w.node.owe(2, group(@intCast(tag)), .singleton(0));
    }
    try testing.expect(!w.node.sends.owed.any(2));
    const queue = w.node.sends.queue.get(2).?;
    try testing.expectEqual(@as(usize, 4), queue.owed_single.len);
    try testing.expect(queue.owed_single.front().?.group.eql(&group(2)));
    try testing.expect(w.node.sends.hasOwedOffers(2));
    const entry = try expectSend(w.next(2));
    try testing.expectEqual(@as(usize, 4), entry.haves.len);
    try testing.expect(!w.node.sends.hasOwedOffers(2));
}

test "an answer a full queue refuses is owed, and leaves as the queue empties" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..3) |index| try w.store(g, @intCast(index), 10);
    for (0..64) |family| {
        if (!w.node.sends.send(1, .{ .control = prune(@intCast(family)) }, false)) break;
    }
    w.node.respond(1, &.{}, &.{ .{ g, 2 }, .{ g, 0 }, .{ g, 5 } }, &.{});
    try testing.expect(w.node.sends.hasOwedAnswers(1));
    try testing.expectEqual(@as(usize, 2), w.drain(1));
    try testing.expect(!w.node.sends.hasOwedAnswers(1));
    try testing.expect(w.node.sends.sent.containsKey(.{ 1, g, 0 }));
    try testing.expect(w.node.sends.sent.containsKey(.{ 1, g, 2 }));
    try testing.expectEqual(@as(u64, 0), w.node.sends.dropped_answers);
}

test "answers owed to one peer leave room for another, and one past the share is counted" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    const pairs = w.node.config.capacities.max_owed_pairs;
    var refused: u64 = 0;
    for (0..pairs + 10) |tag| {
        if (w.node.sends.oweAnswer(1, group(@intCast(tag)), 1, false)) |_| {} else |_| refused += 1;
    }
    try testing.expectEqual(@as(u64, pairs + 10 - w.node.sends.owed_answers.share), refused);
    try testing.expectEqual(refused, w.node.sends.dropped_answers);
    _ = try w.node.sends.oweAnswer(2, group(0), 1, false);
    try testing.expect(w.node.sends.owed_answers.any(2));
}

fn sendOurJoin(w: *World, peer: PeerId) !bool {
    const slot = w.node.slots.getMut(peer).?;
    _ = try slot.join_recv.put(support.object_type, w.policy.join);
    _ = try slot.join_sent.put(support.object_type, w.policy.join);
    const owed = w.node.sends.sendRelation(peer, .{ .join = w.policy.join });
    w.node.relink(peer, support.object_type);
    return owed;
}

fn drainJoins(w: *World, peer: PeerId) usize {
    var joins: usize = 0;
    for (0..256) |_| {
        switch (w.next(peer)) {
            .send => |entry| joins += entry.joins.len,
            else => return joins,
        }
    }
    unreachable;
}

test "a link waits for our owed join" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    try w.connect(2);
    for (0..64) |_| {
        if (!w.node.sends.send(2, .{ .control = prune(0) }, false)) break;
    }
    try testing.expect(try sendOurJoin(&w, 2));
    try testing.expect(w.node.joinSent(2, support.object_type) != null);
    try testing.expect(w.node.sends.joinOwed(2, support.object_type));
    try testing.expect(!w.node.isLinked(2, support.object_type));
    try testing.expectEqual(@as(usize, 1), drainJoins(&w, 2));
    try testing.expect(w.node.isLinked(2, support.object_type));
}

test "a join is owed past the owed relations" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    try w.connect(2);
    for (0..64) |_| {
        if (!w.node.sends.send(2, .{ .control = prune(std.math.maxInt(u16) - 1) }, false)) break;
    }
    const room = w.node.config.capacities.max_queue_entries_per_peer;
    for (0..room) |family| {
        try testing.expect(w.node.sends.sendRelation(2, prune(@intCast(family))));
        // A repeat of the last one owed takes no room.
        try testing.expect(w.node.sends.sendRelation(2, prune(@intCast(family))));
    }
    const queue = w.node.sends.queue.get(2).?;
    try testing.expectEqual(room, queue.owed_relations.len);
    try testing.expect(!w.node.sends.sendRelation(2, prune(std.math.maxInt(u16))));

    // Our JOIN is owed behind them, and the link waits for it.
    try testing.expect(try sendOurJoin(&w, 2));
    try testing.expectEqual(room + 1, queue.owed_relations.len);
    try testing.expect(!w.node.isLinked(2, support.object_type));
    try testing.expectEqual(@as(usize, 1), drainJoins(&w, 2));
    try testing.expect(w.node.isLinked(2, support.object_type));
    try testing.expect(queue.owed_relations.isEmpty());
}

test "a holding merges into one that waits, and asks are cut while they wait" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.open(g);
    const first: Have = .initHolding(g, .singleton(1), false, false);
    const more: Have = .initHolding(g, .singleton(2), true, true);
    try testing.expect(!w.node.sends.mergeWaiting(1, &more));
    try testing.expect(w.node.enqueue(1, .fromHave(first), true));
    try testing.expect(w.node.sends.mergeWaiting(1, &more));
    try testing.expect(!w.node.sends.mergeWaiting(1, &.initHolding(group(2), .singleton(2), false, false)));

    var want: Want = .initPullAsk(.init(g, 3));
    _ = want.bits.setChecked(4);
    try testing.expect(w.node.enqueue(1, .fromWant(want), false));
    try testing.expect(w.node.enqueue(1, .fromWant(.initStanding(g, .singleton(3))), false));
    try testing.expect(w.node.sends.askWaiting(1, .init(g, 4)));
    try testing.expect(w.node.outstanding(1, .init(g, 4)));
    w.node.sends.cancelAsks(1, g, &Bitmap.fromIndices(&.{ 3, 4 }));
    try testing.expect(!w.node.sends.askWaiting(1, .init(g, 4)));
    try testing.expect(w.node.sends.askWaiting(1, .init(g, 3)));

    const holding = try expectSend(w.next(1));
    try testing.expect(holding.haves.data[0].bits.eql(&FiniteBitmap.fromIndices(&.{ 1, 2 })));
    try testing.expect(holding.haves.data[0].claim_all and holding.haves.data[0].complete);
    const standing = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, 1), standing.wants.len);
    try testing.expect(standing.wants.data[0].standing);
}

test "what waits of a cancelled group is never written, and its holdings still leave" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    const dead = group(1);
    const kept = group(2);
    try w.store(dead, 0, 10);
    try w.store(dead, 1, 10);
    try w.store(kept, 0, 10);
    try testing.expect(w.node.enqueue(1, chunkItem(dead, 0, true), false));
    try testing.expect(w.node.enqueue(1, chunkItem(kept, 0, true), false));
    try testing.expect(w.node.enqueue(1, .fromHave(.initOffer(dead, .singleton(1))), false));
    try testing.expect(w.node.enqueue(1, .fromWant(.initDirect(dead, .singleton(5))), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{}), false));
    try testing.expect(w.node.enqueue(1, .fromHave(.initOffer(dead, .singleton(1))), true));
    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(dead, .singleton(0), false, false)), true));
    try w.node.owe(1, dead, .singleton(1));
    _ = try w.node.sends.oweAnswer(1, dead, 1, false);
    try testing.expect(w.node.enqueue(2, chunkItem(dead, 0, true), false));

    try w.node.sends.cancelGroup(dead, 1);

    var chunks: usize = 0;
    var holdings: usize = 0;
    var prunes: usize = 0;
    for (0..32) |_| {
        const entry = switch (w.next(1)) {
            .send => |entry| entry,
            else => break,
        };
        if (entry.chunk) |chunk| {
            chunks += 1;
            try testing.expect(chunk.group.eql(&kept));
        }
        for (entry.haves.constSlice()) |have| {
            try testing.expect(!have.offer);
            holdings += 1;
        }
        try testing.expectEqual(@as(usize, 0), entry.wants.len);
        prunes += entry.prunes.len;
    }
    try testing.expectEqual(@as(usize, 1), chunks);
    try testing.expectEqual(@as(usize, 1), holdings);
    try testing.expectEqual(@as(usize, 1), prunes);
    try testing.expect(!w.node.sends.hasOwedOffers(1) and !w.node.sends.hasOwedAnswers(1));

    // Peer 2 has not written since: its lane still holds the item, which
    // is not live, and is cleared when it writes.
    const lane = &w.node.sends.queue.get(2).?.normal;
    try testing.expectEqual(@as(usize, 1), lane.len);
    try testing.expect(!w.node.sends.live(&lane.constSlice()[0]));
    try testing.expect(w.next(2) == .empty);
    try testing.expectEqual(@as(usize, 0), lane.len);

    // What is queued of the group after the cancellation is a later
    // epoch's, and leaves.
    try testing.expect(w.node.enqueue(1, chunkItem(dead, 1, true), false));
    try w.node.owe(1, dead, .singleton(3));
    const entry = try expectSend(w.next(1));
    try testing.expect(entry.chunk.?.group.eql(&dead));
    try testing.expectEqual(@as(usize, 1), entry.haves.len);
}

test "a cancellation with no room is refused, and cancels nothing of another group" {
    var config = support.smallConfig();
    config.capacities.max_groups = 1;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const bystander = group(9);
    try w.store(bystander, 0, 10);
    try testing.expect(w.node.enqueue(1, chunkItem(bystander, 0, true), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{}), false));
    for (1..3) |tag| try w.node.sends.cancelGroup(group(@intCast(tag)), 1);
    try testing.expect(!w.node.sends.canCancel(&group(3)));
    try testing.expectError(error.Full, w.node.sends.cancelGroup(group(3), 1));
    try testing.expectEqual(@as(usize, 2), w.node.sends.cancelled.len());
    // The group that was not cancelled is live, and so is the bystander.
    try testing.expect(w.node.sends.liveEpoch(&group(3), 1));
    try testing.expect(!w.node.sends.liveEpoch(&group(2), 1));

    const entry = try expectSend(w.next(1));
    try testing.expect(entry.chunk.?.group.eql(&bystander));
    try testing.expectEqual(@as(usize, 1), (try expectSend(w.next(1))).prunes.len);
    try testing.expect(w.next(1) == .empty);
}

test "writers take turns" {
    var w = try world(support.smallConfig(), 3);
    defer w.deinit(gpa);
    for (1..4) |peer| {
        for (0..2) |family| try testing.expect(w.node.enqueue(peer, .fromPrune(.{ .family = @intCast(family) }), true));
    }
    try testing.expectEqual(@as(?PeerId, 1), writable(&w));
    try testing.expectEqual(@as(?PeerId, 2), writable(&w));
    w.node.setWriting(w.node.slots.stamp(3), true);
    try testing.expectEqual(@as(?PeerId, 1), writable(&w));
    w.node.setWriting(w.node.slots.stamp(3), false);
    try testing.expectEqual(@as(?PeerId, 2), writable(&w));
    try testing.expectEqual(@as(?PeerId, 3), writable(&w));
    _ = w.drain(2);
    try testing.expectEqual(@as(?PeerId, 1), writable(&w));
    try testing.expectEqual(@as(?PeerId, 3), writable(&w));
}

test "a slow link is offered no more of a coded group than it lacks" {
    var config = support.smallConfig();
    config.link_adaptive = true;
    config.slow_offer_pct = 50;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    w.codec.k = 4;
    const g = group(1);
    try w.store(g, 0, 10);
    w.node.setLinkSlow(w.node.slots.stamp(1), true);
    try testing.expect(w.node.linkSlow(1));
    try w.node.pairs.setSentTo(.{ 1, g }, .singleton(7));
    try w.node.owe(1, g, .fromIndices(&.{ 1, 2, 3, 4, 5, 6 }));
    const entry = try expectSend(w.next(1));
    try testing.expect(entry.haves.data[0].bits.eql(&FiniteBitmap.fromIndices(&.{ 1, 2, 3 })));
}

test "the window's bytes are tracked through a run of writes, holdings, timeouts and closes" {
    var config = support.smallConfig();
    config.chunk_bytes = 64;
    var w = try world(config, 4);
    defer w.deinit(gpa);
    var rng = @import("rng.zig").SplitMix64.init(0xf10);
    const g = group(1);
    for (0..8) |index| try w.store(g, @intCast(index), @intCast(40 + 30 * index));

    for (0..4000) |_| {
        const peer: PeerId = 1 + rng.nextU64() % 4;
        const index: u32 = @intCast(rng.nextU64() % 8);
        switch (rng.nextU64() % 10) {
            0, 1, 2 => _ = w.node.enqueue(peer, chunkItem(g, index, rng.nextU64() % 2 == 0), false),
            3, 4, 5 => _ = w.next(peer),
            6 => _ = w.node.sends.windowRelease(peer, g, index, &w.node.timers),
            7 => _ = w.advance(config.window_timeout / 3, 1 + @as(u32, @intCast(rng.nextU64() % 4))),
            8 => w.node.setWriting(w.node.slots.stamp(peer), rng.nextU64() % 2 == 0),
            else => {
                if (w.node.slots.contains(peer)) {
                    if (rng.nextU64() % 4 == 0) w.node.disconnectPeer(w.node.slots.stamp(peer), w.now);
                } else if (w.node.peerFree(peer)) {
                    try w.link(peer);
                } else {
                    try testing.expectError(error.PeerClosing, w.connect(peer));
                }
            },
        }
        try expectWindowTracked(&w);
        if (w.node.sends.in_flight == 0 and w.node.sends.sent.isEmpty()) {
            // With the window free the first writer in line that can write
            // has been woken.
            var it = w.node.sends.waiters.iterator();
            while (it.next()) |waiter| {
                if (w.node.sends.isWriting(waiter.*)) continue;
                try testing.expect(w.node.hasPending(w.node.slots.stamp(waiter.*)));
                break;
            }
        }
    }
    w.settle();
    for (1..5) |peer| {
        if (!w.node.slots.contains(peer)) try w.link(peer);
        w.node.setWriting(w.node.slots.stamp(peer), false);
    }
    for (0..200) |_| {
        _ = w.advance(config.window_timeout, 64);
        var idle = true;
        for (1..5) |peer| {
            if (w.next(peer) != .empty) idle = false;
        }
        if (idle and w.node.sends.in_flight == 0) break;
    } else return error.TestUnexpectedResult;
    try testing.expect(w.node.sends.sent.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.sends.waiters.len);
}

test "a writer's call is bounded: answers the peer holds since are passed over in steps, and none owed is lost" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    // More answers owed than one call looks at, all but the last of chunks
    // the peer has reported holding since.
    const last = group(8);
    for (0..8) |tag| {
        const g = group(@intCast(tag + 1));
        for (0..10) |index| {
            try w.store(g, @intCast(index), 10);
            _ = try w.node.sends.oweAnswer(1, g, @intCast(index), false);
        }
        try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .allBits(if (tag == 7) 9 else 64), .ttl = 3 });
    }
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    var again: usize = 0;
    var sent: usize = 0;
    for (0..64) |_| {
        switch (w.next(1)) {
            .again => {
                again += 1;
                try testing.expect(w.node.hasPending(w.node.slots.stamp(1)) and w.node.sends.hasOwedAnswers(1));
                try testing.expectEqual(@as(?PeerId, 1), writable(&w));
            },
            .send => |entry| {
                sent += 1;
                try testing.expect(entry.chunk.?.group.eql(&last) and entry.chunk.?.index == 9);
            },
            .wait => return error.TestUnexpectedResult,
            .empty => break,
        }
    }
    try testing.expect(again >= 1);
    try testing.expectEqual(@as(usize, 1), sent);
    try testing.expect(!w.node.sends.hasOwedAnswers(1) and !w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expectEqual(@as(u64, 0), w.node.sends.dropped_answers);
}

test "a writer that looks at one item a call still writes everything" {
    var config = support.smallConfig();
    config.writer_steps = 1;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..6) |index| {
        try w.store(g, @intCast(index), 10);
        try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    }
    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .fromIndices(&.{ 0, 2, 4 }), .ttl = 3 });
    try w.node.owe(1, g, .singleton(7));
    const sent = w.take(1);
    try testing.expectEqual(@as(usize, 3), sent.chunks);
    try testing.expect(sent.pushed.eql(&Bitmap.fromIndices(&.{ 1, 3, 5 })));
    try testing.expectEqual(@as(usize, 1), sent.offers);
    try testing.expect(w.next(1) == .empty and !w.node.hasPending(w.node.slots.stamp(1)));
}

test "the urgent lane takes control only" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    // A chunk there would leave with no window room taken and no record.
    try testing.expect(!w.node.enqueue(1, chunkItem(g, 0, true), true));
    try testing.expect(w.node.sends.queue.get(1).?.urgent.isEmpty() and !w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    try testing.expectEqual(@as(usize, 10), w.node.sends.in_flight);
    try expectWindowTracked(&w);
}

test "one peer holds its share of the window at most, and holds up no other" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    var w = try world(config, 2);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..6) |index| try w.store(g, @intCast(index), quarter);
    for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    for (3..5) |index| try testing.expect(w.node.enqueue(2, chunkItem(g, @intCast(index), true), false));

    // The peer reports nothing: half the window is the most it holds.
    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    try testing.expect(w.next(1) == .wait);
    try testing.expectEqual(@as(usize, 2 * quarter), w.node.sends.in_flight_of[1]);
    // It waits on its own share, outside the line the others wait in.
    try testing.expect(!w.node.sends.inLine(1) and !w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(2) == .send and w.next(2) == .send);
    try testing.expect(w.next(2) == .empty);
    try expectWindowTracked(&w);

    // What frees its own room wakes it: here the timeout of its writes.
    _ = w.advance(config.window_timeout, 16);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .send);
    try testing.expectEqual(@as(usize, quarter), w.node.sends.in_flight);
    try expectWindowTracked(&w);
}

test "one peer holds its share of the records of what is in flight at most" {
    var config = support.smallConfig();
    config.capacities.max_sent_per_peer = 2;
    var w = try world(config, 2);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..4) |index| try w.store(g, @intCast(index), 1);
    for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    try testing.expect(w.node.enqueue(2, chunkItem(g, 3, true), false));
    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    try testing.expect(w.next(1) == .wait);
    try testing.expectEqual(@as(usize, 2), w.node.sends.sent_of[1]);
    try testing.expect(!w.node.sends.inLine(1));
    try testing.expect(w.next(2) == .send);
    // A holding of the peer's frees a record, and wakes its writer.
    w.node.holdingReleases(1, g, &.singleton(0), w.catalog());
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .send);
    try testing.expectEqual(@as(usize, 2), w.node.sends.sent_of[1]);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try testing.expectEqual(@as(usize, 0), w.node.sends.sent_of[1]);
    try expectWindowTracked(&w);
}

test "window room is taken with checked arithmetic" {
    var config = support.smallConfig();
    config.window_enabled = false;
    var w = try world(config, 2);
    defer w.deinit(gpa);
    const huge = std.math.maxInt(usize) - 5;
    try testing.expect(w.node.sends.acquireRoom(1, huge, .free, w.now));
    // The sum is past `usize`: it fits no window, and nothing wraps.
    try testing.expect(!w.node.sends.acquireRoom(2, 10, .free, w.now));
    try testing.expect(w.node.sends.inLine(2));
    try testing.expectEqual(huge, w.node.sends.in_flight);
    w.node.sends.freeRoom(1, huge);
    try testing.expect(w.node.sends.acquireRoom(2, 10, .free, w.now));
    w.node.sends.freeRoom(2, 10);
}

test "a claim of a whole group leaves only with its record, under the group's record of the time" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    const claim: Queued = .fromHave(.initHolding(g, .singleton(0), true, false));

    // The peer's share of the pairs is full: the claim has no record, and
    // is not made. The holding leaves without it.
    const share = w.node.pairs.share.records;
    for (0..share) |tag| try w.node.pairs.setOfferAt(.{ 1, group(@intCast(100 + tag)) }, w.now);
    try testing.expect(w.node.enqueue(1, claim, true));
    var sent = w.take(1);
    try testing.expect(sent.holdings == 1 and !sent.claim_all);
    try testing.expectEqual(@as(u64, 1), w.node.claims_unsent);
    const generation = w.node.groups.get(&g).?.generation;
    try testing.expect(!w.node.pairs.claimSent(.{ 1, g }, generation));

    _ = w.node.pairs.takeOffered(.{ 1, group(100) });
    try testing.expect(w.node.enqueue(1, claim, true));
    sent = w.take(1);
    try testing.expect(sent.claim_all and w.node.pairs.claimSent(.{ 1, g }, generation));

    // A holding that waits past its group's end still leaves, without the
    // claim, and leaves no record of one behind the pass that cleared the
    // pair: a later group of the id has no claim made to the peer.
    try testing.expect(w.node.enqueue(1, claim, true));
    try w.node.retireGroup(g, w.now);
    w.settle();
    try testing.expect(!w.node.pairs.recs.containsKey(.{ 1, g }));
    sent = w.take(1);
    try testing.expect(sent.holdings == 1 and !sent.claim_all);
    try testing.expect(!w.node.pairs.recs.containsKey(.{ 1, g }));
    _ = w.node.tombstones.remove(g);
    try w.store(g, 0, 10);
    const later = w.node.groups.get(&g).?.generation;
    try testing.expect(later != generation and !w.node.pairs.claimSent(.{ 1, g }, later));
}

test "what a full ring of single chunks lets go is counted, and told for an answer" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const ring = w.node.config.capacities.max_owed_single_per_peer;
    for (0..ring) |tag| {
        try testing.expectEqual(.kept, try w.node.sends.oweAnswer(1, group(@intCast(tag + 1)), 0, true));
        try w.node.sends.owe(1, group(@intCast(tag + 1)), .singleton(0), true);
    }
    try testing.expectEqual(.kept, try w.node.sends.oweAnswer(1, group(1), 0, true));
    try testing.expectEqual(.displaced, try w.node.sends.oweAnswer(1, group(90), 0, true));
    try testing.expectEqual(@as(u64, 1), w.node.sends.dropped_answers);
    try w.node.sends.owe(1, group(90), .singleton(0), true);
    try testing.expectEqual(@as(u64, 1), w.node.sends.dropped_offers);

    // An offer past the peer's share of the pairs is refused, and counted.
    const share = w.node.sends.owed.share;
    for (0..share) |tag| try w.node.sends.owe(1, group(@intCast(20 + tag)), .singleton(1), false);
    try testing.expectError(error.Full, w.node.sends.owe(1, group(99), .singleton(1), false));
    try testing.expectEqual(@as(u64, 2), w.node.sends.dropped_offers);
}

test "a write frees its bytes whatever became of its group, and acknowledges nothing of a later group of its id" {
    var config = support.smallConfig();
    config.window_peer_pct = 100;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    const catalog = w.catalog();
    for (0..2) |round| {
        const reopened = round == 1;
        for (0..3) |index| try w.store(g, @intCast(index), 10);
        try w.node.groups.putBits(g, .origin, .empty);
        for (0..2) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), false), false));
        try testing.expectEqual(@as(usize, 2), w.drain(1));
        const written = w.node.groups.get(&g).?.generation;
        try testing.expectEqual(written, w.node.sends.sent.get(.{ 1, g, 0 }).?.generation);
        if (reopened) {
            // The group ends and its id comes again, as a source's, with
            // the writes of the first still in flight.
            try w.node.retireGroup(g, w.now);
            w.settle();
            _ = w.node.tombstones.remove(g);
            for (0..3) |index| try w.store(g, @intCast(index), 10);
            try w.node.groups.putBits(g, .origin, .empty);
            try testing.expect(w.node.groups.get(&g).?.generation != written);
        }
        try testing.expectEqual(@as(usize, 20), w.node.sends.in_flight);
        // One write is released by the peer's holding, one by its timeout.
        w.node.holdingReleases(1, g, &.singleton(0), catalog);
        try testing.expectEqual(@as(usize, 10), w.node.sends.in_flight);
        try testing.expectEqual(@as(u32, 1), w.advance(config.window_timeout, 8).fired);
        try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
        const origin = w.node.groups.bits(&g, .origin).?;
        if (reopened) {
            try testing.expect(origin.isEmpty());
        } else {
            try testing.expect(origin.eql(&Bitmap.fromIndices(&.{ 0, 1 })));
        }
        _ = w.drain(1);
        w.settle();
    }
}

test "a write under a later record of its group's id closes the record of the earlier one" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    const first = w.node.sends.sent.get(.{ 1, g, 0 }).?.*;
    try w.node.retireGroup(g, w.now);
    w.settle();
    _ = w.node.tombstones.remove(g);
    try w.store(g, 0, 30);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    const second = w.node.sends.sent.get(.{ 1, g, 0 }).?.*;
    try testing.expect(second.generation != first.generation and !second.timer.eql(first.timer));
    try testing.expect(!w.node.timers.isArmed(first.timer));
    try testing.expectEqual(@as(usize, 30), w.node.sends.in_flight);
    try testing.expectEqual(@as(usize, 1), w.node.sends.sent_of[1]);
    try expectWindowTracked(&w);
}

test "a chunk kept at two places is written under its own key, whichever place it was queued at" {
    var config = support.smallConfig();
    config.capacities.max_sent_per_peer = 1;
    var w = try support.LabWorld.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    const g = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 8 };
    for (0..2) |index| try testing.expect(w.recv(1, support.labChunk(g, @intCast(index), 0)));
    _ = w.take(1);
    _ = w.take(2);
    // Queued at the row's places: the wire names the chunk's own.
    for (0..2) |index| try testing.expect(w.node.enqueue(2, chunkItem(row, @intCast(index), false), false));
    const first = w.next(2).send;
    try testing.expect(first.chunk.?.group.eql(&g) and first.first_of_group);
    try testing.expect(w.node.sends.sent.containsKey(.{ 2, g, 0 }) and !w.node.sends.sent.containsKey(.{ 2, row, 0 }));
    try testing.expectEqual(@as(usize, 100), w.node.sends.in_flight);
    try testing.expectEqual(@as(usize, 1), w.node.sends.sent_of[2]);
    // The peer has its one record: the second chunk waits for the key it
    // will be written under, and trips nothing.
    try testing.expect(w.next(2) == .wait);
    try testing.expectEqual(@as(usize, 100), w.node.sends.in_flight);
    // A holding of the chunk's own group frees the room.
    w.holding(2, g, .singleton(0), false);
    const second = w.next(2).send;
    try testing.expect(second.chunk.?.index == 1 and !second.first_of_group);
    try testing.expect(w.node.sends.sent.containsKey(.{ 2, g, 1 }));
    try testing.expectEqual(@as(usize, 100), w.node.sends.in_flight);
    try testing.expectEqual(w.node.sends.in_flight, w.node.sends.in_flight_of[2]);
}

test "the writer writes by the time it is given, not the time of the call before" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    w.node.groups.getMut(&g).?.deadline = w.now + 10;
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    // The group leaves the domain's window between the calls.
    w.now += 11;
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expectEqual(w.now, w.node.clock);
}

test "a peer that acknowledges what it is sent borrows the window's idle room after a wait; one that reports nothing does not" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    const wait = config.window_borrow_after;
    for ([_]bool{ false, true }) |acks_early| {
        var w = try world(config, 2);
        defer w.deinit(gpa);
        const g = group(1);
        for (0..2) |index| try w.store(g, @intCast(index), quarter);
        try w.store(g, 2, 2 * quarter);
        try w.store(g, 3, quarter);
        for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
        const began = w.now;

        // Half the window, and no more while the peer says nothing: not
        // at once, and not once the wait has run.
        try testing.expect(w.next(1) == .send and w.next(1) == .send);
        try testing.expect(w.next(1) == .wait);
        try testing.expect(w.node.sends.borrowDue(w.now) == null);
        if (acks_early) {
            // It acknowledges a chunk before the wait has run: the write
            // is still past its share, and `advance` is due when the wait
            // ends, to wake the writer.
            w.holding(1, g, .singleton(0), false);
            try testing.expect(w.next(1) == .wait);
            try testing.expectEqual(@as(?types.Timestamp, began + wait), w.node.sends.borrowDue(w.now));
            try testing.expectEqual(@as(?types.Timestamp, began + wait), w.node.nextDeadline());
            _ = w.advance(wait, 16);
            try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
        } else {
            _ = w.advance(wait, 16);
            try testing.expect(!w.node.hasPending(w.node.slots.stamp(1)));
            try testing.expectEqual(@as(usize, 2 * quarter), w.node.sends.in_flight_of[1]);
            // It acknowledges one after: the writer is woken and borrows.
            w.holding(1, g, .singleton(0), false);
            try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
        }
        try testing.expect(w.next(1) == .send);
        try testing.expectEqual(@as(usize, 3 * quarter), w.node.sends.in_flight_of[1]);
        try expectWindowTracked(&w);

        // Only what is idle: not while another peer's writer waits in the
        // line.
        try testing.expect(w.node.enqueue(2, chunkItem(g, 2, true), false));
        try testing.expect(w.next(2) == .wait and w.node.sends.inLine(2));
        try testing.expect(w.node.enqueue(1, chunkItem(g, 3, true), false));
        try testing.expect(w.next(1) == .wait and !w.node.sends.inLine(1));
        try testing.expectEqual(@as(usize, 3 * quarter), w.node.sends.in_flight);
        // A chunk that times out ends the borrowing: the peer is silent,
        // and the other's turn comes.
        _ = w.advance(config.window_timeout, 64);
        try testing.expect(w.next(2) == .send);
        try testing.expectEqual(@as(usize, 0), w.node.sends.credit[w.node.sends.ident_of[1]]);
        try expectWindowTracked(&w);
    }
}

test "an ask that waits is not written for a group that ended in place" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    w.offer(1, g, .singleton(0));
    try testing.expect(w.node.sends.askWaiting(1, .init(g, 0)));
    for (0..4) |tag| try w.node.retireGroup(group(@intCast(100 + tag)), w.now + 1);
    try testing.expect(!w.node.canRetire(&g));
    try w.node.endGroup(g, w.now);
    try testing.expect(w.node.groups.get(&g).?.ended_until != null);
    try testing.expectEqual(@as(u32, 0), w.asksOf(1, g).popcount());
    try testing.expect(w.node.promises.isEmpty());
}

test "an offer that waits is not written for a group past the domain's window" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    w.node.groups.getMut(&g).?.deadline = w.now + 10;
    try testing.expect(w.node.enqueue(1, .fromHave(.initOffer(g, .singleton(0))), false));
    w.now += 11;
    try testing.expectEqual(@as(usize, 0), w.take(1).offers);
}

test "a peer that reports nothing borrows nothing, however long its writer has waited" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..4) |index| try w.store(g, @intCast(index), quarter);
    for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    try testing.expect(w.next(1) == .wait);
    _ = w.advance(config.window_borrow_after, 16);
    // Its writer is woken by another chunk to write, and waits still.
    try testing.expect(w.node.enqueue(1, chunkItem(g, 3, true), false));
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .wait);
    try testing.expectEqual(@as(usize, 2 * quarter), w.node.sends.in_flight_of[1]);
}

test "an offer owed of a group of one chunk is not attached once the group has ended or failed" {
    var w = try world(support.smallConfig(), 2);
    defer w.deinit(gpa);
    w.codec.n = 1;
    w.codec.k = 1;
    const live = group(1);
    const idle = group(2);
    const failed = group(3);
    for ([_]GroupId{ live, idle, failed }) |g| {
        try w.store(g, 0, 10);
        try w.node.owe(2, g, .singleton(0));
    }
    try testing.expectEqual(@as(usize, 3), w.node.sends.queue.get(2).?.owed_single.len);
    _ = w.advance(w.node.config.group_ttl + 1, 4);
    w.node.groups.getMut(&live).?.last_activity = w.now;
    w.node.groups.getMut(&failed).?.last_activity = w.now;
    w.node.dropGroup(failed, w.now);
    try testing.expect(w.node.ended(&idle) and !w.node.expired(&idle) and w.node.dropped(&failed));
    const entry = try expectSend(w.next(2));
    try testing.expectEqual(@as(usize, 1), entry.haves.len);
    try testing.expect(entry.haves.constSlice()[0].group.eql(&live));
    try testing.expect(!w.node.sends.hasOwedOffers(2));
}

test "the connections of one node hold one share of the window, and of its records" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    config.capacities.max_sent_per_peer = 3;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    var w = try support.LabWorld.init(gpa, config);
    defer w.deinit(gpa);
    // Peer ids 1 and 3 are connections of one node, 2 of another.
    w.policy.nodes = 2;
    for (1..4) |peer| try w.link(peer);
    const g = group(1);
    for (0..4) |index| try w.store(g, @intCast(index), quarter);
    for (4..8) |index| try w.store(g, @intCast(index), 1);
    for (0..2) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    try testing.expect(w.node.enqueue(3, chunkItem(g, 2, true), false));
    try testing.expect(w.node.enqueue(2, chunkItem(g, 3, true), false));

    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    // The node's other connection finds the node's share taken, and
    // holds up no other node.
    try testing.expect(w.next(3) == .wait);
    try testing.expect(!w.node.sends.inLine(3) and !w.node.hasPending(w.node.slots.stamp(3)));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight_of[3]);
    try testing.expect(w.next(2) == .send);
    // What one connection frees wakes the other.
    w.holding(1, g, .singleton(0), false);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(3)));
    try testing.expect(w.next(3) == .send);
    try testing.expectEqual(@as(usize, quarter), w.node.sends.in_flight_of[3]);
    try expectWindowTracked(&w);

    // Three records a node, whichever connection wrote: the fourth
    // write of the node waits for one.
    w.holding(1, g, .singleton(1), false);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 4, true), false));
    try testing.expect(w.node.enqueue(3, chunkItem(g, 5, true), false));
    try testing.expect(w.next(1) == .send and w.next(3) == .send);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 6, true), false));
    try testing.expect(w.next(1) == .wait and !w.node.sends.inLine(1));
    try testing.expectEqual(@as(usize, 3), w.node.sends.sent_id[w.node.sends.ident_of[1]]);
    w.node.disconnectPeer(w.node.slots.stamp(3), w.now);
    try testing.expectEqual(@as(usize, 1), w.node.sends.sent_id[w.node.sends.ident_of[1]]);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .send);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try testing.expectEqual(@as(usize, quarter), w.node.sends.in_flight);
    try expectWindowTracked(&w);
}

test "an acknowledgement is credit for as many bytes past the share, and borrowing uses it up" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..2) |index| try w.store(g, @intCast(index), quarter);
    try w.store(g, 2, 2 * quarter);
    try w.store(g, 3, quarter);
    for (0..4) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    try testing.expect(w.next(1) == .wait);
    _ = w.advance(config.window_borrow_after, 16);
    // One chunk acknowledged: a quarter of credit, which the next write
    // takes whole, a quarter past the share.
    w.holding(1, g, .singleton(0), false);
    const id = w.node.sends.ident_of[1];
    try testing.expectEqual(@as(usize, quarter), w.node.sends.credit[id]);
    try testing.expect(w.next(1) == .send);
    try testing.expectEqual(@as(usize, 3 * quarter), w.node.sends.in_flight_of[1]);
    try testing.expectEqual(@as(usize, 0), w.node.sends.credit[id]);
    // The window has a quarter idle and nobody waits for it: with no
    // credit left the peer borrows no more, however long it waits.
    try testing.expect(w.next(1) == .wait);
    _ = w.advance(config.window_borrow_after, 16);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.node.sends.borrowDue(w.now) == null);
    try testing.expectEqual(@as(usize, 3 * quarter), w.node.sends.in_flight);
    // Credit is never more than can be borrowed.
    w.holding(1, g, .singleton(2), false);
    w.holding(1, g, .singleton(1), false);
    try testing.expectEqual(w.node.sends.max_credit, w.node.sends.credit[id]);
    // A chunk that times out takes it all.
    try testing.expect(w.next(1) == .send);
    _ = w.advance(config.window_timeout, 64);
    try testing.expectEqual(@as(usize, 0), w.node.sends.credit[id]);
    try expectWindowTracked(&w);
}

test "a write that took credit and is cut gives the credit back, to the byte" {
    var config = support.smallConfig();
    config.window_peer_pct = 50;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const g = group(1);
    for (0..2) |index| try w.store(g, @intCast(index), quarter);
    try w.store(g, 2, 2 * quarter);
    for (0..3) |index| try testing.expect(w.node.enqueue(1, chunkItem(g, @intCast(index), true), false));
    try testing.expect(w.next(1) == .send and w.next(1) == .send);
    try testing.expect(w.next(1) == .wait);
    _ = w.advance(config.window_borrow_after, 16);
    // A quarter of credit, and the peer holds the chunk the next write
    // would borrow for: the write is cut after it took its room.
    w.holding(1, g, .fromIndices(&.{ 0, 2 }), false);
    const id = w.node.sends.ident_of[1];
    try testing.expectEqual(@as(usize, quarter), w.node.sends.credit[id]);
    try testing.expect(w.next(1) != .send);
    try testing.expectEqual(@as(usize, quarter), w.node.sends.in_flight_of[1]);
    try testing.expectEqual(@as(usize, quarter), w.node.sends.credit[id]);
    try expectWindowTracked(&w);
}

test "the host's word on the length a chunk is written at is what its writes are charged" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    try w.store(g, 1, 100);
    try testing.expect(w.node.setWireLen(&g, 1, 40));
    try testing.expect(!w.node.setWireLen(&g, 2, 40));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    try testing.expectEqual(@as(usize, 100), w.node.sends.in_flight);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 1, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
    try testing.expectEqual(@as(usize, 140), w.node.sends.in_flight);
    try expectWindowTracked(&w);
}

test "a borrower leaves a frame of room for a writer of another node ahead of it at its share" {
    var config = support.smallConfig();
    config.window_peer_pct = 25;
    const quarter: u32 = @intCast(config.windowBytes() / 4);
    const half = quarter / 2;
    var w = try world(config, 4);
    defer w.deinit(gpa);
    w.node.sends.max_frame = quarter;
    const g = group(1);
    for (0..8) |index| try w.store(g, @intCast(index), half);
    for (8..10) |index| try w.store(g, @intCast(index), 2 * half);
    for (1..5) |peer| {
        for (0..2) |n| {
            const index: u32 = @intCast((peer - 1) * 2 + n);
            try testing.expect(w.node.enqueue(peer, chunkItem(g, index, true), false));
        }
        try testing.expect(w.next(peer) == .send and w.next(peer) == .send);
    }
    try testing.expectEqual(@as(usize, 4 * quarter), w.node.sends.in_flight);
    // Peer 2 comes to its share first, then peer 1: each keeps its place.
    try testing.expect(w.node.enqueue(2, chunkItem(g, 9, true), false));
    try testing.expect(w.next(2) == .wait);
    try testing.expect(w.node.enqueue(1, chunkItem(g, 8, true), false));
    try testing.expect(w.next(1) == .wait);
    try testing.expect(!w.node.sends.inLine(1) and !w.node.sends.inLine(2));
    _ = w.advance(config.window_borrow_after, 16);
    // A third node frees a frame of room, and peer 1 gets credit: it has
    // waited, and the write fits the window. The frame is kept for the
    // writer ahead of it, which has no credit yet.
    w.holding(3, g, .singleton(4), false);
    w.holding(3, g, .singleton(5), false);
    w.holding(1, g, .singleton(0), false);
    try testing.expectEqual(@as(usize, 3 * quarter - half), w.node.sends.in_flight);
    try testing.expect(w.next(1) == .wait);
    try testing.expectEqual(@as(usize, 3 * quarter - half), w.node.sends.in_flight);
    // The one ahead acknowledges and writes at once; the other is woken
    // and, with nobody ahead of it now, borrows.
    w.holding(2, g, .singleton(2), false);
    try testing.expect(w.next(2) == .send);
    try testing.expectEqual(@as(usize, 3 * quarter), w.node.sends.in_flight);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expect(w.next(1) == .send);
    try testing.expectEqual(@as(usize, 4 * quarter), w.node.sends.in_flight);
    try expectWindowTracked(&w);
}

test "a chunk kept at two places is not written to a peer that holds it at the other" {
    var w = try support.LabWorld.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    for (1..3) |peer| try w.link(peer);
    const g = group(1);
    const row = group(9);
    w.codec.cross_group = row;
    w.domain.shaped = row;
    w.domain.shape = .{ .n = 8, .k = 8 };
    try testing.expect(w.recv(1, support.labChunk(g, 0, 0)));
    try testing.expect(w.node.accepted(&g, 0) and w.node.accepted(&row, 0));
    _ = w.take(1);
    _ = w.take(2);
    // Peer 2 reports the chunk by its other group alone.
    w.holding(2, row, .singleton(0), false);
    try testing.expect(!w.node.pairs.hasBits(.{ 2, g }).has(0));
    try testing.expect(w.node.enqueue(2, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 0), w.take(2).chunks);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    // A place this node does not keep the chunk at tells nothing.
    try testing.expect(w.recv(1, support.labChunk(g, 1, 0)));
    _ = w.take(1);
    _ = w.take(2);
    w.holding(2, row, .singleton(1), false);
    w.node.dropGroup(row, w.now);
    try testing.expect(w.node.enqueue(2, chunkItem(g, 1, true), false));
    try testing.expectEqual(@as(usize, 1), w.take(2).chunks);
}
