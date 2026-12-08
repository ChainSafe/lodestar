const std = @import("std");
const state_transition = @import("state_transition");
const attestation = @import("attestation.zig");
const ShufflingCache = @import("ShufflingCache.zig");

const EpochShufflingRc = state_transition.EpochShufflingRc;

fn root(n: u8) [32]u8 {
    return @splat(n);
}

fn shufflingRc(allocator: std.mem.Allocator, epoch: u64) !*EpochShufflingRc {
    const shuffling = blk: {
        const active = try allocator.alloc(u32, 4);
        errdefer allocator.free(active);
        for (active, 0..) |*index, i| index.* = @intCast(i);
        break :blk try attestation.EpochShuffling.init(allocator, std.testing.io, @splat(1), epoch, active);
    };
    errdefer shuffling.deinit();

    return EpochShufflingRc.create(allocator, shuffling);
}

fn refs(rc: *EpochShufflingRc) u32 {
    return rc._ref_count.load(.monotonic);
}

fn contains(cache: *const ShufflingCache, epoch: u64, decision_root: [32]u8) bool {
    for (cache.items()) |entry| {
        if (entry.epoch == epoch and std.mem.eql(u8, &entry.decision_root, &decision_root)) return true;
    }
    return false;
}

test "adds a reference per new key and keeps different roots of one epoch" {
    const allocator = std.testing.allocator;
    const rc = try shufflingRc(allocator, 2);
    defer rc.unref();

    var cache: ShufflingCache = .{};
    defer cache.deinit();

    try std.testing.expect(cache.add(2, root(1), rc));
    try std.testing.expect(!cache.add(2, root(1), rc));
    try std.testing.expect(cache.add(2, root(2), rc));
    try std.testing.expectEqual(@as(usize, 2), cache.items().len);
    try std.testing.expectEqual(@as(u32, 3), refs(rc));
}

test "prune releases the shufflings of older epochs and refuses them later" {
    const allocator = std.testing.allocator;
    const old = try shufflingRc(allocator, 1);
    defer old.unref();
    const kept = try shufflingRc(allocator, 2);
    defer kept.unref();

    var cache: ShufflingCache = .{};
    defer cache.deinit();

    _ = cache.add(1, root(1), old);
    _ = cache.add(2, root(2), kept);
    _ = cache.add(1, root(3), old);
    cache.prune(2);

    try std.testing.expectEqual(@as(usize, 1), cache.items().len);
    try std.testing.expect(contains(&cache, 2, root(2)));
    try std.testing.expectEqual(@as(u32, 1), refs(old));
    try std.testing.expectEqual(@as(u32, 2), refs(kept));

    try std.testing.expect(!cache.add(1, root(4), old));
    cache.prune(0);
    try std.testing.expect(!cache.add(1, root(4), old));
    try std.testing.expectEqual(@as(u32, 1), refs(old));
}

test "a full cache drops the oldest shuffling of its lowest epoch" {
    const allocator = std.testing.allocator;
    const rc = try shufflingRc(allocator, 3);
    defer rc.unref();

    var cache: ShufflingCache = .{};
    defer cache.deinit();

    // Epoch 3 first, then epoch 2 twice, then epoch 4 until full.
    _ = cache.add(3, root(0), rc);
    _ = cache.add(2, root(1), rc);
    _ = cache.add(2, root(2), rc);
    var n: u8 = 3;
    while (cache.items().len < ShufflingCache.capacity) : (n += 1) _ = cache.add(4, root(n), rc);

    try std.testing.expect(!cache.add(1, root(100), rc));
    try std.testing.expect(cache.add(4, root(101), rc));
    try std.testing.expect(!contains(&cache, 2, root(1)));
    try std.testing.expect(contains(&cache, 2, root(2)));
    try std.testing.expect(contains(&cache, 4, root(101)));
    try std.testing.expect(cache.add(4, root(102), rc));
    try std.testing.expect(!contains(&cache, 2, root(2)));
    try std.testing.expect(cache.add(4, root(103), rc));
    try std.testing.expect(!contains(&cache, 3, root(0)));
    try std.testing.expect(cache.add(4, root(104), rc));
    try std.testing.expect(!contains(&cache, 4, root(3)));
    try std.testing.expect(contains(&cache, 4, root(4)));
    try std.testing.expectEqual(@as(usize, ShufflingCache.capacity), cache.items().len);
    try std.testing.expectEqual(@as(u32, ShufflingCache.capacity + 1), refs(rc));
}
