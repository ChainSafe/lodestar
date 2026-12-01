const std = @import("std");
const testing = std.testing;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const message = @import("message.zig");
const Queued = message.Queued;
const support = @import("test_support.zig");
const Node = support.Node;
const World = support.World;
const group = support.group;
const types = @import("types.zig");
const GroupId = types.GroupId;
const PeerId = types.PeerId;

const gpa = testing.allocator;
const object_type = support.object_type;

fn chunkItem(of: GroupId, index: u32, solicited: bool) Queued {
    return .{ .chunk = .{ .group = of, .index = index, .solicited = solicited } };
}

test "every method of the node compiles" {
    testing.refAllDecls(Node);
}

fn initNode(allocator: std.mem.Allocator) !void {
    var node = try Node.init(allocator, support.smallConfig());
    node.deinit(allocator);
}

test "a failed allocation at init leaks nothing" {
    try testing.checkAllAllocationFailures(gpa, initNode, .{});
}

test "a capacity too large to allocate is an error, not an overflow" {
    var config = support.smallConfig();
    config.capacities.max_groups = std.math.maxInt(usize) / 2;
    try testing.expectError(error.OutOfMemory, Node.init(gpa, config));
    config = support.smallConfig();
    config.capacities.max_peers = std.math.maxInt(usize) / 2;
    try testing.expectError(error.OutOfMemory, Node.init(gpa, config));
}

fn exercise(w: *World) !void {
    const catalog = w.catalog();
    w.node.start(w.now);
    try w.node.connectPeer(1, true, w.now, catalog);
    try w.node.connectPeer(2, true, w.now, catalog);
    try w.node.connectPeer(1, true, w.now, catalog);
    _ = w.drain(1);
    for ([_]PeerId{ 1, 2 }) |peer| {
        _ = try w.node.slots.getMut(peer).?.join_recv.put(object_type, w.policy.join);
        w.node.relink(peer, object_type);
    }

    const g = group(1);
    for (0..4) |index| try w.store(g, @intCast(index), 2000);
    for (0..4) |index| _ = w.node.enqueue(1, chunkItem(g, @intCast(index), index % 2 == 0), false);
    _ = w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 6))), false);
    _ = w.node.enqueue(2, .fromHave(.initHolding(g, .singleton(0), true, false)), true);
    try w.node.owe(2, g, .fromIndices(&.{ 1, 2 }));
    try w.node.armRetry(.init(g, 6), w.now + 10, w.now);
    try w.node.armLastResort(.init(g, 6), w.now + 20, w.now);
    try w.node.arm(g, w.now + 30, w.now);
    _ = w.drain(1);
    _ = w.drain(2);

    var rpc: Node.Rpc = .{};
    try rpc.joins.push(w.policy.join);
    rpc.chunk = support.chunkOf(group(2), 1, 500);
    try rpc.haves.push(.initOffer(g, .singleton(5)));
    try rpc.haves.push(.initHolding(g, .singleton(0), false, false));
    try rpc.wants.push(.initDirect(g, .singleton(1)));
    try rpc.grafts.push(.{});
    try rpc.prunes.push(.{});
    _ = w.node.onFrame(1, &rpc, w.now, catalog);
    w.node.respond(1, &.{}, &.{.{ g, 3 }});
    _ = w.node.noteUnwanted(1, support.chunkId(g, 0));
    w.node.penalise(1, .invalid_have_bitmap);
    _ = w.node.popPenalty();
    _ = w.node.sends.windowRelease(1, g, 0, &w.node.timers);

    _ = w.advance(w.node.config.heartbeat, 64);
    w.node.onLeave(2, object_type);
    w.node.disconnectPeer(1, w.now);
    try w.node.retireGroup(g, w.now + w.node.config.tombstone_ttl);
    w.settle();
    var released: usize = 0;
    while (w.node.popRelease()) |_| released += 1;
    try testing.expectEqual(@as(usize, 4), released);
    try w.node.connectPeer(1, true, w.now, catalog);
    _ = w.drain(1);
    _ = w.advance(types.seconds(5), 1 << 16);
}

test "nothing allocates after init" {
    var failing = std.testing.FailingAllocator.init(gpa, .{});
    const allocator = failing.allocator();
    var w = try World.init(allocator, support.smallConfig());
    defer w.deinit(allocator);
    const allocations = failing.allocations;
    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;

    try exercise(&w);

    try testing.expectEqual(allocations, failing.allocations);
    try testing.expectEqual(@as(usize, 0), failing.deallocations);
    try testing.expect(!failing.has_induced_failure);
}

test "connecting sends our join for every type, once" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.node.connectPeer(3, true, w.now, w.catalog());
    try testing.expectEqualSlices(PeerId, &.{3}, w.node.peers.constSlice());
    try testing.expect(w.node.joinSent(3, object_type) != null);
    try testing.expect(w.node.joinRecv(3, object_type) == null);
    try testing.expect(!w.node.isLinked(3, object_type));
    try testing.expect(!w.node.peerFree(3) and w.node.peerFree(4));
    const entry = w.next(3).send;
    try testing.expectEqual(@as(usize, 1), entry.joins.len);
    try testing.expect(w.next(3) == .empty);

    // Connected already: left as it is.
    try w.node.connectPeer(3, true, w.now, w.catalog());
    try testing.expect(w.next(3) == .empty);
    try testing.expectEqual(@as(usize, 1), w.node.peers.len);

    // The peer's JOIN crosses: the link counts.
    _ = try w.node.slots.getMut(3).?.join_recv.put(object_type, w.policy.join);
    w.node.relink(3, object_type);
    try testing.expect(w.node.isLinked(3, object_type));
    try testing.expect(w.node.linkedAndJoined(3, object_type, w.catalog()));
    try testing.expect(!w.node.linkedAndJoined(3, 9, w.catalog()));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.links(object_type)));
    var it = w.node.peersOf(w.node.links(object_type));
    try testing.expectEqual(@as(?PeerId, 3), it.next());
    try testing.expectEqual(@as(?PeerId, null), it.next());
}

test "a closed peer is unreachable at once and its id is taken again only once its state is cleared" {
    var config = support.smallConfig();
    config.chunk_bytes = 32;
    const window: u32 = @intCast(config.windowBytes());
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    const g = group(1);
    try w.store(g, 0, window);
    try w.store(g, 1, 8);
    const old_stamp = w.node.slots.stamp(1);

    try testing.expect(w.node.enqueue(1, chunkItem(g, 0, true), false));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 1, true), false));
    try testing.expect(w.node.enqueue(1, .fromWant(.initPullAsk(.init(g, 5))), false));
    try testing.expect(w.node.enqueue(2, chunkItem(g, 0, true), false));
    w.node.config.rarest_enabled = false;
    try testing.expect(w.next(1) == .send);
    try testing.expect(w.next(2) == .wait);
    const sent_timer = w.node.sends.sent.get(.{ 1, g, 0 }).?.timer;

    try w.node.pairs.setPeerHas(.{ 1, g }, .{ .bits = .singleton(3), .ttl = 3 });
    try w.node.holders.insert(.{ g, 3 }, 1);
    try w.node.holders.insert(.{ g, 3 }, 2);
    try w.node.standing.insert(.{ g, 4 }, 1);
    try w.node.claims.insert(g, 1);
    try w.node.armPromise(.init(g, 4), 1, w.now + 1000, w.now);
    try w.node.tried.insert(.init(g, 4), 1, w.now);
    _ = try w.node.push_out.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.push_out.insert(.{ 2, object_type, 0, 0 });
    _ = try w.node.grafted_in.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.backoff.put(.{ 1, object_type, 0, 0, true }, w.now + 5);
    _ = try w.node.unwanted.put(.{ 1, support.chunkId(g, 0) }, 3);
    _ = try w.node.offers.put(.init(g, 6), .fromSlice(&.{ 1, 2 }));
    _ = try w.node.offers.put(.init(g, 7), .fromSlice(&.{1}));
    _ = try w.node.named.put(.{ 1, group(9) }, 3);
    _ = try w.node.sampled_from.put(.{ g, 1 }, w.now);
    _ = try w.node.rsample_asked.insert(.{ g, 2, 1 });
    _ = try w.node.serve_count.put(.{ w.policy.nodeId(1), support.chunkId(g, 0) }, 2);
    _ = try w.node.forwarded.put(.{ w.policy.nodeId(1), object_type }, 1);
    try w.node.deferred_ledger.reserve(1, 100);
    try w.node.keepBuffer();
    try w.node.pending.push(.{ .until = w.now + 9, .peer = old_stamp, .chunk = support.chunkOf(group(8), 0, 100) });
    _ = try w.node.pending_ids.insert(support.chunkId(group(8), 0));
    const record = w.node.groups.getMut(&g).?;
    record.probed = old_stamp;
    record.deferred = true;
    record.probe = 2;
    _ = try w.node.probe_asks.insert(.init(g, 2));
    const timers_before = w.node.timers.len();

    w.node.disconnectPeer(1, w.now);
    w.node.disconnectPeer(1, w.now);

    // At once: nothing is sent to it, its window bytes are free, and the
    // writer behind it is woken.
    try testing.expectEqualSlices(PeerId, &.{2}, w.node.peers.constSlice());
    try testing.expect(!w.node.enqueue(1, chunkItem(g, 1, true), false));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(!w.node.hasPending(1));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.hasPending(2));
    try testing.expect(w.next(2) == .send);
    _ = w.node.sends.windowRelease(2, g, 0, &w.node.timers);
    try testing.expect(!w.node.isLinked(1, object_type));
    try testing.expect(w.node.slots.resolve(old_stamp) == null);
    try testing.expectEqual(@as(usize, 0), w.node.deferred_ledger.count);
    try testing.expect(!w.node.peerFree(1));
    try testing.expectError(error.PeerClosing, w.connect(1));
    w.node.penalise(1, .invalid_have_bitmap);
    try testing.expect(w.node.popPenalty() == null);

    // Its timers fire into nothing.
    try testing.expectEqual(timers_before, w.node.timers.len());
    const fired = w.node.advance(w.now + config.window_timeout, 2, w.catalog());
    w.now += config.window_timeout;
    try testing.expectEqual(@as(u32, 2), fired.fired);
    try testing.expect(fired.reclaiming);
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expectError(error.PeerClosing, w.connect(1));

    // Cleared in steps of any size.
    var steps: usize = 0;
    for (0..100_000) |_| {
        steps += 1;
        if (!w.advance(0, 3).reclaiming) break;
    }
    try testing.expect(steps > 5);
    try testing.expect(w.node.peerFree(1));
    try testing.expect(w.node.pairs.peerHas(.{ 1, g }) == null);
    try testing.expectEqual(@as(usize, 1), w.node.holderCount(&g, 3));
    try testing.expect(!w.node.standing.containsKey(.{ g, 4 }));
    try testing.expect(!w.node.claims.containsKey(g));
    try testing.expect(w.node.promises.isEmpty() and w.node.tried.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.push_out.len());
    try testing.expect(w.node.grafted_in.isEmpty() and w.node.backoff.isEmpty());
    try testing.expect(w.node.unwanted.isEmpty() and w.node.named.isEmpty());
    try testing.expectEqualSlices(PeerId, &.{2}, w.node.offers.get(.init(g, 6)).?.constSlice());
    try testing.expect(!w.node.offers.containsKey(.init(g, 7)));
    try testing.expect(w.node.sampled_from.isEmpty() and w.node.rsample_asked.isEmpty());
    try testing.expect(w.node.pending.isEmpty() and w.node.pending_ids.isEmpty());
    try testing.expect(w.node.popRelease() != null);
    try testing.expect(!w.node.sends.sent.containsKey(.{ 1, g, 0 }));
    try testing.expect(!w.node.timers.isArmed(sent_timer));

    // What a node was served and had forwarded is its node's: connecting
    // again does not renew it.
    try testing.expectEqual(@as(u32, 2), w.node.serve_count.get(.{ w.policy.nodeId(1), support.chunkId(g, 0) }).?.*);
    try testing.expectEqual(@as(usize, 1), w.node.forwarded.len());
    w.node.resetPeriod();
    try testing.expect(w.node.forwarded.isEmpty());

    // Our probe of the claimant that left gets no verdict, and the duty
    // was reconsidered at once: its time had passed.
    try testing.expect(record.probed == null);
    try testing.expectEqual(@as(?@import("state.zig").ProbeOutcome, .none), record.probe_ok);
    try testing.expect(w.node.probe_asks.isEmpty());
    try testing.expectEqual(@as(?types.Timestamp, w.now), record.reconsider_at);
    try testing.expect(record.reconsider_timer == null);

    // The id's next connection is another: what named the last one names
    // nothing.
    try w.link(1);
    const new_stamp = w.node.slots.stamp(1);
    try testing.expect(new_stamp.generation() != old_stamp.generation());
    try testing.expect(w.node.slots.resolve(old_stamp) == null);
    try testing.expect(w.next(1) == .empty);
    try testing.expectEqual(@as(usize, 0), w.node.pairs.countOf(1));
    try testing.expect(w.node.enqueue(1, chunkItem(g, 1, true), false));
    try testing.expect(w.next(1) == .send);
    try testing.expect(!w.node.sends.windowTimeout(.{ 1, g, 1 }, sent_timer));
    try testing.expectEqual(@as(usize, 8), w.node.sends.in_flight);
}

test "a timer fires once, and a token that was replaced fires nothing" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try w.open(g);
    const ask: types.Ask = .init(g, 2);
    try w.node.armRetry(ask, w.now + 50, w.now);
    const first = w.node.retry_armed.get(ask).?.*;
    try w.node.armRetry(ask, w.now + 80, w.now);
    try testing.expect(first.eql(w.node.retry_armed.get(ask).?.*));
    try w.node.armRetry(ask, w.now + 20, w.now);
    const second = w.node.retry_armed.get(ask).?.*;
    try testing.expect(!first.eql(second));
    try testing.expect(!w.node.timers.isArmed(first));
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());

    try w.node.armLastResort(ask, w.now + 20, w.now);
    try w.node.arm(g, w.now + 20, w.now);
    const duty = w.node.groups.get(&g).?.reconsider_timer.?;
    try w.node.arm(g, w.now + 25, w.now);
    try testing.expect(!w.node.timers.isArmed(duty));
    try testing.expectEqual(@as(usize, 3), w.node.timers.len());

    const due = w.advance(20, 1);
    try testing.expectEqual(@as(u32, 1), due.fired);
    try testing.expect(due.due);
    try testing.expect(w.node.retry_armed.isEmpty());
    const rest = w.advance(5, 8);
    try testing.expectEqual(@as(u32, 2), rest.fired);
    try testing.expect(!rest.due);
    try testing.expect(w.node.last_resort_armed.isEmpty());
    try testing.expect(w.node.groups.get(&g).?.reconsider_timer == null);
    try testing.expectEqual(@as(?types.Timestamp, null), w.node.nextDeadline());

    // A record whose timer fired late for another record: nothing.
    try w.node.armRetry(ask, w.now + 5, w.now);
    const armed = w.node.retry_armed.get(ask).?.*;
    _ = w.node.retry_armed.remove(ask);
    try w.node.armRetry(ask, w.now + 500, w.now);
    try testing.expect(w.node.timers.isArmed(armed));
    try testing.expectEqual(@as(u32, 1), w.advance(5, 8).fired);
    try testing.expectEqual(@as(usize, 1), w.node.retry_armed.len());
}

test "timers that have no room refuse, and leave what was armed" {
    var config = support.smallConfig();
    config.capacities.max_timers = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    const g = group(1);
    try w.open(g);
    try w.node.armRetry(.init(g, 0), w.now + 10, w.now);
    try testing.expectError(error.Full, w.node.armRetry(.init(g, 1), w.now + 10, w.now));
    try testing.expectError(error.Full, w.node.armLastResort(.init(g, 0), w.now + 10, w.now));
    try testing.expectError(error.Full, w.node.arm(g, w.now + 10, w.now));
    try testing.expectEqual(@as(?types.Timestamp, w.now + 10), w.node.groups.get(&g).?.reconsider_at);
    try testing.expect(w.node.groups.get(&g).?.reconsider_timer == null);
    try w.node.armRetry(.init(g, 0), w.now + 5, w.now);
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try testing.expectEqual(@as(usize, 1), w.node.retry_armed.len());
}

test "the heartbeat arms itself again" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try testing.expectEqual(@as(?types.Timestamp, null), w.node.nextDeadline());
    w.node.start(w.now);
    const beat = w.node.config.heartbeat;
    try testing.expectEqual(@as(?types.Timestamp, w.now + beat), w.node.nextDeadline());
    try testing.expectEqual(@as(u32, 0), w.advance(beat - 1, 8).fired);
    try testing.expectEqual(@as(u32, 1), w.advance(1, 8).fired);
    try testing.expectEqual(@as(?types.Timestamp, w.now + beat), w.node.nextDeadline());
    try testing.expectEqual(@as(u32, 1), w.advance(beat * 10, 8).fired);
    try testing.expectEqual(@as(?types.Timestamp, w.now + beat), w.node.nextDeadline());
}

test "an ended group is unsendable at once and cleared in steps" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    const dead = group(1);
    const kept = group(2);
    for (0..3) |index| try w.store(dead, @intCast(index), 10);
    try w.store(kept, 0, 10);
    const token = w.node.groups.token(&dead).?;
    try testing.expect(w.node.enqueue(1, chunkItem(dead, 0, true), false));
    try testing.expect(w.node.enqueue(1, chunkItem(kept, 0, true), false));
    try testing.expect(w.node.enqueue(2, .fromHave(.initOffer(dead, .singleton(1))), false));
    try w.node.owe(1, dead, .singleton(2));
    try w.node.pairs.setPeerHas(.{ 2, dead }, .{ .bits = .singleton(1), .ttl = 3 });
    try w.node.pairs.setPeerHas(.{ 2, kept }, .{ .bits = .singleton(1), .ttl = 3 });
    try w.node.holders.insert(.{ dead, 1 }, 2);
    _ = try w.node.known_id.put(.{ dead, 0 }, support.chunkId(dead, 0));
    _ = try w.node.seen_ids.insert(support.chunkId(dead, 0));
    _ = try w.node.seen_ids.insert(support.chunkId(kept, 0));
    _ = try w.node.serve_count.put(.{ w.policy.nodeId(2), support.chunkId(dead, 0) }, 1);
    _ = try w.node.kept_parks.put(.{ w.policy.nodeId(2), dead }, w.now + types.seconds(60));
    _ = try w.node.kept_parks.put(.{ w.policy.nodeId(2), kept }, w.now + types.seconds(60));
    _ = try w.node.rsamples.put(dead, .fromSlice(&.{ 1, 2 }));
    try w.node.held_samples.pushBack(.{ .scope = dead, .group = dead, .index = 1 });
    try w.node.held_samples.pushBack(.{ .scope = kept, .group = kept, .index = 1 });
    w.node.gossip_history.put(dead, 1);
    w.node.gossip_history.put(kept, 1);
    try w.node.pace_queue.pushBack(.{ .peer = w.node.slots.stamp(2), .items = .fromSlice(&.{.{ .group = dead, .bits = .singleton(1) }}), .at = w.now });
    try w.node.armRetry(.init(dead, 5), w.now + types.seconds(9), w.now);
    try w.node.armPromise(.init(dead, 5), 2, w.now + types.seconds(9), w.now);
    try w.node.arm(dead, w.now + types.seconds(9), w.now);
    _ = try w.node.tied.put(.{ 2, dead }, .singleton(4));
    _ = try w.node.tied_bits.put(.{ 2, dead }, .singleton(4));
    w.node.slots.getMut(2).?.tie_count = 1;
    try testing.expect(w.node.parked(2, &dead, w.now));
    try testing.expect(w.node.tiedToRoot(2, .init(dead, 4)));

    const until = w.now + w.node.config.tombstone_ttl;
    try w.node.retireGroup(dead, until);

    try testing.expect(w.node.expired(&dead) and !w.node.expired(&kept));
    try testing.expect(w.node.groups.get(&dead) == null);
    try testing.expect(w.node.groups.resolve(token) == null);
    try testing.expect(w.node.resolveChunk(&dead, 0) == null);
    try testing.expect(!w.node.tombstoneDone(&dead, until, until + 1));
    try testing.expectEqual(@as(usize, 2), w.node.timers.len());
    const entry = w.next(1).send;
    try testing.expect(entry.chunk.?.group.eql(&kept));
    try testing.expectEqual(@as(usize, 0), entry.haves.len);
    try testing.expect(w.next(1) == .empty);

    // Peer 2 never writes: the pass clears its lane.
    try testing.expectEqual(@as(usize, 1), w.node.sends.queue.get(2).?.normal.len);
    var steps: usize = 0;
    for (0..100_000) |_| {
        steps += 1;
        if (!w.advance(0, 2).reclaiming) break;
    }
    try testing.expect(steps > 5);
    try testing.expectEqual(@as(usize, 0), w.node.sends.queue.get(2).?.normal.len);
    try testing.expectEqual(@as(usize, 1), w.node.chunks.len());
    try testing.expect(w.node.known_id.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.seen_ids.len());
    try testing.expect(w.node.serve_count.isEmpty() and w.node.rsamples.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.kept_parks.len());
    try testing.expect(w.node.pairs.peerHas(.{ 2, dead }) == null);
    try testing.expect(w.node.pairs.peerHas(.{ 2, kept }) != null);
    try testing.expectEqual(@as(usize, 2), w.node.pairs.len());
    try testing.expect(!w.node.holders.containsKey(.{ dead, 1 }));
    try testing.expectEqual(@as(usize, 1), w.node.held_samples.len);
    try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());
    try testing.expect(w.node.pace_queue.isEmpty());
    try testing.expect(w.node.retry_armed.isEmpty() and w.node.promises.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try testing.expect(w.node.timers.isArmed(w.node.sends.sent.get(.{ 1, kept, 0 }).?.timer));
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_bits.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(2).?.tie_count);
    try testing.expect(w.node.expiring.isEmpty() and w.node.sends.cancelled.isEmpty());

    var released: usize = 0;
    while (w.node.popRelease()) |_| released += 1;
    try testing.expectEqual(@as(usize, 3), released);
    try testing.expectEqual(@as(usize, 1), w.node.buffers_kept);

    // The tombstone stays until its time, and is then the caller's to drop.
    try testing.expect(w.node.expired(&dead));
    try testing.expect(!w.node.tombstoneDone(&dead, until, until));
    try testing.expect(w.node.tombstoneDone(&dead, until, until + 1));
}

test "ending groups is refused while too many are being cleared" {
    var config = support.smallConfig();
    config.capacities.max_groups = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.node.retireGroup(group(1), w.now + 1);
    try w.node.retireGroup(group(2), w.now + 1);
    try testing.expect(!w.node.canRetire(&group(3)));
    try testing.expectError(error.Full, w.node.retireGroup(group(3), w.now + 1));
    try testing.expect(!w.node.expired(&group(3)));
    try w.node.retireGroup(group(1), w.now + 2);
    w.settle();
    try w.node.retireGroup(group(3), w.now + 1);
    try testing.expect(w.node.expired(&group(3)));
}

test "what ends while a lap runs is clean after the next whole lap" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    w.node.disconnectPeer(1, w.now);
    try testing.expectEqual(@as(u64, 1), w.node.closing[1]);
    _ = w.advance(0, 40);
    try testing.expect(w.node.reclaim_pass.active and w.node.reclaim_pass.step > 0);
    _ = try w.node.grafted_out.insert(.{ 2, object_type, 0, 0 });
    w.node.disconnectPeer(2, w.now);
    try testing.expectEqual(@as(u64, 2), w.node.closing[2]);
    for (0..100_000) |_| {
        _ = w.advance(0, 40);
        if (w.node.reclaim_pass.lap == 1) break;
    }
    try testing.expect(w.node.peerFree(1) and !w.node.peerFree(2));
    try testing.expect(w.node.reclaim_pass.active);
    w.settle();
    try testing.expect(w.node.peerFree(2));
    try testing.expect(w.node.grafted_out.isEmpty());
    try testing.expectEqual(@as(u64, 2), w.node.reclaim_pass.lap);
    try testing.expectEqual(@as(usize, 0), w.node.reclaim_pass.step);
}

test "a peer that leaves a type is unlinked at once, and links again once its relations are cleared" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.push_out.insert(.{ 1, object_type, 0, 1 });
    _ = try w.node.grafted_in.insert(.{ 1, object_type, 0, 2 });
    _ = try w.node.backoff.put(.{ 1, object_type, 0, 3, false }, w.now + 9);
    _ = try w.node.grafted_out.insert(.{ 1, 1, 0, 0 });
    try testing.expect(w.node.isRelated(1));
    try testing.expect(w.node.inSet(w.node.inPushers(object_type, 0, 0), 1));
    try testing.expect(w.node.inSet(.{ .one_way = .{ object_type, 0, 0 } }, 1));
    try testing.expect(w.node.inSet(.{ .scope = .{ object_type, 0, 1 } }, 1));
    try testing.expect(!w.node.inSet(.{ .unrelated = .{ object_type, 0, 2 } }, 1));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.sourcePool(object_type, 0, 1)));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.sourcePool(object_type, 5, 1)));

    w.node.onLeave(1, 7);
    try testing.expect(w.node.isLinked(1, object_type));
    w.node.onLeave(1, object_type);
    try testing.expect(!w.node.isLinked(1, object_type));
    try testing.expect(!w.node.isRelated(1));
    try testing.expect(w.node.joinRecv(1, object_type) == null);

    // The peer's JOIN comes again before its GRAFTs are cleared.
    _ = try w.node.slots.getMut(1).?.join_recv.put(object_type, w.policy.join);
    w.node.relink(1, object_type);
    try testing.expect(!w.node.isLinked(1, object_type));
    w.settle();
    try testing.expect(w.node.isLinked(1, object_type));
    try testing.expect(w.node.grafted_in.isEmpty() and w.node.backoff.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.grafted_out.len());
    try testing.expect(w.node.leaving.isEmpty());
}

test "a frame of a type the node has not joined, or of no link, reaches no handler and no catalog" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.connect(2);
    const other = GroupId.init(9, @splat(3), 0);
    var rpc: Node.Rpc = .{};
    rpc.chunk = support.chunkOf(other, 0, 10);
    try rpc.haves.push(.initOffer(other, .singleton(1)));
    try rpc.haves.push(.initHolding(other, .singleton(1), true, true));
    try rpc.wants.push(.initProbe(other, .singleton(1)));
    try rpc.grafts.push(.{ .object_type = 9 });
    try rpc.prunes.push(.{ .object_type = 9 });
    const result = w.node.onFrame(1, &rpc, w.now, w.catalog());
    try testing.expect(!result.offered and !result.chunk_kept);
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(1).?.ihave_frames);
    try testing.expect(w.next(1) == .empty);

    // Offers count a frame once across its parts, on a link that has
    // joined their type.
    var offers: Node.Rpc = .{};
    try offers.haves.push(.initOffer(group(1), .singleton(1)));
    try offers.haves.push(.initOffer(group(2), .singleton(1)));
    const first = w.node.onFramePart(1, &offers, false, w.now, w.catalog());
    try testing.expect(first.offered);
    const second = w.node.onFramePart(1, &offers, first.offered, w.now, w.catalog());
    try testing.expect(second.offered);
    try testing.expectEqual(@as(usize, 1), w.node.slots.get(1).?.ihave_frames);
    try testing.expect(!w.node.onFrame(2, &offers, w.now, w.catalog()).offered);
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(2).?.ihave_frames);
    try testing.expect(!w.node.onFrame(5, &offers, w.now, w.catalog()).offered);
    try testing.expect(!w.node.overIhaveLimits(1));
}

test "a peer names a bounded number of groups that have no header" {
    var config = support.smallConfig();
    config.max_pending_groups = 2;
    config.max_unwanted_ids = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    try w.open(group(1));

    try testing.expect(w.node.admitGroup(1, &group(1)));
    try testing.expect(w.node.admitGroup(1, &group(2)));
    try testing.expect(w.node.admitGroup(1, &group(3)));
    try testing.expect(!w.node.admitGroup(1, &group(4)));
    try testing.expect(w.node.admitGroup(1, &group(2)));
    try testing.expect(w.node.admitGroup(2, &group(4)));
    try testing.expect(!w.node.admitGroup(5, &group(4)));
    try testing.expectEqual(@as(usize, 2), w.node.slots.get(1).?.named_count);
    const beats = w.node.named.get(.{ 1, group(2) }).?.*;
    try testing.expectEqual(@as(u32, 43), beats);

    try testing.expect(w.node.admitWantGroup(1, &group(1), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(5), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(6), w.now));
    try testing.expect(!w.node.admitWantGroup(1, &group(7), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(5), w.now));
    try testing.expectEqual(@as(?types.Timestamp, w.now + config.group_ttl), w.node.wanted_groups.get(.{ 1, group(5) }).?.*);
    try testing.expect(w.node.admitWantGroup(2, &group(5), w.now));
    w.node.releaseWantedGroup(&group(5));
    try testing.expectEqual(@as(usize, 1), w.node.slots.get(1).?.wanted_count);
    try testing.expectEqual(@as(usize, 0), w.node.slots.get(2).?.wanted_count);
    try testing.expect(w.node.admitWantGroup(1, &group(7), w.now));

    try testing.expect(w.node.tieRoom(1, &group(1), 7));
    try testing.expect(!w.node.tieRoom(1, &group(1), 8));
    try testing.expect(!w.node.tieRoom(1, &group(2), bitmap.max_bitmap_bits));
    w.node.slots.getMut(1).?.tie_count = 2;
    try testing.expect(!w.node.tieRoom(1, &group(2), 0));

    try testing.expect(!w.node.noteUnwanted(1, support.chunkId(group(8), 0)));
    try testing.expect(w.node.noteUnwanted(1, support.chunkId(group(1), 0)));
    try testing.expect(!w.node.noteUnwanted(1, support.chunkId(group(1), 0)));
    try testing.expect(!w.node.noteUnwanted(1, support.chunkId(group(1), 1)));
    try testing.expectEqual(@as(usize, 1), w.node.unwanted.len());

    try testing.expect(w.node.validHave(&.initOffer(group(1), .fromIndices(&.{ 0, 7 }))));
    try testing.expect(!w.node.validHave(&.initOffer(group(1), .singleton(8))));
    try testing.expect(w.node.validHave(&.initOffer(group(2), .singleton(900))));
}

test "the queries read a group's record" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 10);
    _ = try w.node.known_id.put(.{ g, 0 }, support.chunkId(g, 0));
    try testing.expect(w.node.accepted(&g, 0) and !w.node.accepted(&g, 1));
    try testing.expect(w.node.acceptedId(&support.chunkId(g, 0), &g, 0));
    try testing.expect(!w.node.acceptedId(&support.chunkId(g, 1), &g, 0));
    try testing.expect(!w.node.singleChunk(&g));
    try testing.expectEqual(@as(?types.GroupState, .collecting), w.node.groupState(&g));
    try testing.expect(w.node.groupState(&group(2)) == null);

    const ask: types.Ask = .init(g, 3);
    try testing.expect(!w.node.gated(ask));
    w.node.groups.getMut(&g).?.stop_pull = true;
    try testing.expect(w.node.gated(ask));
    _ = try w.node.probe_asks.insert(ask);
    try testing.expect(!w.node.gated(ask));
    w.node.groups.getMut(&g).?.probe = 3;
    w.node.settleProbe(g, .passed);
    try testing.expect(w.node.gated(ask));

    w.node.groups.getMut(&g).?.state = .invalid;
    try testing.expect(w.node.dropped(&g));
    try testing.expect(!w.node.accepted(&g, 0));
    try testing.expect(w.node.resolveChunk(&g, 0) == null);
    try testing.expect(!w.node.acceptedId(&support.chunkId(g, 0), &g, 0));
}

test "a penalty names the node that was, and one with no room is counted" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    for (0..6) |_| w.node.penalise(1, .invalid_chunk_level1);
    try testing.expectEqual(@as(u64, 2), w.node.penalties_dropped);
    const stamp = w.node.slots.stamp(1);
    w.node.disconnectPeer(1, w.now);
    const penalty = w.node.popPenalty().?;
    try testing.expectEqual(stamp.value, penalty.peer.value);
    try testing.expectEqualSlices(u8, &w.policy.nodeId(1), &penalty.node_id);
    try testing.expectEqual(types.PenaltyReason.invalid_chunk_level1, penalty.reason);
}

test "a park is its node's: another connection of the node is parked too" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.policy.same_node = true;
    try w.link(1);
    const g = group(1);
    _ = try w.node.kept_parks.put(.{ w.policy.nodeId(1), g }, w.now + 100);
    try testing.expect(w.node.parked(1, &g, w.now));
    w.node.disconnectPeer(1, w.now);
    try w.link(2);
    try testing.expect(w.node.parked(2, &g, w.now + 99));
    try testing.expect(!w.node.parked(2, &g, w.now + 100));
    w.settle();
    try testing.expectEqual(@as(usize, 1), w.node.kept_parks.len());
    w.node.disconnectPeer(2, w.now + 100);
    _ = w.advance(100, 1 << 20);
    w.settle();
    try testing.expect(w.node.kept_parks.isEmpty());
}

test "the node keeps no more buffers than it can hand back" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const room = w.node.releases.capacity();
    for (0..room) |_| try w.node.keepBuffer();
    try testing.expectError(error.Full, w.node.keepBuffer());
    w.node.releaseBuffer(.{ .tag = 7 });
    try testing.expectError(error.Full, w.node.keepBuffer());
    try testing.expectEqual(@as(u32, 7), w.node.popRelease().?.tag);
    try w.node.keepBuffer();
}

test "the same seeds give the same node, and each seed is for its own use" {
    var a = try World.init(gpa, support.smallConfig());
    defer a.deinit(gpa);
    var b = try World.init(gpa, support.smallConfig());
    defer b.deinit(gpa);
    var config = support.smallConfig();
    config.hash_seed += 1;
    var c = try World.init(gpa, config);
    defer c.deinit(gpa);
    config = support.smallConfig();
    config.seed += 1;
    var d = try World.init(gpa, config);
    defer d.deinit(gpa);
    var order: [4][24]u8 = undefined;
    for ([_]*World{ &a, &b, &c, &d }, &order) |w, *seen| {
        for (0..24) |tag| _ = try w.node.held_groups.insert(group(@intCast(tag)));
        var it = w.node.held_groups.iterator();
        var n: usize = 0;
        while (it.next()) |held| : (n += 1) seen[n] = held.key[0];
    }
    // The tables' order is the hash seed's, and the draws are the seed's.
    try testing.expectEqualSlices(u8, &order[0], &order[1]);
    try testing.expect(!std.mem.eql(u8, &order[0], &order[2]));
    try testing.expectEqualSlices(u8, &order[0], &order[3]);
    const draw = a.node.rng.nextU64();
    try testing.expectEqual(draw, b.node.rng.nextU64());
    try testing.expectEqual(draw, c.node.rng.nextU64());
    try testing.expect(draw != d.node.rng.nextU64());
}

test "the host's clock does not go back within a call's reach" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.connect(1);
    _ = w.advance(10, 4);
    try testing.expectEqual(w.now, w.node.clock);
    try testing.expect(w.node.capAtExpiry(&group(1), w.now + 5, w.now) == w.now + 5);
    try testing.expectEqual(w.now + w.node.config.group_ttl, w.node.capAtExpiry(&group(1), std.math.maxInt(u64), w.now));
}
