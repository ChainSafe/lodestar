const std = @import("std");
const preset = @import("preset").preset;
const ChainConfig = @import("config").ChainConfig;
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

test "core size steps through the levels of a cycle and starts over" {
    var chain: ChainConfig = @import("config").mainnet.config.chain;
    chain.CORE_SIZE = 4096;
    chain.CORE_SIZE_MAX = 19456;
    chain.CORE_SIZE_CYCLE_EPOCHS = 16;
    chain.CORE_SIZE_HOLD_EPOCHS = 2;
    for (0..64) |epoch| {
        const level = (epoch % 32) / 2;
        try std.testing.expectEqual(4096 + 1024 * level, try attesting_set.computeCoreSize(&chain, epoch));
        try std.testing.expectEqual(epoch % 2 == 0, attesting_set.isNewCoreLevel(&chain, epoch));
    }

    chain.CORE_SIZE_CYCLE_EPOCHS = 1;
    try std.testing.expectEqual(4096, try attesting_set.computeCoreSize(&chain, 30));
    try std.testing.expect(!attesting_set.isNewCoreLevel(&chain, 30));
}
