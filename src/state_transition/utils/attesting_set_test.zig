const std = @import("std");
const preset = @import("preset").preset;
const attesting_set = @import("attesting_set.zig");

const seed: [32]u8 = blk: {
    var bytes: [32]u8 = undefined;
    for (&bytes, 0..) |*b, i| b.* = @intCast(i);
    break :blk bytes;
};

test "orbit draws compute_shuffled_index positions of the candidates" {
    const allocator = std.testing.allocator;
    var candidates: [100]u64 = undefined;
    for (&candidates, 0..) |*candidate, i| candidate.* = 3 * i + 1;

    const orbit = try attesting_set.computeOrbitIndices(allocator, 10, &seed, &candidates);
    defer allocator.free(orbit);

    // Reference values from the spec's `compute_shuffled_index`
    const expected: [10]u64 = switch (preset.SHUFFLE_ROUND_COUNT) {
        10 => .{ 16, 52, 73, 88, 97, 190, 214, 262, 286, 292 },
        90 => .{ 4, 22, 31, 52, 166, 175, 187, 211, 271, 277 },
        else => return error.SkipZigTest,
    };
    try std.testing.expectEqualSlices(u64, &expected, orbit);
}

test "orbit takes every candidate when there are fewer than its size" {
    const allocator = std.testing.allocator;
    const candidates = [_]u64{ 2, 5, 9 };
    const orbit = try attesting_set.computeOrbitIndices(allocator, 10, &seed, &candidates);
    defer allocator.free(orbit);
    try std.testing.expectEqualSlices(u64, &candidates, orbit);
}

test "core rank orders by effective balance, then the per-epoch hash, then the index" {
    const rank = attesting_set.CoreRank.compute(&seed, 5, preset.MAX_EFFECTIVE_BALANCE_IZAR);
    try std.testing.expectEqual(0, rank.balance_gap);
    try std.testing.expectEqual(14368694338812762208, rank.tie_breaker);

    const richer = attesting_set.CoreRank.compute(&seed, 7, 64_000_000_000);
    const poorer = attesting_set.CoreRank.compute(&seed, 1, 32_000_000_000);
    try std.testing.expect(attesting_set.CoreRank.lessThan({}, richer, poorer));
    try std.testing.expect(!attesting_set.CoreRank.lessThan({}, poorer, richer));
}

test "sorted indices reject a member beyond the validator index range of u32" {
    const allocator = std.testing.allocator;
    var core = [_]u64{ 5, std.math.maxInt(u32) };
    var orbit = [_]u64{ 1, @as(u64, std.math.maxInt(u32)) + 1 };
    const set: attesting_set.AttestingSet = .{ .epoch = 0, .core = &core, .orbit = &orbit, .orbit_candidate_count = 2 };
    try std.testing.expectError(error.InvalidAttestingSetIndex, set.sortedIndices(allocator));

    orbit[1] = 2;
    const indices = try set.sortedIndices(allocator);
    defer allocator.free(indices);
    try std.testing.expectEqualSlices(u32, &.{ 1, 2, 5, std.math.maxInt(u32) }, indices);
}
