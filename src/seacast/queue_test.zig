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
fn expectWindowTracked(w: *World) !void {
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
    try testing.expect(!w.node.hasPending(1));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{ .family = 1 }), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{ .family = 2 }), false));
    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(g, .singleton(0), false, false)), true));
    try testing.expect(w.node.enqueue(1, .fromGraft(.{ .family = 3 }), true));
    try testing.expect(w.node.hasPending(1));
    try testing.expectEqual(@as(?PeerId, 1), w.node.nextWritablePeer());

    const urgent = try expectSend(w.next(1));
    try testing.expect(urgent.chunk == null);
    try testing.expectEqual(@as(usize, 1), urgent.haves.len);
    try testing.expectEqual(@as(usize, 1), urgent.grafts.len);
    const chunk = try expectSend(w.next(1));
    try testing.expectEqual(@as(u32, 0), chunk.chunk.?.index);
    try testing.expect(chunk.solicited and !chunk.first_of_group);
    const control = try expectSend(w.next(1));
    try testing.expectEqual(@as(usize, 2), control.prunes.len);
    try testing.expect(w.node.hasPending(1));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(!w.node.hasPending(1));
    try testing.expectEqual(@as(?PeerId, null), w.node.nextWritablePeer());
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
    try testing.expect(!w.node.hasPending(2) and !w.node.hasPending(3));

    // Peer 2 is mid-write when the window is full: nobody is woken.
    w.node.setWriting(2, true);
    try testing.expect(!w.node.hasPending(2) and !w.node.hasPending(3));

    // Freeing peer 1's room skips peer 2 and wakes peer 3.
    _ = w.node.sends.windowRelease(1, g, 0, &w.node.timers);
    try testing.expect(!w.node.hasPending(2) and w.node.hasPending(3));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expectEqual(@as(usize, 0), w.node.timers.len());

    // Peer 3 takes the room while peer 2 keeps its place in line.
    _ = try expectSend(w.next(3));
    try testing.expect(w.node.sends.inLine(2) and !w.node.sends.inLine(3));
    try expectWindowTracked(&w);

    // Peer 2 finishes its write and peer 3's room frees: peer 2 is woken.
    w.node.setWriting(2, false);
    try testing.expect(!w.node.hasPending(2));
    _ = w.node.sends.windowRelease(3, g, 0, &w.node.timers);
    try testing.expect(w.node.hasPending(2));

    // Behind peer 2 in line with room free, peer 3 waits; when peer 2
    // starts a write, peer 3 is woken.
    try testing.expect(w.node.enqueue(3, chunkItem(g, 0, false), false));
    try testing.expect(w.next(3) == .wait);
    try testing.expect(!w.node.hasPending(3));
    w.node.setWriting(2, true);
    try testing.expect(w.node.hasPending(3));
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(?PeerId, 3), w.node.nextWritablePeer());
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
    try testing.expect(!w.node.hasPending(2));
    try testing.expectEqual(@as(u32, 1), w.advance(1, 8).fired);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.sends.sent.isEmpty());
    try testing.expect(w.node.hasPending(2));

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
        try testing.expect(w.node.hasPending(2));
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

    _ = try w.node.probe_answers.insert(.{ 1, g, 0 });
    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expectEqual(@as(usize, 0), w.drain(1));
    try testing.expect(w.node.probe_answers.isEmpty());

    try testing.expect(w.node.enqueue(1, .fromHave(.initHolding(g, .singleton(0), true, false)), true));
    try testing.expectEqual(@as(usize, 0), w.drain(1));
    try testing.expect(w.node.pairs.claimSent(.{ 1, g }));
    _ = try w.node.probe_answers.insert(.{ 1, g, 0 });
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

test "an ask starts its promise when it is written, or is not written" {
    var w = try world(support.smallConfig(), 1);
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    var bits: FiniteBitmap = .fromIndices(&.{ 0, 3 });
    _ = bits.setChecked(4);
    var want: Want = .initPullAsk(.init(g, 3));
    want.bits = bits;
    try testing.expect(w.node.enqueue(1, .fromWant(want), false));
    try testing.expect(w.node.promises.isEmpty());
    const entry = try expectSend(w.next(1));
    // Index 0 is held: it is not asked for.
    try testing.expect(entry.wants.data[0].bits.eql(&FiniteBitmap.fromIndices(&.{ 3, 4 })));
    try testing.expectEqual(@as(usize, 2), w.node.promises.countOf(1));
    try testing.expectEqual(@as(usize, 2), w.node.timers.len());
    const token = w.node.promises.get(.init(g, 3), 1).?;
    try testing.expectEqual(@as(?types.Timestamp, w.now + w.policy.type_params.promise), w.node.timers.deadlineOf(token));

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
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 3))), false));
    _ = try expectSend(w.next(1));
    try testing.expectEqual(@as(?types.Timestamp, w.now + 5), w.node.nextDeadline());
    try w.node.armPromise(.init(g, 3), 1, w.now + 2, w.now);
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try testing.expectEqual(@as(?types.Timestamp, w.now + 2), w.node.nextDeadline());

    const other = group(2);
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
    try testing.expect(w.node.hasPending(1));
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
    w.node.respond(1, &.{}, &.{ .{ g, 2 }, .{ g, 0 }, .{ g, 5 } });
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
        w.node.sends.oweAnswer(1, group(@intCast(tag)), 1, false) catch {
            refused += 1;
        };
    }
    try testing.expectEqual(@as(u64, pairs + 10 - w.node.sends.owed_answers.share), refused);
    try testing.expectEqual(refused, w.node.sends.dropped_answers);
    try w.node.sends.oweAnswer(2, group(0), 1, false);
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

    var pairs = w.node.sends.owedPairs(2, support.object_type);
    var families: usize = 0;
    while (pairs.next()) |pair| : (families += 1) try testing.expectEqual(@as(types.FamilyId, @intCast(families)), pair[0]);
    try testing.expectEqual(room, families);
    var none = w.node.sends.owedPairs(2, 5);
    try testing.expect(none.next() == null);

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
    try w.node.sends.oweAnswer(1, dead, 1, false);
    try testing.expect(w.node.enqueue(2, chunkItem(dead, 0, true), false));

    w.node.sends.cancelGroup(dead, 1);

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

test "a cancellation with no room of its own cancels every group's older items" {
    var config = support.smallConfig();
    config.capacities.max_groups = 1;
    var w = try world(config, 1);
    defer w.deinit(gpa);
    const bystander = group(9);
    try w.store(bystander, 0, 10);
    try testing.expect(w.node.enqueue(1, chunkItem(bystander, 0, true), false));
    try testing.expect(w.node.enqueue(1, .fromPrune(.{}), false));
    for (1..4) |tag| w.node.sends.cancelGroup(group(@intCast(tag)), 1);
    try testing.expectEqual(@as(usize, 2), w.node.sends.cancelled.len());
    try testing.expect(w.node.sends.cancel_floor > 0);
    try testing.expect(!w.node.sends.liveEpoch(&group(3), 1));

    const entry = try expectSend(w.next(1));
    try testing.expect(entry.chunk == null);
    try testing.expectEqual(@as(usize, 1), entry.prunes.len);
    try testing.expect(w.next(1) == .empty);
    try testing.expect(w.node.enqueue(1, chunkItem(bystander, 0, true), false));
    try testing.expectEqual(@as(usize, 1), w.drain(1));
}

test "writers take turns" {
    var w = try world(support.smallConfig(), 3);
    defer w.deinit(gpa);
    for (1..4) |peer| {
        for (0..2) |family| try testing.expect(w.node.enqueue(peer, .fromPrune(.{ .family = @intCast(family) }), true));
    }
    try testing.expectEqual(@as(?PeerId, 1), w.node.nextWritablePeer());
    try testing.expectEqual(@as(?PeerId, 2), w.node.nextWritablePeer());
    w.node.setWriting(3, true);
    try testing.expectEqual(@as(?PeerId, 1), w.node.nextWritablePeer());
    w.node.setWriting(3, false);
    try testing.expectEqual(@as(?PeerId, 2), w.node.nextWritablePeer());
    try testing.expectEqual(@as(?PeerId, 3), w.node.nextWritablePeer());
    _ = w.drain(2);
    try testing.expectEqual(@as(?PeerId, 1), w.node.nextWritablePeer());
    try testing.expectEqual(@as(?PeerId, 3), w.node.nextWritablePeer());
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
    w.node.setLinkSlow(1, true);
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
            8 => w.node.setWriting(peer, rng.nextU64() % 2 == 0),
            else => {
                if (w.node.slots.contains(peer)) {
                    if (rng.nextU64() % 4 == 0) w.node.disconnectPeer(peer, w.now);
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
                try testing.expect(w.node.hasPending(waiter.*));
                break;
            }
        }
    }
    w.settle();
    for (1..5) |peer| {
        if (!w.node.slots.contains(peer)) try w.link(peer);
        w.node.setWriting(peer, false);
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
