//! Vector provenance:
//!  - proposer and sync-committee vectors: Lodestar's earlier Zig implementation
//!  - validation-order and error-path cases: written for this port; the
//!    reference crashes on those inputs, so it has no equivalent

const std = @import("std");
const committee_indices = @import("committee_indices.zig");

const SEED_SIZE = @import("swap_or_not_shuffle").SEED_SIZE;

const MAX_EFFECTIVE_BALANCE: i64 = 32_000_000_000;
const MAX_EFFECTIVE_BALANCE_ELECTRA: i64 = 2_048_000_000_000;
const EFFECTIVE_BALANCE_INCREMENT: i64 = 1_000_000_000;

fn testBalances(comptime vc: usize) struct { indices: [vc]u32, increments: [vc]u16 } {
    var indices: [vc]u32 = undefined;
    var increments: [vc]u16 = undefined;
    for (0..vc) |i| {
        indices[i] = @intCast(i);
        increments[i] = @intCast(32 + 32 * (i % 64));
    }
    return .{ .indices = indices, .increments = increments };
}

test "computeProposerIndex matches reference vectors" {
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const data = testBalances(1000);
    const rounds = 90;

    const phase0_index = try committee_indices.computeProposerIndex(
        seed[0..],
        data.indices[0..],
        data.increments[0..],
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
    );
    try std.testing.expectEqual(@as(u32, 789), phase0_index);

    const electra_index = try committee_indices.computeProposerIndexElectra(
        seed[0..],
        data.indices[0..],
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
    );
    try std.testing.expectEqual(@as(u32, 161), electra_index);
}

test "computeSyncCommitteeIndices matches reference vectors" {
    const allocator = std.testing.allocator;
    const seed = [_]u8{
        74,  7,   102, 54,  84, 136, 68, 56,  19,  191, 186, 58,  72,  53, 151, 49,
        220, 123, 42,  116, 59, 7,   73, 162, 110, 145, 93,  199, 163, 66, 85,  34,
    };
    const data = testBalances(1000);
    const rounds = 90;

    var phase0: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        seed[0..],
        data.indices[0..],
        data.increments[0..],
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
        &phase0,
    );

    const expected_phase0 = [_]u32{
        293, 726, 771, 677, 530, 475, 322, 66,  521, 106, 774, 23,  508, 410, 526, 44,
        213, 948, 248, 903, 85,  853, 171, 679, 309, 791, 851, 817, 609, 119, 128, 983,
    };
    try std.testing.expectEqualSlices(u32, expected_phase0[0..], &phase0);

    var electra: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        seed[0..],
        data.indices[0..],
        data.increments[0..],
        .two,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
        &electra,
    );

    const expected_electra = [_]u32{
        726, 475, 521, 23,  508, 410, 213, 948, 248, 85,  171, 309, 791, 817, 119, 126,
        651, 416, 273, 471, 739, 290, 588, 840, 665, 945, 496, 158, 757, 616, 226, 766,
    };
    try std.testing.expectEqualSlices(u32, expected_electra[0..], &electra);
}

fn expectSyncCommitteeMatchesGetCommitteeIndices(
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    rounds: u32,
) !void {
    const allocator = std.testing.allocator;
    const committee_size = 32;

    var expected: [committee_size]u32 = undefined;
    try committee_indices.getCommitteeIndices(
        seed,
        active_indices,
        effective_balance_increments,
        .two,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
        &expected,
    );

    var actual: [committee_size]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        seed,
        active_indices,
        effective_balance_increments,
        .two,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        rounds,
        &actual,
    );

    try std.testing.expectEqualSlices(u32, &expected, &actual);
}

/// The random value the samplers draw for their first candidate.
fn firstRandomValue(seed: *const [SEED_SIZE]u8) u16 {
    var hash: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(&(seed.* ++ @as([8]u8, @splat(0))), &hash, .{});
    return std.mem.readInt(u16, hash[0..2], .little);
}

test "computeSyncCommitteeIndicesInto matches getCommitteeIndices on low-balance sets" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(0xc3));

    // Cover candidate wraparound and 256-position shuffle-hash boundaries.
    for ([_]usize{ 1, 2, 17, 255, 256, 257, 1000, 4097 }) |active_count| {
        const active_indices = try allocator.alloc(u32, active_count);
        defer allocator.free(active_indices);

        const effective_balance_increments = try allocator.alloc(u16, 2 * active_count);
        defer allocator.free(effective_balance_increments);

        // Validator indices differ from list positions, as they do once validators have exited.
        for (active_indices, 0..) |*index, i| index.* = @intCast(2 * i + 1);
        for (effective_balance_increments, 0..) |*increment, i| {
            increment.* = @intCast(32 + 32 * (i % 7));
        }

        // 0 and 256 rounds stay with `getCommitteeIndices`, so they exercise the fallback.
        for ([_]u32{ 0, 1, 10, 90, 255, 256 }) |rounds| {
            try expectSyncCommitteeMatchesGetCommitteeIndices(
                &seed,
                active_indices,
                effective_balance_increments,
                rounds,
            );
        }
    }
}

test "computeSyncCommitteeIndicesInto accepts a full balance on the largest random value" {
    var seed = @as([SEED_SIZE]u8, @splat(0));
    std.mem.writeInt(u64, seed[0..8], 14867, .little);
    try std.testing.expectEqual(65535, firstRandomValue(&seed));

    // 2048 * 65535 >= 2048 * 65535 holds with equality, so the first candidate is accepted.
    const active_indices = [_]u32{ 0, 1, 2, 3 };
    const effective_balance_increments = @as([4]u16, @splat(2048));
    try expectSyncCommitteeMatchesGetCommitteeIndices(
        &seed,
        &active_indices,
        &effective_balance_increments,
        90,
    );
}

test "computeSyncCommitteeIndicesInto rejects a 32 ETH validator on random value 1024" {
    var seed = @as([SEED_SIZE]u8, @splat(0));
    std.mem.writeInt(u64, seed[0..8], 46894, .little);
    try std.testing.expectEqual(1024, firstRandomValue(&seed));

    // 32 * 65535 is 32 short of 2048 * 1024, so the first candidate is rejected.
    const active_indices = [_]u32{ 0, 1, 2, 3 };
    const effective_balance_increments = @as([4]u16, @splat(32));
    try expectSyncCommitteeMatchesGetCommitteeIndices(
        &seed,
        &active_indices,
        &effective_balance_increments,
        90,
    );
}

test "computeSyncCommitteeIndicesInto reports the same input errors as getCommitteeIndices" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const short_seed = @as([31]u8, @splat(1));
    const one_index = [_]u32{0};
    const one_increment = [_]u16{32};
    var out: [32]u32 = undefined;

    // A one-entry list is never shuffled, so the seed length has to be checked separately.
    try std.testing.expectError(error.InvalidSeedLength, committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        &short_seed,
        &one_index,
        &one_increment,
        .two,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &out,
    ));

    const out_of_bounds_index = [_]u32{5};
    try std.testing.expectError(
        error.EffectiveBalanceIncrementsOutOfBounds,
        committee_indices.computeSyncCommitteeIndicesInto(
            allocator,
            std.testing.io,
            &seed,
            &out_of_bounds_index,
            &one_increment,
            .two,
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            EFFECTIVE_BALANCE_INCREMENT,
            90,
            &out,
        ),
    );

    try std.testing.expectError(
        error.EmptyActiveIndices,
        committee_indices.computeSyncCommitteeIndicesInto(
            allocator,
            std.testing.io,
            &seed,
            &[_]u32{},
            &one_increment,
            .two,
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            EFFECTIVE_BALANCE_INCREMENT,
            90,
            &out,
        ),
    );

    try std.testing.expectError(
        error.InvalidEffectiveBalanceIncrement,
        committee_indices.computeSyncCommitteeIndicesInto(
            allocator,
            std.testing.io,
            &seed,
            &one_index,
            &one_increment,
            .two,
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            0,
            90,
            &out,
        ),
    );
}

test "computeSyncCommitteeIndices with one random byte matches getCommitteeIndices" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(0x5a));
    const active_indices = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7 };
    // Below the 32 increment maximum, so one and two random bytes select different committees.
    const effective_balance_increments = [_]u16{ 16, 18, 20, 22, 24, 26, 28, 30 };

    var expected: [32]u32 = undefined;
    try committee_indices.getCommitteeIndices(
        &seed,
        &active_indices,
        &effective_balance_increments,
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &expected,
    );

    var actual: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        &seed,
        &active_indices,
        &effective_balance_increments,
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &actual,
    );

    try std.testing.expectEqualSlices(u32, &expected, &actual);
}

test "computeSyncCommitteeIndicesInto wraps like getCommitteeIndices on an oversized balance" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(0x5a));
    const active_indices = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7 };
    const effective_balance_increments = [_]u16{ 16, 18, 20, 22, 24, 26, 28, 30 };
    // The maximum increment count times a random value overflows an i64.
    const max_effective_balance = std.math.maxInt(i64);
    const effective_balance_increment = 1;

    var expected: [32]u32 = undefined;
    try committee_indices.getCommitteeIndices(
        &seed,
        &active_indices,
        &effective_balance_increments,
        .two,
        max_effective_balance,
        effective_balance_increment,
        90,
        &expected,
    );

    var actual: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        &seed,
        &active_indices,
        &effective_balance_increments,
        .two,
        max_effective_balance,
        effective_balance_increment,
        90,
        &actual,
    );

    try std.testing.expectEqualSlices(u32, &expected, &actual);
}

test "computeSyncCommitteeIndicesInto matches getCommitteeIndices on a negative maximum balance" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(0x5a));
    const active_indices = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7 };
    const effective_balance_increments = [_]u16{ 16, 18, 20, 22, 24, 26, 28, 30 };
    const max_effective_balance = -EFFECTIVE_BALANCE_INCREMENT;

    var expected: [32]u32 = undefined;
    try committee_indices.getCommitteeIndices(
        &seed,
        &active_indices,
        &effective_balance_increments,
        .two,
        max_effective_balance,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &expected,
    );

    var actual: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        &seed,
        &active_indices,
        &effective_balance_increments,
        .two,
        max_effective_balance,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &actual,
    );

    try std.testing.expectEqualSlices(u32, &expected, &actual);
}

fn sampleLowBalanceSyncCommittee(allocator: std.mem.Allocator) !void {
    const seed = @as([SEED_SIZE]u8, @splat(0x5a));
    const active_indices = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7 };
    const effective_balance_increments = @as([8]u16, @splat(32));

    var committee: [32]u32 = undefined;
    try committee_indices.computeSyncCommitteeIndicesInto(
        allocator,
        std.testing.io,
        &seed,
        &active_indices,
        &effective_balance_increments,
        .two,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &committee,
    );
}

test "memory_safety: computeSyncCommitteeIndicesInto frees everything when an allocation fails" {
    try std.testing.checkAllAllocationFailures(
        std.testing.allocator,
        sampleLowBalanceSyncCommittee,
        .{},
    );
}

test "computeSyncCommitteeIndicesInto allocates only shuffle scratch from its allocator for low and high balances" {
    const seed = @as([SEED_SIZE]u8, @splat(0x5a));
    var active_indices: [4097]u32 = undefined;
    for (&active_indices, 0..) |*index, i| index.* = @intCast(i);

    for ([_]u16{ 32, 2048 }) |balance| {
        const effective_balance_increments = @as([active_indices.len]u16, @splat(balance));
        var out: [32]u32 = undefined;
        var expected: [out.len]u32 = undefined;
        try committee_indices.getCommitteeIndices(
            &seed,
            &active_indices,
            &effective_balance_increments,
            .two,
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            EFFECTIVE_BALANCE_INCREMENT,
            90,
            &expected,
        );

        var counting = std.testing.FailingAllocator.init(std.testing.allocator, .{});
        try committee_indices.computeSyncCommitteeIndicesInto(
            counting.allocator(),
            std.testing.io,
            &seed,
            &active_indices,
            &effective_balance_increments,
            .two,
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            EFFECTIVE_BALANCE_INCREMENT,
            90,
            &out,
        );
        try std.testing.expectEqualSlices(u32, &expected, &out);
        try std.testing.expect(counting.allocations <= 1);
    }
}

test "getCommitteeIndices rejects empty active indices" {
    var out: [1]u32 = undefined;
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const active_indices = [_]u32{};
    const increments = [_]u16{};

    try std.testing.expectError(error.EmptyActiveIndices, committee_indices.getCommitteeIndices(
        seed[0..],
        active_indices[0..],
        increments[0..],
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &out,
    ));
}

test "getCommitteeIndices rejects zero effective balance increment" {
    var out: [1]u32 = undefined;
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const active_indices = [_]u32{0};
    const increments = [_]u16{32};

    try std.testing.expectError(error.InvalidEffectiveBalanceIncrement, committee_indices.getCommitteeIndices(
        seed[0..],
        active_indices[0..],
        increments[0..],
        .one,
        MAX_EFFECTIVE_BALANCE,
        0,
        90,
        &out,
    ));
}

test "getCommitteeIndices rejects out-of-bounds candidate index" {
    var out: [1]u32 = undefined;
    const seed = @as([SEED_SIZE]u8, @splat(1));
    // a single active index >= effective_balance_increments.len (1) triggers
    // the out-of-bounds lookup on the very first candidate.
    const active_indices = [_]u32{5};
    const increments = [_]u16{32};

    try std.testing.expectError(error.EffectiveBalanceIncrementsOutOfBounds, committee_indices.getCommitteeIndices(
        seed[0..],
        active_indices[0..],
        increments[0..],
        .one,
        MAX_EFFECTIVE_BALANCE,
        EFFECTIVE_BALANCE_INCREMENT,
        90,
        &out,
    ));
}

test "computePtcIndices matches naive reference vector" {
    const allocator = std.testing.allocator;
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const data = testBalances(100);

    const result = try allocator.alloc(u32, 32);
    defer allocator.free(result);
    try committee_indices.computePtcIndicesInto(
        seed[0..],
        data.indices[0..],
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        result,
    );

    // generated with the naive lodestar PTC sampler ported in
    // https://github.com/ChainSafe/swap-or-not-shuffle/pull/24
    const expected = [_]u32{
        4,  8,  9,  15, 20, 22, 30, 31, 32, 35, 38, 41, 42, 44, 45, 46,
        49, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 78, 81, 83, 84,
    };
    try std.testing.expectEqualSlices(u32, expected[0..], result);
}

test "computePtcIndicesForEpoch matches naive reference vector" {
    const allocator = std.testing.allocator;
    const epoch_seed = @as([SEED_SIZE]u8, @splat(2));
    const data = testBalances(80);
    const slot_offsets = [_]u32{ 0, 20, 40, 60, 80 };

    const result = try allocator.alloc(u32, 4 * 8);
    defer allocator.free(result);
    try committee_indices.computePtcIndicesForEpochInto(
        epoch_seed[0..],
        5,
        4,
        data.indices[0..],
        slot_offsets[0..],
        data.increments[0..],
        8,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        result,
    );

    const expected = [_]u32{
        8,  9,  10, 15, 16, 14, 16, 4,  21, 26, 27, 28, 29, 30, 31, 35,
        40, 42, 44, 45, 46, 47, 48, 49, 60, 62, 63, 68, 76, 60, 62, 63,
    };
    try std.testing.expectEqualSlices(u32, expected[0..], result);
}

test "computePtcIndicesForEpoch slots agree with computePtcIndices" {
    const allocator = std.testing.allocator;
    const epoch_seed = @as([SEED_SIZE]u8, @splat(2));
    const data = testBalances(80);
    const slot_offsets = [_]u32{ 0, 20, 40, 60, 80 };
    const start_slot = 5;
    const ptc_size = 8;

    const epoch_result = try allocator.alloc(u32, 4 * ptc_size);
    defer allocator.free(epoch_result);
    try committee_indices.computePtcIndicesForEpochInto(
        epoch_seed[0..],
        start_slot,
        4,
        data.indices[0..],
        slot_offsets[0..],
        data.increments[0..],
        ptc_size,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        epoch_result,
    );

    const Sha256 = std.crypto.hash.sha2.Sha256;
    for (0..4) |slot| {
        var input = @as([(SEED_SIZE + 8)]u8, @splat(0));
        @memcpy(input[0..SEED_SIZE], epoch_seed[0..]);
        std.mem.writeInt(u64, input[SEED_SIZE..][0..8], start_slot + slot, .little);
        var slot_seed: [SEED_SIZE]u8 = undefined;
        Sha256.hash(&input, &slot_seed, .{});

        const slot_result = try allocator.alloc(u32, ptc_size);
        defer allocator.free(slot_result);
        try committee_indices.computePtcIndicesInto(
            slot_seed[0..],
            data.indices[slot_offsets[slot]..slot_offsets[slot + 1]],
            data.increments[0..],
            MAX_EFFECTIVE_BALANCE_ELECTRA,
            EFFECTIVE_BALANCE_INCREMENT,
            slot_result,
        );
        try std.testing.expectEqualSlices(u32, slot_result, epoch_result[slot * ptc_size ..][0..ptc_size]);
    }
}

test "computePtcIndicesInto rejects invalid inputs gracefully" {
    const good_seed = @as([SEED_SIZE]u8, @splat(1));
    const bad_seed = @as([31]u8, @splat(1));
    const data = testBalances(10);
    var out: [8]u32 = undefined;

    try std.testing.expectError(error.InvalidSeedLength, committee_indices.computePtcIndicesInto(
        bad_seed[0..],
        data.indices[0..],
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..],
    ));

    try std.testing.expectError(error.EmptyActiveIndices, committee_indices.computePtcIndicesInto(
        good_seed[0..],
        &[_]u32{},
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..],
    ));

    try std.testing.expectError(error.InvalidEffectiveBalanceIncrement, committee_indices.computePtcIndicesInto(
        good_seed[0..],
        data.indices[0..],
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        0,
        out[0..],
    ));

    // candidate index beyond the increments slice
    const oob_indices = [_]u32{99};
    const short_increments = [_]u16{32};
    try std.testing.expectError(error.EffectiveBalanceIncrementsOutOfBounds, committee_indices.computePtcIndicesInto(
        good_seed[0..],
        oob_indices[0..],
        short_increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..],
    ));

    // an empty `out` is a no-op where the reference would loop forever
    try committee_indices.computePtcIndicesInto(
        good_seed[0..],
        data.indices[0..],
        data.increments[0..],
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..0],
    );
}

test "computePtcIndicesForEpochInto rejects invalid inputs gracefully" {
    const epoch_seed = @as([SEED_SIZE]u8, @splat(2));
    const data = testBalances(80);
    var out: [4 * 8]u32 = undefined;

    // too few offsets for the slot count
    const short_offsets = [_]u32{ 0, 20 };
    try std.testing.expectError(error.InvalidSlotOffsets, committee_indices.computePtcIndicesForEpochInto(
        epoch_seed[0..],
        0,
        4,
        data.indices[0..],
        short_offsets[0..],
        data.increments[0..],
        8,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..],
    ));

    // offsets beyond the shuffling length
    const oob_offsets = [_]u32{ 0, 20, 40, 60, 999 };
    try std.testing.expectError(error.InvalidSlotOffsets, committee_indices.computePtcIndicesForEpochInto(
        epoch_seed[0..],
        0,
        4,
        data.indices[0..],
        oob_offsets[0..],
        data.increments[0..],
        8,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0..],
    ));

    // out length must match slots_per_epoch * ptc_size
    const good_offsets = [_]u32{ 0, 20, 40, 60, 80 };
    try std.testing.expectError(error.InvalidOutputLength, committee_indices.computePtcIndicesForEpochInto(
        epoch_seed[0..],
        0,
        4,
        data.indices[0..],
        good_offsets[0..],
        data.increments[0..],
        8,
        MAX_EFFECTIVE_BALANCE_ELECTRA,
        EFFECTIVE_BALANCE_INCREMENT,
        out[0 .. out.len - 1],
    ));
}
