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
    _ = try w.node.connectPeer(1, true, w.now, catalog);
    _ = try w.node.connectPeer(2, true, w.now, catalog);
    _ = try w.node.connectPeer(1, true, w.now, catalog);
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
    _ = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, catalog);
    w.node.respond(1, &.{}, &.{.{ g, 3 }}, &.{});
    _ = w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 0));
    w.node.penalise(1, .invalid_have_bitmap);
    _ = w.node.popPenalty();
    _ = w.node.sends.windowRelease(1, g, 0, &w.node.timers);

    _ = w.advance(w.node.config.heartbeat, 64);
    w.node.onLeave(w.node.slots.stamp(2), object_type);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try w.node.retireGroup(g, w.now + w.node.config.tombstone_ttl);
    w.settle();
    var released: usize = 0;
    while (w.node.popRelease()) |_| released += 1;
    try testing.expectEqual(@as(usize, 4), released);
    _ = try w.node.connectPeer(1, true, w.now, catalog);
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
    _ = try w.node.connectPeer(3, true, w.now, w.catalog());
    try testing.expectEqualSlices(PeerId, &.{3}, w.node.peers.constSlice());
    try testing.expect(w.node.joinSent(3, object_type) != null);
    try testing.expect(w.node.joinRecv(3, object_type) == null);
    try testing.expect(!w.node.isLinked(3, object_type));
    try testing.expect(!w.node.peerFree(3) and w.node.peerFree(4));
    const entry = w.next(3).send;
    try testing.expectEqual(@as(usize, 1), entry.joins.len);
    try testing.expect(w.next(3) == .empty);

    // Connected already: left as it is.
    _ = try w.node.connectPeer(3, true, w.now, w.catalog());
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
    try w.node.addStanding(g, 4, 1);
    try w.node.claims.insert(g, 1);
    try w.node.armPromise(.init(g, 4), 1, w.now + 1000, w.now);
    try w.node.tried.insert(&w.node.accounts, .init(g, 4), 1, w.now);
    _ = try w.node.push_out.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.push_out.insert(.{ 2, object_type, 0, 0 });
    _ = try w.node.grafted_in.insert(.{ 1, object_type, 0, 0 });
    _ = try w.node.backoff.put(.{ 1, object_type, 0, 0, true }, w.now + 5);
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 0)));
    for ([_]PeerId{ 1, 2 }) |peer| try testing.expect(try w.node.listOffer(.init(g, 6), peer));
    try testing.expect(try w.node.listOffer(.init(g, 7), 1));
    try w.node.accounts.charge(1, .named);
    _ = try w.node.named.put(.{ 1, group(9) }, 3);
    _ = try w.node.sampled_from.put(.{ g, 1 }, w.now);
    _ = try w.node.rsample_asked.insert(.{ g, 2, 1 });
    try w.node.accounts.chargeNode(w.policy.nodeId(1), .served);
    _ = try w.node.serve_count.put(.{ w.policy.nodeId(1), support.chunkId(g, 0) }, 2);
    _ = try w.node.forwarded.put(.{ w.policy.nodeId(1), object_type }, 1);
    try testing.expect(try w.node.admitDeferred(1, support.chunkOf(group(8), 0, 100), null, w.now + 9));
    const record = w.node.groups.getMut(&g).?;
    record.probed = old_stamp;
    record.deferred = true;
    record.probe = 2;
    _ = try w.node.probe_asks.insert(.init(g, 2));
    const timers_before = w.node.timers.len();

    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);

    // At once: nothing is sent to it, its window bytes are free, and the
    // writer behind it is woken.
    try testing.expectEqualSlices(PeerId, &.{2}, w.node.peers.constSlice());
    try testing.expect(!w.node.enqueue(1, chunkItem(g, 1, true), false));
    try testing.expect(w.next(1) == .empty);
    try testing.expect(!w.node.hasPending(w.node.slots.stamp(1)));
    try testing.expectEqual(@as(usize, 0), w.node.sends.in_flight);
    try testing.expect(w.node.hasPending(w.node.slots.stamp(2)));
    try testing.expect(w.next(2) == .send);
    _ = w.node.sends.windowRelease(2, g, 0, &w.node.timers);
    try testing.expect(!w.node.isLinked(1, object_type));
    try testing.expect(w.node.slots.resolve(old_stamp) == null);
    // The chunk kept for it is kept still, and so is its charge.
    try testing.expectEqual(@as(usize, 100), w.node.accounts.ledger(.deferred).bytes);
    try testing.expect(!w.node.peerFree(1));
    try testing.expectError(error.PeerClosing, w.connect(1));
    w.node.penalise(1, .invalid_have_bitmap);
    try testing.expect(w.node.popPenalty() == null);

    // Its timers fire into nothing.
    try testing.expectEqual(timers_before, w.node.timers.len());
    // A budget too small to part goes to the timers and the pass in turn.
    const first = w.node.advance(w.now + config.window_timeout, 2, w.catalog());
    w.now += config.window_timeout;
    try testing.expectEqual(@as(u32, 1), first.fired);
    try testing.expect(first.due and first.reclaiming);
    const fired = w.advance(0, 2);
    try testing.expectEqual(@as(u32, 1), fired.fired);
    try testing.expect(!fired.due and fired.reclaiming);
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
    try testing.expect(w.node.pending.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    w.node.accounts.assertSound();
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
    try testing.expect(record.reconsider_at == null and record.reconsider_timer == null);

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
    try testing.expect(w.node.sends.windowTimeout(.{ 1, g, 1 }, sent_timer) == null);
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
    try w.node.accounts.chargeNode(w.policy.nodeId(2), .served);
    _ = try w.node.serve_count.put(.{ w.policy.nodeId(2), support.chunkId(dead, 0) }, 1);
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(2), dead }, .{ .state = .parked, .until = w.now + types.seconds(60) }));
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(2), kept }, .{ .state = .parked, .until = w.now + types.seconds(60) }));
    _ = try w.node.rsamples.put(dead, .fromSlice(&.{ 1, 2 }));
    try w.node.held_samples.pushBack(.{ .scope = dead, .group = dead, .index = 1 });
    try w.node.held_samples.pushBack(.{ .scope = kept, .group = kept, .index = 1 });
    w.node.gossip_history.put(dead, 1);
    w.node.gossip_history.put(kept, 1);
    w.node.gossip_batches.buf[0] = .fromSlice(&.{ .{ .group = dead, .bits = .singleton(1) }, .{ .group = kept, .bits = .singleton(1) } });
    try w.node.armRetry(.init(dead, 5), w.now + types.seconds(9), w.now);
    try w.node.armPromise(.init(dead, 5), 2, w.now + types.seconds(9), w.now);
    try w.node.arm(dead, w.now + types.seconds(9), w.now);
    w.node.tie(2, dead, 4, null);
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
    try testing.expectEqual(@as(usize, 1), w.node.known_id.len());
    try testing.expectEqual(@as(usize, 1), w.node.seen_ids.len());
    try testing.expect(w.node.serve_count.isEmpty() and w.node.rsamples.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.kept_parks.len());
    try testing.expect(w.node.pairs.peerHas(.{ 2, dead }) == null);
    try testing.expect(w.node.pairs.peerHas(.{ 2, kept }) != null);
    try testing.expectEqual(@as(usize, 2), w.node.pairs.len());
    try testing.expect(!w.node.holders.containsKey(.{ dead, 1 }));
    // A sample held for it is struck out where it waits.
    try testing.expect(w.node.held_samples.get(0).?.* == null and w.node.held_samples.get(1).?.* != null);
    try testing.expectEqual(@as(usize, 1), w.node.gossip_history.len());
    try testing.expectEqual(@as(usize, 1), w.node.gossip_batches.buf[0].len);
    try testing.expect(w.node.retry_armed.isEmpty() and w.node.promises.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.timers.len());
    try testing.expect(w.node.timers.isArmed(w.node.sends.sent.get(.{ 1, kept, 0 }).?.timer));
    try testing.expect(w.node.tied.isEmpty() and w.node.tied_of.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .ties));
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
    // No room to clear a third: it ends in place, under a record made to
    // say so, and is kept out as by a tombstone.
    try testing.expect(!w.node.canRetire(&group(3)));
    try w.node.retireGroup(group(3), w.now + 1);
    try testing.expect(w.node.expired(&group(3)) and !w.node.tombstones.containsKey(group(3)));
    // Nor a record for a fourth: nothing keeps it out, and its end waits
    // in the node's line; a fifth is refused, the line being full.
    try testing.expectError(error.Full, w.node.retireGroup(group(4), w.now + 1));
    try testing.expect(!w.node.expired(&group(4)));
    try w.node.endGroup(group(4), w.now);
    try testing.expect(!w.node.expired(&group(4)) and w.node.installs.len == 1);
    try testing.expectError(error.Full, w.node.endGroup(group(5), w.now));
    try testing.expectEqual(@as(usize, 1), w.node.installs.len);
    var refused = false;
    for (0..64) |_| {
        const result = w.advance(0, 1 << 20);
        refused = refused or result.refused;
        if (!result.reclaiming and !result.prompt) break;
    }
    try testing.expect(refused and w.node.installs.isEmpty());
    try testing.expect(w.node.expired(&group(4)));
    try w.node.endGroup(group(5), w.now);
}

test "what ends while a lap runs is clean after the next whole lap" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try testing.expectEqual(@as(u64, 1), w.node.closing[1]);
    _ = w.advance(0, 40);
    try testing.expect(w.node.reclaim_pass.active and w.node.reclaim_pass.step > 0);
    _ = try w.node.grafted_out.insert(.{ 2, object_type, 0, 0 });
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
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
    try testing.expect(w.node.isRelated(1));
    try testing.expect(w.node.inSet(w.node.inPushers(object_type, 0, 0), 1));
    try testing.expect(w.node.inSet(.{ .one_way = .{ object_type, 0, 0 } }, 1));
    try testing.expect(w.node.inSet(.{ .scope = .{ object_type, 0, 1 } }, 1));
    try testing.expect(!w.node.inSet(.{ .unrelated = .{ object_type, 0, 2 } }, 1));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.sourcePool(object_type, 0, 1)));
    try testing.expectEqual(@as(usize, 1), w.node.countOf(w.node.sourcePool(object_type, 5, 1)));

    w.node.onLeave(w.node.slots.stamp(1), 7);
    try testing.expect(w.node.isLinked(1, object_type));
    w.node.onLeave(w.node.slots.stamp(1), object_type);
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
    try testing.expect(w.node.push_in.isEmpty() and w.node.push_out.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.leaving_count);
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
    const result = w.node.onFrame(w.node.slots.stamp(1), &rpc, w.now, w.catalog());
    try testing.expect(!result.offered and !result.chunk_kept);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.at(w.node.accounts.bound(1).?).ihave_frames);
    try testing.expect(w.next(1) == .empty);

    // Offers count a frame once across its parts, on a link that has
    // joined their type.
    var offers: Node.Rpc = .{};
    try offers.haves.push(.initOffer(group(1), .singleton(1)));
    try offers.haves.push(.initOffer(group(2), .singleton(1)));
    const first = w.node.onFramePart(w.node.slots.stamp(1), &offers, &.{}, false, w.now, w.catalog());
    try testing.expect(first.offered);
    const second = w.node.onFramePart(w.node.slots.stamp(1), &offers, &first, true, w.now, w.catalog());
    try testing.expect(second.offered);
    try testing.expectEqual(@as(u32, 1), w.node.accounts.at(w.node.accounts.bound(1).?).ihave_frames);
    try testing.expect(!w.node.onFrame(w.node.slots.stamp(2), &offers, w.now, w.catalog()).offered);
    try testing.expectEqual(@as(u32, 0), w.node.accounts.at(w.node.accounts.bound(2).?).ihave_frames);
    try testing.expect(!w.node.onFrame(w.node.slots.stamp(5), &offers, w.now, w.catalog()).offered);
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
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(1, .named));
    const beats = w.node.named.get(.{ 1, group(2) }).?.*;
    try testing.expectEqual(@as(u32, 43), beats);

    try testing.expect(w.node.admitWantGroup(1, &group(1), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(5), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(6), w.now));
    try testing.expect(!w.node.admitWantGroup(1, &group(7), w.now));
    try testing.expect(w.node.admitWantGroup(1, &group(5), w.now));
    try testing.expectEqual(@as(?types.Timestamp, w.now + config.group_ttl), w.node.wanted_groups.get(.{ 1, group(5) }).?.*);
    try testing.expect(w.node.admitWantGroup(2, &group(5), w.now));
    w.node.releaseWantedGroup(&group(5), w.now);
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .wanted));
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(2, .wanted));
    try testing.expect(w.node.admitWantGroup(1, &group(7), w.now));

    try testing.expect(w.node.tieRoom(1, &group(1), 7, null));
    try testing.expect(!w.node.tieRoom(1, &group(1), 8, null));
    try testing.expect(!w.node.tieRoom(1, &group(2), bitmap.max_bitmap_bits, null));
    for (0..2) |_| try w.node.accounts.charge(1, .ties);
    try testing.expect(!w.node.tieRoom(1, &group(2), 0, null));

    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(group(8), 0)));
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(group(1), 0)));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(group(1), 0)));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(group(1), 1)));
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
    w.node.groups.getMut(&g).?.deferred = true;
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
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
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
    try testing.expect(w.node.putPark(.{ w.policy.nodeId(1), g }, .{ .state = .parked, .until = w.now + 100 }));
    try testing.expect(w.node.parked(1, &g, w.now));
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try w.link(2);
    try testing.expect(w.node.parked(2, &g, w.now + 99));
    try testing.expect(!w.node.parked(2, &g, w.now + 100));
    w.settle();
    try testing.expectEqual(@as(usize, 1), w.node.kept_parks.len());
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now + 100);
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
        while (it.next()) |held| : (n += 1) {
            // A table's order is the order of what was done to it,
            // whatever the seeds: it tells nothing of them.
            try testing.expectEqual(@as(u8, @intCast(n)), held.key[0]);
            seen[n] = @truncate(w.node.held_groups.map.bucket_of[n]);
        }
    }
    // Where a key is kept is the hash seed's, and the draws are the seed's.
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

test "the node's memory at the default configuration is 47.8 MB, all of it from init" {
    const config: types.NodeConfig = .{ .seed = 1, .hash_seed = 2, .instance = 1 };
    const footprint = try support.memoryFootprint(std.heap.page_allocator, config, 64 << 20);
    try testing.expect(footprint > 46_000_000);
    try testing.expect(footprint < 48_000_000);
    // What waits for a peer's gossip pace is three words, not a batch, and
    // the node itself is small enough to be moved.
    try testing.expect(@sizeOf(@import("node.zig").PacedGossip) <= 24);
    try testing.expect(@sizeOf(Node) < 16 << 10);
}

test "timers that are always due do not hold up the reclaim pass" {
    for ([_]u32{ 1, 8 }) |budget| {
        var w = try World.init(gpa, support.smallConfig());
        defer w.deinit(gpa);
        try w.link(1);
        try w.link(2);
        w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
        const cost = w.node.reclaimLapCost();
        var calls: u64 = 0;
        while (!w.node.peerFree(1)) : (calls += 1) {
            // More timers due than the call's budget, at every call.
            for (0..budget + 1) |_| _ = w.node.timers.arm(w.now, .pace_tick) catch break;
            const result = w.advance(0, budget);
            try testing.expect(result.fired <= budget);
            // Of a budget of eight an eighth is the pass's at least; of a
            // budget of one, a unit in four calls.
            try testing.expect(calls <= if (budget == 1) 4 * cost + 4 else cost + 1);
        }
        try w.connect(1);
    }
}

test "a lap of the reclaim pass ends within its cost, whatever peers do meanwhile" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    for (1..4) |peer| try w.link(peer);
    const g = group(1);
    for (0..8) |index| try w.store(g, @intCast(index), 10);
    var rng = @import("rng.zig").SplitMix64.init(11);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    const cost = w.node.reclaimLapCost();
    var spent: u64 = 0;
    while (w.node.reclaim_pass.lap == 0) {
        _ = w.advance(0, 3);
        spent += 3;
        try testing.expect(spent <= cost + 3);
        // The peers that stay fill and empty the tables the pass walks,
        // between its every step.
        for (0..8) |_| {
            const peer: PeerId = 2 + rng.nextU64() % 2;
            const index: u32 = @intCast(rng.nextU64() % 8);
            const other = group(@intCast(2 + rng.nextU64() % 12));
            switch (rng.nextU64() % 8) {
                0 => _ = w.node.noteUnwanted(w.node.slots.stamp(peer), support.chunkId(g, index)),
                1 => w.node.addStanding(other, index, peer) catch {},
                2 => _ = w.node.removeStanding(other, index, peer),
                3 => _ = w.node.admitGroup(peer, &other),
                4 => _ = w.node.listOffer(.init(other, index), peer) catch false,
                5 => _ = w.node.unlistOffer(.init(other, index), peer),
                6 => w.node.pairs.setPeerHas(.{ peer, other }, .{ .bits = .singleton(index), .ttl = 3 }) catch {},
                else => _ = w.node.enqueue(peer, .fromHave(.initOffer(other, .singleton(index))), false),
            }
            if (rng.nextU64() % 4 == 0) _ = w.drain(peer);
        }
    }
    try testing.expect(w.node.peerFree(1));
    w.node.accounts.assertSound();
}

test "a buffer's charge stays until the buffer goes, and no job of a closed connection or an ended group is handed out" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    for (1..4) |peer| try w.link(peer);
    const live = group(1);
    const dead = group(2);
    try w.open(live);
    try w.open(dead);
    const ledger = w.node.accounts.ledger(.unverified);
    try testing.expect(try w.node.admitUnverified(1, w.node.groups.token(&live).?, support.chunkOf(live, 0, 100)));
    try testing.expect(try w.node.admitUnverified(2, w.node.groups.token(&dead).?, support.chunkOf(dead, 0, 100)));
    try testing.expect(try w.node.admitUnverified(2, w.node.groups.token(&live).?, support.chunkOf(live, 1, 100)));
    // An id that is being verified is not taken twice.
    try testing.expect(!try w.node.admitUnverified(3, w.node.groups.token(&live).?, support.chunkOf(live, 1, 100)));
    try testing.expectEqual(@as(usize, 300), ledger.bytes);
    try testing.expectEqual(@as(usize, 3), w.node.buffers_kept);

    // The connection closes and the group ends: the buffers are still the
    // node's, and nothing of what they are charged is given back.
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try w.node.retireGroup(dead, w.now + 5);
    try testing.expectEqual(@as(usize, 300), ledger.bytes);
    try testing.expectEqual(@as(usize, 3), ledger.count);

    // The two stale jobs are disposed of, and the third handed out.
    const job = w.node.popUnverified().job;
    try testing.expect(job.chunk.group.eql(&live) and job.chunk.index == 1);
    try testing.expect(w.node.popUnverified() == .empty);
    try testing.expectEqual(@as(usize, 100), ledger.bytes);
    try testing.expect(w.node.popRelease() != null and w.node.popRelease() != null and w.node.popRelease() == null);
    // Its charge stays until the verdict, which is taken once.
    w.settle();
    try testing.expectEqual(@as(usize, 100), ledger.bytes);
    try testing.expectEqual(types.Validated.returned, w.node.onValidated(job.job, .ignore, w.now, w.catalog()));
    try testing.expectEqual(types.Validated.stale, w.node.onValidated(job.job, .ignore, w.now, w.catalog()));
    try testing.expectEqual(@as(usize, 0), ledger.bytes + ledger.count);
    w.node.accounts.assertSound();
}

test "the pass disposes of the jobs and the deferred chunks of what ended, an entry a unit of its budget" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    const g = group(1);
    try w.open(g);
    const share = w.node.accounts.ledger(.deferred).limits.count_per_peer;
    try testing.expectEqual(@as(usize, 3), share);
    for (0..share) |index| {
        const i: u32 = @intCast(index);
        try testing.expect(try w.node.admitDeferred(1, support.chunkOf(group(8), i, 50), null, w.now + 9));
        try testing.expect(try w.node.admitUnverified(1, w.node.groups.token(&g).?, support.chunkOf(g, i, 50)));
    }
    // A node's share is its own: past it nothing is kept, and nobody is
    // penalised for it.
    try testing.expectError(error.Full, w.node.admitDeferred(1, support.chunkOf(group(8), 7, 50), null, w.now + 9));
    try testing.expect(try w.node.admitDeferred(2, support.chunkOf(group(8), 7, 50), null, w.now + 9));
    try testing.expect(w.node.popPenalty() == null);

    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    var released: usize = 0;
    for (0..100_000) |_| {
        const before = w.node.releases.len;
        const more = w.advance(0, 1).reclaiming;
        // No step runs a whole table on what is left of a budget.
        try testing.expect(w.node.releases.len - before <= 1);
        released += w.node.releases.len - before;
        if (!more) break;
    }
    try testing.expectEqual(@as(usize, 2 * share), released);
    try testing.expectEqual(@as(usize, 1), w.node.pending.len());
    try testing.expectEqual(@as(usize, 50), w.node.accounts.ledger(.deferred).bytes);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.unverified).bytes);
    try testing.expect(w.node.verifying.isEmpty() and w.node.popUnverified() == .empty);
    var waiting = w.node.pending.iterator();
    const kept = w.node.takeDeferred(waiting.next().?.key).?;
    w.node.releaseBuffer(kept.chunk.frame);
    try testing.expectEqual(@as(usize, 0), w.node.accounts.ledger(.deferred).bytes);
    w.node.accounts.assertSound();
}

test "a group that has ended, or left the domain's window, holds nothing for a query" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    const id = support.chunkId(g, 0);
    try w.store(g, 0, 10);
    _ = try w.node.known_id.put(.{ g, 0 }, id);
    try testing.expect(w.node.accepted(&g, 0) and w.node.acceptedId(&id, &g, 0) and w.node.held(.init(g, 0)));
    try w.node.retireGroup(g, w.now + 5);
    // Before the tables are cleared of it.
    try testing.expectEqual(@as(usize, 1), w.node.chunks.len());
    try testing.expect(!w.node.accepted(&g, 0) and !w.node.acceptedId(&id, &g, 0) and !w.node.held(.init(g, 0)));
    try testing.expect(w.node.resolveChunk(&g, 0) == null and !w.node.singleChunk(&g));

    const late = group(2);
    try w.store(late, 0, 10);
    w.node.groups.getMut(&late).?.deadline = w.now + 10;
    w.node.tick(w.now + 10);
    try testing.expect(w.node.accepted(&late, 0) and w.node.resolveChunk(&late, 0) != null);
    w.node.tick(w.now + 11);
    try testing.expect(!w.node.accepted(&late, 0) and w.node.resolveChunk(&late, 0) == null);
}

test "a timer of a group that has ended does nothing, before the tables are cleared of it" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try w.open(g);
    try w.node.armRetry(.init(g, 1), w.now + 5, w.now);
    try w.node.armLastResort(.init(g, 2), w.now + 5, w.now);
    try w.node.armPromise(.init(g, 3), 1, w.now + 5, w.now);
    try w.node.retireGroup(g, w.now + 100);
    // They fire, and find the group ended: the pass has not run.
    const fired = w.node.advance(w.now + 5, 8, w.catalog());
    try testing.expectEqual(@as(u32, 3), fired.fired);
    try testing.expect(w.node.retry_armed.isEmpty() and w.node.last_resort_armed.isEmpty());
    try testing.expect(w.node.popPenalty() == null and w.node.popUnreachable() == null);
    w.now += 5;
    try testing.expect(w.next(1) == .empty);
    w.settle();
    try testing.expect(w.node.promises.isEmpty());
    try testing.expectEqual(@as(usize, 0), w.node.timers.len());
}

test "a duty whose claimant closes with no timer free keeps its time, and the heartbeat arms it" {
    var config = support.smallConfig();
    config.capacities.max_timers = 1;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    const g = group(1);
    try w.open(g);
    const record = w.node.groups.getMut(&g).?;
    record.probed = w.node.slots.stamp(1);
    record.deferred = true;
    record.probe = 2;
    record.duty_at = w.now + types.seconds(2);
    w.node.start(w.now);
    const filler = try w.node.timers.arm(w.now + types.seconds(100), .pace_tick);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try testing.expect(record.probed == null and record.reconsider_timer == null);
    try testing.expectEqual(@as(?types.Timestamp, record.duty_at), record.reconsider_at);
    w.beat();
    try testing.expect(record.reconsider_timer == null);
    try testing.expect(w.node.timers.cancel(filler));
    w.beat();
    try testing.expect(w.node.timers.isArmed(record.reconsider_timer.?));
}

test "a peer id whose generations ran out is refused, and the host takes another" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    w.node.slots.generation[1] = std.math.maxInt(u32) - 1;
    w.node.sends.queue.generation[1] = std.math.maxInt(u32) - 1;
    try w.link(1);
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try testing.expect(!w.node.peerFree(1));
    try testing.expectError(error.PeerRetired, w.connect(1));
    try w.link(2);
}

test "it takes a majority of the peers to fill a table that peers fill, at the default configuration" {
    const config: types.NodeConfig = .{ .hash_seed = 1, .instance = 1 };
    const cap = &config.capacities;
    const majority = cap.max_peers / 2 + 1;
    const limits = Node.accountLimits(&config);
    const Charge = @import("state.zig").Charge;
    const tables = [_]struct { Charge, usize }{
        .{ .unwanted, cap.max_seen_ids },    .{ .promises, cap.max_ask_peers },
        .{ .tried, cap.max_ask_peers },      .{ .standing, cap.max_asks },
        .{ .routed_standing, cap.max_asks }, .{ .probe_waiting, cap.max_groups },
        .{ .probe_answers, cap.max_groups }, .{ .offers, cap.max_asks },
        .{ .asked, cap.max_asks },
    };
    for (tables) |table| {
        const share = limits.held[@intFromEnum(table[0])];
        try testing.expect(share >= 1);
        const colluders = try std.math.divCeil(usize, table[1], share);
        try testing.expect(colluders >= majority);
    }
    for (limits.ledgers) |ledger| {
        try testing.expectEqual(@as(usize, 31), ledger.count_per_peer);
        try testing.expect(try std.math.divCeil(usize, ledger.count, ledger.count_per_peer) >= majority);
        try testing.expect(try std.math.divCeil(usize, ledger.bytes, ledger.bytes_per_peer) >= majority);
    }
    const sent_share = cap.max_sent_per_peer orelse cap.peerShare(cap.max_sent);
    try testing.expect(try std.math.divCeil(usize, cap.max_sent, sent_share) >= majority);
    // The window: two peers that report nothing hold it, never one.
    try testing.expect(config.peerWindowBytes() * 2 <= config.windowBytes());
    try testing.expect(config.peerWindowBytes() >= config.chunk_bytes);
    // A table every peer has an equal share of takes every peer to fill.
    try testing.expectEqual(@as(u32, 128), limits.held[@intFromEnum(Charge.unwanted)]);
}

test "what a node holds and has used is its node's: connecting again renews nothing" {
    var config = support.smallConfig();
    config.max_served_per_heartbeat = 3;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    w.policy.same_node = true;
    try w.link(1);
    try w.link(2);
    try testing.expectEqual(@as(usize, 1), w.node.accounts.len());
    const g = group(1);
    try w.open(g);

    // The ids it does not want: its share is for all its connections.
    const unwanted = w.node.accounts.limit(.unwanted);
    for (0..unwanted) |index| try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, @intCast(index))));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(1), support.chunkId(g, 500)));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(2), support.chunkId(g, 500)));

    // What it may be served in a heartbeat.
    for (0..3) |_| try testing.expect(w.node.noteServed(1));
    try testing.expect(!w.node.noteServed(1) and !w.node.noteServed(2));

    // Its standing requests.
    const standing = w.node.accounts.limit(.standing);
    for (0..standing) |index| try w.node.addStanding(g, @intCast(index), 1);
    try testing.expectError(error.Full, w.node.addStanding(g, 900, 2));

    // The first connection closes and the node connects once more: what
    // the closed connection left is still the node's until it is cleared,
    // and what it used of the heartbeat is used.
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try w.link(3);
    try testing.expectEqual(@as(usize, 1), w.node.accounts.len());
    try testing.expectError(error.Full, w.node.addStanding(g, 900, 3));
    try testing.expect(!w.node.noteUnwanted(w.node.slots.stamp(3), support.chunkId(g, 500)));
    try testing.expect(!w.node.noteServed(3));
    try testing.expectEqual(@as(u32, 3), w.node.servedNow(3));
    w.settle();
    try w.node.addStanding(g, 900, 3);
    try testing.expect(w.node.noteUnwanted(w.node.slots.stamp(3), support.chunkId(g, 500)));
    try testing.expect(!w.node.noteServed(3));
    w.beat();
    try testing.expect(w.node.noteServed(3));
    w.node.accounts.assertSound();
}

test "the tables a peer fills are charged to its node, and given back as they are cleared" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    try w.link(2);
    const accounts = &w.node.accounts;
    const g = group(1);
    try w.open(g);

    // A probe that waits: one an asker and group, a share of them a node.
    try testing.expect(try w.node.addProbeWaiting(1, g, 3));
    try testing.expect(!try w.node.addProbeWaiting(1, g, 4));
    try testing.expectEqual(@as(?u32, 3), w.node.takeProbeWaiting(1, g));
    try testing.expectEqual(@as(?u32, null), w.node.takeProbeWaiting(1, g));
    const probes = accounts.limit(.probe_waiting);
    for (0..probes) |tag| try testing.expect(try w.node.addProbeWaiting(1, group(@intCast(10 + tag)), 0));
    try testing.expectError(error.Full, w.node.addProbeWaiting(1, group(99), 0));
    try testing.expect(try w.node.addProbeWaiting(2, group(99), 0));
    try testing.expect(w.node.inSet(.{ .probe_waiting = .{ group(99), 0 } }, 2));

    // The answers to probes.
    const answers = accounts.limit(.probe_answers);
    const claim: types.GroupToken = .{ .group = g, .generation = 1 };
    for (0..answers) |index| try testing.expect(try w.node.addProbeAnswer(1, g, @intCast(index), claim));
    try testing.expect(!try w.node.addProbeAnswer(1, g, 0, claim));
    try testing.expectError(error.Full, w.node.addProbeAnswer(1, g, 200, claim));
    try testing.expect(w.node.takeProbeAnswer(1, g, 0) != null and w.node.takeProbeAnswer(1, g, 0) == null);
    try testing.expect(try w.node.addProbeAnswer(1, g, 200, claim));

    // The offers a peer is listed for, and the asks sent on them.
    const listed = accounts.limit(.offers);
    for (0..listed) |index| try testing.expect(try w.node.listOffer(.init(g, @intCast(index)), 1));
    try testing.expect(!try w.node.listOffer(.init(g, 0), 1));
    try testing.expectError(error.Full, w.node.listOffer(.init(g, 300), 1));
    try testing.expect(try w.node.listOffer(.init(g, 0), 2));
    try testing.expect(w.node.unlistOffer(.init(g, 0), 1) and !w.node.unlistOffer(.init(g, 0), 1));
    try testing.expect(w.node.offers.containsKey(.init(g, 0)));
    w.node.dropOfferList(.init(g, 0));
    try testing.expectEqual(@as(u32, 0), accounts.count(2, .offers));
    const asked = accounts.limit(.asked);
    for (0..asked) |index| try w.node.reserveAsk(.init(g, @intCast(index)), 1, 100, w.now);
    // One ask of an index is out at a time, whoever would be asked.
    try testing.expectError(error.Full, w.node.reserveAsk(.init(g, 0), 1, 100, w.now + 1));
    try testing.expectError(error.Full, w.node.reserveAsk(.init(g, 0), 2, 100, w.now + 1));
    try testing.expectError(error.Full, w.node.reserveAsk(.init(g, 300), 1, 100, w.now));
    try testing.expectEqual(@as(u16, @intCast(asked)), w.node.groups.get(&g).?.asks_open);
    try testing.expectEqual(@as(usize, asked) * 100, w.node.reserved_bytes);
    try testing.expect(w.node.releaseAsk(.init(g, 0)) and !w.node.releaseAsk(.init(g, 0)));
    try testing.expectEqual(asked - 1, accounts.count(1, .asked));
    try testing.expectEqual(@as(usize, asked - 1) * 100, w.node.reserved_bytes);

    // Requests routed, and requests that stand, of a group that ends.
    const other = group(2);
    try w.node.addRoutedStanding(other, 1, 2);
    try w.node.addStanding(other, 1, 2);
    try w.node.addStanding(other, 1, 2);
    try testing.expectEqual(@as(u32, 1), accounts.count(2, .standing));
    try w.node.retireGroup(other, w.now + 5);
    w.settle();
    try testing.expectEqual(@as(u32, 0), accounts.count(2, .standing) + accounts.count(2, .routed_standing));
    try testing.expectEqual(@as(u32, 1), accounts.count(2, .probe_waiting));

    // A connection that closes: all it held is given back, and its node's
    // account goes with the last of it.
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    try testing.expectEqual(listed - 1, accounts.count(1, .offers));
    w.settle();
    try testing.expect(w.node.offers.isEmpty() and w.node.probe_answers.isEmpty());
    try testing.expectEqual(@as(usize, 1), w.node.probe_waiting_of.len());
    // An ask's time is the ask's, not the connection's: it stays charged
    // to the node until it lapses.
    try testing.expectEqual(@as(usize, asked - 1), w.node.reserved.len());
    try testing.expectEqual(@as(usize, 2), accounts.len());
    w.beat();
    try testing.expect(w.node.reserved.isEmpty());
    try testing.expectEqual(@as(usize, 1), accounts.len());
    accounts.assertSound();
}

test "ending a group never fails for want of a cancellation's place" {
    var config = support.smallConfig();
    config.capacities.max_groups = 2;
    var w = try World.init(gpa, config);
    defer w.deinit(gpa);
    try w.link(1);
    try testing.expect(w.node.sends.cancelled.capacity() >= w.node.expiring.capacity());
    var rng = @import("rng.zig").SplitMix64.init(3);
    var ended: usize = 0;
    var refused: usize = 0;
    for (0..2000) |round| {
        const g = group(@intCast(rng.nextU64() % 40));
        // Whenever the group has a place among those being cleared, its
        // cancellation has one: no ending is refused for the lanes' sake.
        const placed = w.node.expiring.hasRoom(g) and w.node.tombstones.hasRoom(g);
        try testing.expectEqual(placed, w.node.canRetire(&g));
        if (w.node.retireGroup(g, w.now)) |_| {
            ended += 1;
            // One with no place ends under its record, and its
            // cancellation waits for the place.
            try testing.expect(!placed or !w.node.sends.liveEpoch(&g, w.node.sends.epoch - 1));
        } else |_| refused += 1;
        try testing.expect(w.node.sends.cancelled.len() <= w.node.expiring.len());
        if (round % 3 == 0) _ = w.advance(0, @intCast(1 + rng.nextU64() % 7));
        if (round % 50 == 49) {
            w.settle();
            for (0..40) |tag| _ = w.node.tombstones.remove(group(@intCast(tag)));
        }
    }
    try testing.expect(ended > 100 and refused > 100);
}

/// Three nodes, each linked to the other two, and the carrier between
/// them: what a node's writers are given is handed to the peer it is for,
/// and each node's host does the jobs it is given.
const Net = struct {
    nodes: [3]support.LabWorld,
    now: types.Timestamp = 1_000_000_000,
    rng: @import("rng.zig").SplitMix64 = .init(0x5eed),
    /// Of a hundred frames, those lost on the way.
    drop_pct: u8 = 0,
    /// The chunk frames a node still takes: past them a chunk is lost.
    chunk_room: [3]?usize = @splat(null),
    chunk_frames: [3]usize = @splat(0),
    delivered: [3]usize = @splat(0),
    penalties: usize = 0,
    frames: usize = 0,
    dropped: usize = 0,

    fn init(allocator: std.mem.Allocator) !Net {
        var net: Net = .{ .nodes = undefined };
        var made: usize = 0;
        errdefer for (net.nodes[0..made]) |*w| w.deinit(allocator);
        for (&net.nodes) |*w| {
            w.* = try support.LabWorld.init(allocator, support.smallConfig());
            made += 1;
        }
        return net;
    }

    fn deinit(net: *Net, allocator: std.mem.Allocator) void {
        for (&net.nodes) |*w| w.deinit(allocator);
    }

    /// The id node `a` knows node `b` by.
    fn peerId(a: usize, b: usize) PeerId {
        std.debug.assert(a != b);
        return if (b < a) b + 1 else b;
    }

    fn nodeOf(a: usize, peer: PeerId) usize {
        const at: usize = @intCast(peer - 1);
        return if (at < a) at else at + 1;
    }

    fn linkUp(net: *Net) !void {
        for (&net.nodes, 0..) |*w, a| {
            w.codec.n = 8;
            w.codec.k = 4;
            w.codec.proof = .pending;
            w.now = net.now;
            w.node.start(net.now);
            for (0..3) |b| {
                if (a != b) _ = try w.node.connectPeer(peerId(a, b), true, net.now, w.catalog());
            }
        }
        for (0..16) |_| net.round();
        for (&net.nodes, 0..) |*w, a| {
            for (0..3) |b| {
                if (a != b) try testing.expect(w.node.isLinked(peerId(a, b), object_type));
            }
        }
    }

    fn carry(net: *Net, a: usize, peer: PeerId, entry: *const support.LabWorld.NodeType.Entry) void {
        const b = nodeOf(a, peer);
        net.frames += 1;
        if (net.drop_pct > 0 and @import("rng.zig").below(&net.rng, 100) < net.drop_pct) {
            net.dropped += 1;
            return;
        }
        var rpc = entry.intoRpc();
        for (rpc.wants.slice()) |*want| want.track_promise = false;
        if (rpc.chunk != null) {
            if (net.chunk_room[b]) |*room| {
                if (room.* == 0) {
                    rpc.chunk = null;
                } else room.* -= 1;
            }
            net.chunk_frames[b] += @intFromBool(rpc.chunk != null);
        }
        const to = &net.nodes[b];
        _ = to.node.onFrame(to.node.slots.stamp(peerId(b, a)), &rpc, net.now, to.catalog());
    }

    /// Ten milliseconds: every writer writes what it has, every host does
    /// its jobs, and every node's timers fire.
    fn round(net: *Net) void {
        net.now += types.millis(10);
        for (&net.nodes, 0..) |*w, a| {
            w.now = net.now;
            for (0..256) |_| {
                const handle = w.node.nextWritablePeer() orelse break;
                switch (w.node.nextToSend(handle, net.now, w.catalog())) {
                    .send => |entry| net.carry(a, handle.peerId(), &entry),
                    .again, .wait, .empty => {},
                }
            }
            for (0..64) |_| {
                if (w.verifyNext(.accept) == null) break;
            }
            for (0..64) |_| {
                if (w.decodeNext() == null) break;
            }
            while (w.node.popDelivery()) |_| net.delivered[a] += 1;
            while (w.node.popRelease()) |_| {}
            net.penalties += w.penalties();
            _ = w.node.advance(net.now, 512, w.catalog());
            w.node.auditBuffers();
        }
    }

    /// Node 0 publishes a group of eight chunks, any four of which decode
    /// it; node 2 takes four chunk frames and no more. Runs until every
    /// node has the object.
    fn publishAndRun(net: *Net, g: GroupId) !void {
        var shards: [8]support.Chunk = undefined;
        for (&shards, 0..) |*shard, index| shard.* = support.labChunk(g, @intCast(index), 0);
        const source = &net.nodes[0];
        net.chunk_room[2] = 4;
        try source.node.publish(g, .{ .n = 8, .k = 4 }, &shards, net.now, source.catalog());
        for (0..3000) |_| {
            net.round();
            if (net.delivered[1] > 0 and net.delivered[2] > 0) break;
        }
        try testing.expectEqualSlices(usize, &.{ 0, 1, 1 }, &net.delivered);
        for (&net.nodes) |*w| {
            try testing.expectEqual(types.GroupState.complete, w.node.groupState(&g).?);
            try testing.expectEqual(@as(usize, 8), w.node.chunks.len());
            try testing.expect(w.node.verifying.isEmpty() and w.node.pending.isEmpty());
            w.node.accounts.assertSound();
        }
        try testing.expectEqual(@as(usize, 4), net.chunk_frames[2]);
        const last = &net.nodes[2];
        try testing.expectEqual(@as(u32, 4), last.node.groups.bits(&g, .received).?.popcount());
        try testing.expectEqual(@as(u32, 4), last.node.groups.bits(&g, .rebuilt).?.popcount());
        try testing.expectEqual(@as(usize, 0), net.penalties);
    }
};

test "a published coded group completes at every node, one of them taking only K chunks" {
    var net = try Net.init(gpa);
    defer net.deinit(gpa);
    try net.linkUp();
    try net.publishAndRun(group(1));
    try testing.expectEqual(@as(usize, 0), net.dropped);
    // The receivers' hosts verified every chunk they stored as received.
    try testing.expect(net.nodes[1].codec.proofs_checked >= 4 and net.nodes[2].codec.proofs_checked == 4);
}

test "a published coded group completes at every node with one frame in twenty lost" {
    var net = try Net.init(gpa);
    defer net.deinit(gpa);
    try net.linkUp();
    net.drop_pct = 5;
    for (1..4) |tag| {
        net.delivered = @splat(0);
        net.chunk_frames = @splat(0);
        try net.publishAndRun(group(@intCast(tag)));
        for (&net.nodes) |*w| {
            try w.node.endGroup(group(@intCast(tag)), net.now);
        }
        for (0..64) |_| net.round();
        for (&net.nodes) |*w| try testing.expect(w.node.chunks.isEmpty());
    }
    try testing.expect(net.dropped > 0);
}

test "nothing allocates while nodes publish, receive, verify, decode and expire" {
    var failing = std.testing.FailingAllocator.init(gpa, .{});
    const allocator = failing.allocator();
    var net = try Net.init(allocator);
    defer net.deinit(allocator);
    const allocations = failing.allocations;
    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;

    try net.linkUp();
    net.drop_pct = 5;
    try net.publishAndRun(group(1));
    for (&net.nodes) |*w| try w.node.endGroup(group(1), net.now);
    for (0..200) |_| net.round();

    try testing.expectEqual(allocations, failing.allocations);
    try testing.expectEqual(@as(usize, 0), failing.deallocations);
    try testing.expect(!failing.has_induced_failure);
}

test "the groups a node names, its ties and its pairs are its node's, whatever its connections" {
    var config = support.smallConfig();
    config.max_pending_groups = 2;
    var w = try support.LabWorld.init(gpa, config);
    defer w.deinit(gpa);
    // Peer ids 1 and 5 are connections of one node, 2 of another.
    w.policy.nodes = 4;
    for ([_]PeerId{ 1, 5, 2 }) |peer| try w.link(peer);
    for (0..2) |tag| w.offer(1, group(@intCast(10 + tag)), .singleton(0));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(1, .named));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(5, .named));
    // The node's other connection names no third group, and another node
    // has its own.
    w.offer(5, group(12), .singleton(0));
    try testing.expect(w.node.groups.get(&group(12)) == null);
    try testing.expectEqual(@as(usize, 2), w.node.named.len());
    w.offer(2, group(12), .singleton(0));
    try testing.expectEqual(@as(usize, 3), w.node.named.len());
    for (0..3) |tag| w.want(5, .initStanding(group(@intCast(20 + tag)), .singleton(0)));
    for (0..3) |tag| w.want(1, .initStanding(group(@intCast(30 + tag)), .singleton(0)));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(1, .wanted));
    try testing.expectEqual(@as(usize, 2), w.node.wanted_groups.len());
    // Ties: on groups the domain cannot tell of yet.
    w.domain.installed = @splat(9);
    try testing.expect(w.recv(1, support.labChunk(group(10), 0, 5)));
    try testing.expect(w.recv(1, support.labChunk(group(11), 0, 5)));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(5, .ties));
    try testing.expect(!w.node.tieRoom(1, &group(12), 0, null) and !w.node.tieRoom(5, &group(10), 0, null));
    try testing.expect(w.node.tieRoom(2, &group(12), 0, null));

    // Pairs: the node's share, over both its connections.
    const share = w.node.pairs.share.records;
    for (0..12) |tag| try w.open(group(@intCast(100 + tag)));
    const before = w.node.pairs.countOf(1);
    for (0..12) |tag| w.holding(1, group(@intCast(100 + tag)), .singleton(0), false);
    for (0..12) |tag| w.holding(5, group(@intCast(100 + tag)), .singleton(1), false);
    try testing.expect(before < share);
    try testing.expectEqual(@as(usize, share), w.node.pairs.countOf(1));
    try testing.expectEqual(w.node.pairs.countOf(1), w.node.pairs.countOf(5));
    w.holding(2, group(100), .singleton(1), false);
    try testing.expect(w.node.pairs.peerHas(.{ 2, group(100) }) != null);

    // One connection closes: what it held is given back, and the other's
    // stays charged.
    w.node.disconnectPeer(w.node.slots.stamp(5), w.now);
    w.settle();
    try testing.expect(w.node.pairs.countOf(1) < share and w.node.pairs.countOf(1) > 0);
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(1, .ties));
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.node.disconnectPeer(w.node.slots.stamp(2), w.now);
    w.settle();
    try testing.expect(w.node.pairs.isEmpty() and w.node.named.isEmpty() and w.node.tied.isEmpty());
    // The heartbeat's allowances start again, and nothing holds an account.
    w.beat();
    try testing.expectEqual(@as(usize, 0), w.node.accounts.len());
    w.node.accounts.assertSound();
}

/// The most stack a call into a node may use, from the caller's frame down.
/// Measured, not derived (`StackProbe`): 101 KiB in Debug, where frames are
/// largest, and 54 KiB in ReleaseSafe; the largest frame of the node's own
/// code is `nextToSend`'s, 36 KiB in Debug, which holds the entry it
/// returns. `init` is not counted: it runs once, on the host's own stack,
/// and takes some 270 KiB there in Debug.
const stack_budget: usize = 128 << 10;

/// Measures the stack calls use by what they overwrite: the region below
/// the measuring frame is filled with a pattern, the calls are made, and
/// the lowest byte that lost the pattern is the depth they reached.
const StackProbe = struct {
    const pattern: u8 = 0xa5;
    const span: usize = 4 * stack_budget;
    /// Below a frame's address: clear of its locals and of the red zone.
    const clear: usize = 2048;

    const Scene = struct {
        net: *Net,
        big: *support.LabWorld,
        rebuilt: []support.Chunk,
        failed: ?anyerror = null,
        used: usize = 0,
    };

    noinline fn paint(base: usize) void {
        const low = base - span;
        const high = @min(base, @frameAddress() - clear);
        const bytes: [*]volatile u8 = @ptrFromInt(low);
        for (0..high - low) |i| bytes[i] = pattern;
    }

    noinline fn depth(base: usize) usize {
        const low = base - span;
        const bytes: [*]const volatile u8 = @ptrFromInt(low);
        for (0..span - clear) |i| {
            if (bytes[i] != pattern) return span - i;
        }
        return clear;
    }

    noinline fn calls(scene: *Scene) !void {
        const net = scene.net;
        try net.linkUp();
        net.drop_pct = 5;
        try net.publishAndRun(group(1));
        for (&net.nodes) |*w| try w.node.endGroup(group(1), net.now);
        for (0..100) |_| net.round();

        // A group of as many indices as a bitmap names: offered whole,
        // deferred and taken up, decoded and rebuilt whole.
        const w = scene.big;
        const g = group(7);
        w.offer(1, g, support.allBits(bitmap.max_bitmap_bits));
        _ = w.take(1);
        w.domain.installed = @splat(9);
        try testing.expect(w.recv(1, support.labChunk(g, 0, 5)));
        w.domain.installed = @splat(5);
        try w.node.onGroupsAuthenticated(&.{g}, w.now, w.catalog());
        try testing.expect(w.recv(1, support.labChunk(g, 1, 5)));
        const job = w.node.popDecodeJob(&w.inputs).?;
        const object: support.TestBuffer = .{ .tag = 0xaa, .size = 16 };
        const decoded = try w.node.onDecoded(job.token, object, scene.rebuilt, w.now, w.catalog());
        try testing.expect(decoded.object);
        w.want(1, .initDirect(g, support.allBits(bitmap.max_bitmap_bits)));
        _ = w.take(1);
        w.beat();
        try w.node.endGroup(g, w.now);
        _ = w.advance(types.seconds(1), 1 << 20);
        w.settle();
    }

    noinline fn measure(scene: *Scene) void {
        const base = @frameAddress();
        paint(base);
        calls(scene) catch |err| {
            scene.failed = err;
        };
        scene.used = depth(base);
    }

    fn run(scene: *Scene) void {
        measure(scene);
    }
};

test "no call into the node uses more stack than its budget" {
    const arch = @import("builtin").cpu.arch;
    if (arch != .x86_64 and arch != .aarch64) return error.SkipZigTest;
    if (@import("builtin").os.tag != .linux) return error.SkipZigTest;

    var net = try Net.init(gpa);
    defer net.deinit(gpa);
    var config = support.smallConfig();
    config.capacities.max_stored_chunks = bitmap.max_bitmap_bits + 8;
    config.capacities.max_seen_ids = bitmap.max_bitmap_bits + 8;
    config.capacities.max_asks = 2 * bitmap.max_bitmap_bits;
    config.capacities.max_ask_peers = 2 * bitmap.max_bitmap_bits;
    config.capacities.max_queue_entries_per_peer = 2 * bitmap.max_bitmap_bits;
    config.capacities.fill_quorum = 1;
    const big = try gpa.create(support.LabWorld);
    defer gpa.destroy(big);
    big.* = try support.LabWorld.init(gpa, config);
    defer big.deinit(gpa);
    big.codec.n = bitmap.max_bitmap_bits;
    big.codec.k = 2;
    try big.link(1);
    _ = try big.node.push_out.insert(.{ 1, object_type, 0, 0 });
    const rebuilt = try gpa.alloc(support.Chunk, bitmap.max_bitmap_bits);
    defer gpa.free(rebuilt);
    for (rebuilt, 0..) |*made, index| made.* = support.labChunk(group(7), @intCast(index), 5);

    var scene: StackProbe.Scene = .{ .net = &net, .big = big, .rebuilt = rebuilt };
    const thread = try std.Thread.spawn(.{ .stack_size = StackProbe.span + (8 << 20) }, StackProbe.run, .{&scene});
    thread.join();
    if (scene.failed) |err| return err;
    // The calls were made, and none went past what was painted.
    try testing.expect(scene.used > StackProbe.clear and scene.used < StackProbe.span - StackProbe.clear);
    if (scene.used >= stack_budget) std.debug.print("stack used: {d} bytes\n", .{scene.used});
    try testing.expect(scene.used < stack_budget);
}

test "a group named over two connections of one node is charged to it once" {
    var config = support.smallConfig();
    config.max_pending_groups = 2;
    var w = try support.LabWorld.init(gpa, config);
    defer w.deinit(gpa);
    // Peer ids 1 and 5 are connections of one node.
    w.policy.nodes = 4;
    for ([_]PeerId{ 1, 5 }) |peer| try w.link(peer);
    w.offer(1, group(10), .singleton(0));
    w.offer(5, group(10), .singleton(0));
    try testing.expectEqual(@as(usize, 2), w.node.named.len());
    try testing.expectEqual(@as(u32, 1), w.node.accounts.count(1, .named));
    // The node has a place left, and no third.
    w.offer(5, group(11), .singleton(0));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(5, .named));
    w.offer(1, group(12), .singleton(0));
    try testing.expectEqual(@as(usize, 3), w.node.named.len());
    // A connection closes: the charge stays while the other names the
    // group, and goes with the node's last place for it.
    w.node.disconnectPeer(w.node.slots.stamp(1), w.now);
    w.settle();
    try testing.expectEqual(@as(usize, 2), w.node.named.len());
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(5, .named));
    try w.link(1);
    w.offer(1, group(11), .singleton(0));
    try testing.expectEqual(@as(u32, 2), w.node.accounts.count(5, .named));
    for (0..64) |_| w.beat();
    try testing.expect(w.node.named.isEmpty());
    try testing.expectEqual(@as(u32, 0), w.node.accounts.count(5, .named));
    w.node.accounts.assertSound();
}

test "what the host reports of a connection that closed changes nothing of the one that has its peer id now" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    try w.link(1);
    const old = w.node.slots.stamp(1);
    w.node.disconnectPeer(old, w.now);
    for (0..100_000) |_| {
        if (!w.advance(0, 64).reclaiming) break;
    }
    try testing.expect(w.node.peerFree(1));
    try w.link(1);
    const new = w.node.slots.stamp(1);
    try testing.expect(old.value != new.value);

    w.node.setWriting(old, true);
    try testing.expect(!w.node.sends.isWriting(1));
    w.node.disconnectPeer(old, w.now);
    try testing.expect(w.node.slots.contains(1));
    try testing.expectEqual(new.value, w.node.slots.stamp(1).value);

    w.node.setWriting(new, true);
    try testing.expect(w.node.sends.isWriting(1));
    w.node.disconnectPeer(new, w.now);
    try testing.expect(!w.node.slots.contains(1));
    w.node.disconnectPeer(new, w.now);
    w.node.disconnectPeer(.init(1 << 20, 1), w.now);
}

test "a connection is named by its handle: one of a connection that closed changes nothing, though another has its peer id" {
    var w = try World.init(gpa, support.smallConfig());
    defer w.deinit(gpa);
    const g = group(1);
    try w.store(g, 0, 100);
    const old = try w.node.connectPeer(1, false, w.now, w.catalog());
    // A peer already connected is left as it is, and has its handle.
    try testing.expectEqual(old.value, (try w.node.connectPeer(1, false, w.now, w.catalog())).value);
    w.node.disconnectPeer(old, w.now);
    w.settle();
    try w.link(1);
    const fresh = w.node.slots.stamp(1);
    try testing.expect(fresh.value != old.value and fresh.peerId() == old.peerId());

    // A frame under the old handle is dropped, its chunk not kept.
    var rpc: Node.Rpc = .{};
    rpc.chunk = support.chunkOf(g, 1, 100);
    try rpc.haves.push(.initOffer(g, support.allBits(8)));
    try rpc.wants.push(.initDirect(g, .singleton(0)));
    const dropped = w.node.onFrame(old, &rpc, w.now, w.catalog());
    try testing.expect(!dropped.chunk_kept and !dropped.offered);
    try testing.expect(!w.node.accepted(&g, 1) and w.node.offers.isEmpty());
    try testing.expect(!w.node.hasPending(fresh));
    const part = w.node.onFramePart(old, &rpc, &.{}, false, w.now, w.catalog());
    try testing.expect(!part.chunk_kept and !part.offered and part.probes.isEmpty());
    try testing.expect(w.node.onChunkHead(fresh, &g, 1, null, w.now, w.catalog()));
    try testing.expect(!w.node.onChunkHead(old, &g, 1, null, w.now, w.catalog()));

    // The same frame under the connection's own handle is taken.
    const taken = w.node.onFrame(fresh, &rpc, w.now, w.catalog());
    try testing.expect(taken.chunk_kept and w.node.accepted(&g, 1));
    try testing.expect(w.node.hasPending(fresh) and !w.node.hasPending(old));
    try testing.expectEqual(fresh.value, w.node.nextWritablePeer().?.value);

    // Nothing the host says of the closed connection reaches this one.
    w.node.setLinkSlow(old, true);
    try testing.expect(!w.node.slots.get(1).?.slow);
    w.node.setLinkSlow(fresh, true);
    try testing.expect(w.node.slots.get(1).?.slow);
    try testing.expect(!w.node.noteUnwanted(old, support.chunkId(g, 0)));
    try testing.expect(w.node.noteUnwanted(fresh, support.chunkId(g, 0)));
    w.node.onLeave(old, object_type);
    try testing.expect(w.node.isLinked(1, object_type));
    w.node.disconnectPeer(old, w.now);
    try testing.expect(w.node.slots.contains(1));
    // And its writer has nothing to send.
    try testing.expect(w.node.nextToSend(old, w.now, w.catalog()) == .empty);
    try testing.expect(w.node.nextToSend(fresh, w.now, w.catalog()) == .send);
    w.node.onLeave(fresh, object_type);
    try testing.expect(!w.node.isLinked(1, object_type));
}

/// Carries what two nodes that know each other as peer 1 write, for a
/// round of ten milliseconds, their hosts doing nothing but that.
fn carryBoth(nodes: [2]*support.LabWorld, now: types.Timestamp) void {
    for (nodes, 0..) |from, at| {
        const to = nodes[1 - at];
        from.now = now;
        for (0..256) |_| {
            const handle = from.node.nextWritablePeer() orelse break;
            const entry = switch (from.node.nextToSend(handle, now, from.catalog())) {
                .send => |entry| entry,
                .again, .wait, .empty => continue,
            };
            var rpc = entry.intoRpc();
            for (rpc.wants.slice()) |*want| want.track_promise = false;
            _ = to.node.onFrame(to.node.slots.stamp(1), &rpc, now, to.catalog());
        }
    }
    for (nodes) |w| {
        w.now = now;
        for (0..8) |_| {
            const due = w.node.nextDeadline() orelse break;
            if (due > now) break;
            _ = w.node.advance(now, 4096, w.catalog());
        }
        while (w.node.popRelease()) |_| {}
    }
}

test "an offer made in place of a push is asked for once the node can tell of its group, with no word from the host" {
    var config = support.smallConfig();
    config.capacities.max_queue_entries_per_peer = 8;
    config.capacities.max_stored_chunks = 256;
    config.capacities.max_asks = 512;
    config.capacities.max_ask_peers = 512;
    config.capacities.max_seen_ids = 1024;
    config.capacities.max_sent = 256;
    config.capacities.fill_quorum = 1;
    const n = 48;
    var source = try support.LabWorld.init(gpa, config);
    defer source.deinit(gpa);
    var sink = try support.LabWorld.init(gpa, config);
    defer sink.deinit(gpa);
    const nodes: [2]*support.LabWorld = .{ &source, &sink };
    for (nodes) |w| {
        w.codec.n = n;
        w.codec.k = n;
        w.node.start(w.now);
        try w.link(1);
        _ = try w.node.push_in.insert(.{ 1, object_type, 0, 0 });
        _ = try w.node.push_out.insert(.{ 1, object_type, 0, 0 });
    }
    // The receiver's domain tells of a group from its first chunk on, and
    // its host says nothing of groups: nothing may be asked for before.
    sink.domain.gate_open = false;
    const g = group(1);
    var shards: [n]support.Chunk = undefined;
    for (&shards, 0..) |*shard, index| shard.* = support.labChunk(g, @intCast(index), 0);
    try source.node.publish(g, .{ .n = n, .k = n }, &shards, source.now, source.catalog());
    // The source's queue has room for a few pushes: the rest it offers,
    // once. The offers reach the receiver ahead of the first chunk.
    var now = source.now;
    var chunks: [64]support.LabWorld.NodeType.Rpc = undefined;
    var held_back: usize = 0;
    for (0..256) |_| {
        const handle = source.node.nextWritablePeer() orelse break;
        const entry = switch (source.node.nextToSend(handle, now, source.catalog())) {
            .send => |entry| entry,
            .again, .wait, .empty => continue,
        };
        var rpc = entry.intoRpc();
        if (rpc.chunk != null) {
            chunks[held_back] = rpc;
            held_back += 1;
            continue;
        }
        _ = sink.node.onFrame(sink.node.slots.stamp(1), &rpc, now, sink.catalog());
    }
    try testing.expect(held_back > 0 and held_back < n);
    const offered = sink.node.pairs.offered(.{ 1, g }).?;
    try testing.expectEqual(@as(u32, n - @as(u32, @intCast(held_back))), offered.popcount());
    try testing.expect(sink.node.reserved.isEmpty());
    for (chunks[0..held_back]) |*rpc| {
        _ = sink.node.onFrame(sink.node.slots.stamp(1), rpc, now, sink.catalog());
        sink.domain.gate_open = true;
    }
    for (0..300) |_| {
        now += types.millis(10);
        carryBoth(nodes, now);
    }
    const held = sink.node.groups.bits(&g, .received) orelse Bitmap.empty;
    try testing.expectEqual(@as(u32, n), held.popcount());
}
