const std = @import("std");
const GossipQueue = @import("GossipQueue.zig");
const clock: GossipQueue.ClockSnapshot = .{ .now_ms = 1, .current_slot = 0, .current_slot_with_gossip_disparity = 0 };
const limits = @import("limits.zig");

test "block notification during dependency check retries and late report cannot settle an expired claim" {
    var queue = try GossipQueue.init(std.testing.allocator, @as(limits.Limits, @splat(.{ .items = 4, .bytes = 4096 })), 123);
    defer queue.deinit();
    const data: [240]u8 = @splat(0);
    try std.testing.expect(try queue.enqueue(.{
        .kind = .beacon_attestation,
        .fork = .electra,
        .fork_digest = @splat(1),
        .peer = @splat(2),
        .receipt = &.{},
        .ssz_bytes = &data,
        .deadline_ms = 100,
    }, clock));
    const check = queue.claimChecks(2, 1);
    try std.testing.expectEqual(1, check.len);
    queue.notifyBlock(@splat(0));
    try std.testing.expect(queue.classify(check.tokens[0], .await_block));
    const retry = queue.claimChecks(3, 1);
    try std.testing.expectEqual(1, retry.len);
    try std.testing.expect(queue.classify(retry.tokens[0], .ready));
    queue.maintain(60, 0);
    const batch = queue.claim(60);
    try std.testing.expectEqual(1, batch.len);
    queue.finish(&batch);
    queue.expire(100);
    try std.testing.expect(!queue.complete(batch.tokens[0], 101, false));
    try std.testing.expectEqual(1, queue.drops[@backingInt(GossipQueue.Kind.beacon_attestation)].get(.expired));
    try std.testing.expectEqual(0, queue.occupied);
}

test "newest-first replacement preserves delivered work and rejects stale tokens after reuse" {
    const k = @backingInt(GossipQueue.Kind.sync_committee);
    var queue = try GossipQueue.init(std.testing.allocator, @as(limits.Limits, @splat(.{ .items = 2, .bytes = 4096 })), 123);
    defer queue.deinit();
    var message: GossipQueue.GossipMessage = .{
        .kind = .sync_committee,
        .fork = .altair,
        .fork_digest = @splat(0),
        .peer = @splat(1),
        .receipt = "receipt",
        .ssz_bytes = "first",
        .deadline_ms = 100,
    };
    try std.testing.expect(try queue.enqueue(message, clock));
    try std.testing.expect(!try queue.enqueue(message, clock));
    const batch = queue.claim(1);
    queue.finish(&batch);
    const first = batch.tokens[0];
    message.peer = @splat(2);
    message.ssz_bytes = "second";
    try std.testing.expect(try queue.enqueue(message, clock));
    message.peer = @splat(3);
    message.ssz_bytes = "third";
    try std.testing.expect(try queue.enqueue(message, clock));
    try std.testing.expectEqual(1, queue.executing_items[k]);
    try std.testing.expectEqual(0, queue.claim(2).len);
    try std.testing.expect(queue.complete(first, 2, false));
    const next = queue.claim(2);
    try std.testing.expectEqualStrings("third", queue.get(next.tokens[0]).?.ssz_bytes);
    queue.finish(&next);
    try std.testing.expect(queue.complete(next.tokens[0], 3, false));
    try std.testing.expect(try queue.enqueue(message, clock));
    const reuse = queue.claim(3);
    try std.testing.expectEqual(first.index, reuse.tokens[0].index);
    try std.testing.expect(reuse.tokens[0].generation > first.generation);
    queue.finish(&reuse);
    try std.testing.expect(!queue.complete(first, 4, false));
    try std.testing.expect(queue.complete(reuse.tokens[0], 4, false));
    try std.testing.expectEqual(0, queue.used_bytes[k]);
    try std.testing.expectEqual(0, queue.executing_bytes[k]);
    try std.testing.expectEqual(0, queue.sources.count());
}

test "allocation failure leaves an admitted replacement victim intact" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, exerciseAdmission, .{});
}

fn exerciseAdmission(allocator: std.mem.Allocator) !void {
    var queue = try GossipQueue.init(allocator, @as(limits.Limits, @splat(.{ .items = 2, .bytes = 4096 })), 123);
    defer queue.deinit();
    var message: GossipQueue.GossipMessage = .{
        .kind = .sync_committee,
        .fork = .altair,
        .fork_digest = @splat(0),
        .peer = @splat(2),
        .receipt = "receipt",
        .ssz_bytes = "message",
        .deadline_ms = 100,
    };
    try std.testing.expect(try queue.enqueue(message, clock));
    message.peer = @splat(3);
    try std.testing.expect(try queue.enqueue(message, clock));
    message.peer = @splat(4);
    const accepted = queue.enqueue(message, clock) catch |err| {
        try std.testing.expectEqual(2, queue.occupied);
        try std.testing.expectEqual(2, queue.sources.count());
        return err;
    };
    try std.testing.expect(accepted);
    try std.testing.expectEqual(2, queue.occupied);
}
