//! Committee sampling weighted by effective balance: proposers, sync committees and payload
//! timeliness committees. Candidates come from the swap-or-not shuffle.
//! Port of the sampling half of https://github.com/ChainSafe/swap-or-not-shuffle/blob/main/src/lib.rs

const std = @import("std");
const Allocator = std.mem.Allocator;
const shuffle = @import("swap_or_not_shuffle");
const sha256 = shuffle.sha256;
const ComputeShuffledIndex = shuffle.ComputeShuffledIndex;
const ShufflingError = shuffle.ShufflingError;
const SEED_SIZE = shuffle.SEED_SIZE;
const unshuffleListParallel = shuffle.unshuffleListParallel;

/// Pre-electra the byte count for the random value is 1, post-electra it is 2.
pub const ByteCount = enum(u8) {
    one = 1,
    two = 2,
};

pub const CommitteeIndicesError = ShufflingError || error{
    EmptyActiveIndices,
    InvalidEffectiveBalanceIncrement,
    EffectiveBalanceIncrementsOutOfBounds,
};

/// Fills caller-owned `out` with indices weighted by effective balance.
/// `out` must not alias the inputs. An error may leave it partially written.
pub fn getCommitteeIndices(
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    rand_byte_count: ByteCount,
    max_effective_balance: i64,
    effective_balance_increment: i64,
    rounds: u32,
    out: []u32,
) CommitteeIndicesError!void {
    // reference divergence: error instead of risking invoking unchecked arithmetic
    if (active_indices.len == 0) {
        return error.EmptyActiveIndices;
    }
    if (effective_balance_increment == 0) {
        return error.InvalidEffectiveBalanceIncrement;
    }

    const max_random_value: i64 = switch (rand_byte_count) {
        .one => 0xff,
        .two => 0xffff,
    };
    const hash_increment: u32 = switch (rand_byte_count) {
        .one => 32,
        .two => 16,
    };
    const max_effective_balance_increment = @divTrunc(max_effective_balance, effective_balance_increment);

    var compute_shuffled_index = try ComputeShuffledIndex.init(seed, @intCast(active_indices.len), rounds);

    var i: u32 = 0;
    var count: usize = 0;
    // seed + 8 bytes of little-endian counter; only the low 4 bytes are ever
    // written, matching the reference which hashes the full 40-byte buffer.
    var cached_hash_input = @as([(SEED_SIZE + 8)]u8, @splat(0));
    // seed length was validated by ComputeShuffledIndex.init
    @memcpy(cached_hash_input[0..SEED_SIZE], seed);
    var cached_hash: [sha256.digest_length]u8 = undefined;

    while (count < out.len) {
        const index: u32 = @intCast(i % active_indices.len);
        const candidate_index = active_indices[compute_shuffled_index.get(index)];

        if (i % hash_increment == 0) {
            std.mem.writeInt(u32, cached_hash_input[SEED_SIZE..][0..4], i / hash_increment, .little);
            sha256.hash(&cached_hash_input, &cached_hash);
        }

        const random_value: i64 = switch (rand_byte_count) {
            .one => cached_hash[i % 32],
            .two => std.mem.readInt(u16, cached_hash[(i % 16) * 2 ..][0..2], .little),
        };

        if (candidate_index >= effective_balance_increments.len) {
            // the reference panics on the out-of-bounds read
            return error.EffectiveBalanceIncrementsOutOfBounds;
        }
        const candidate_effective_balance_increment: i64 = effective_balance_increments[candidate_index];

        // wrapping multiplies mirror the reference release-mode behavior for
        // absurd (but JS-reachable) maxEffectiveBalanceElectra values; valid
        // inputs never approach overflow so their results are unaffected
        if (candidate_effective_balance_increment *% max_random_value >= max_effective_balance_increment *% random_value) {
            out[count] = candidate_index;
            count += 1;
        }

        // wrapping add matches the reference release-mode behavior
        i +%= 1;
    }
}

pub fn computeProposerIndex(
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    rand_byte_count: ByteCount,
    max_effective_balance: i64,
    effective_balance_increment: i64,
    rounds: u32,
) CommitteeIndicesError!u32 {
    var indices: [1]u32 = undefined;
    try getCommitteeIndices(
        seed,
        active_indices,
        effective_balance_increments,
        rand_byte_count,
        max_effective_balance,
        effective_balance_increment,
        rounds,
        &indices,
    );
    return indices[0];
}

pub fn computeProposerIndexElectra(
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    max_effective_balance_electra: i64,
    effective_balance_increment: i64,
    rounds: u32,
) CommitteeIndicesError!u32 {
    return computeProposerIndex(
        seed,
        active_indices,
        effective_balance_increments,
        .two,
        max_effective_balance_electra,
        effective_balance_increment,
        rounds,
    );
}

fn getCommitteeIndicesFromListShuffle(
    allocator: Allocator,
    io: std.Io,
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    max_effective_balance: i64,
    effective_balance_increment: i64,
    rounds: u32,
    out: []u32,
) !void {
    if (active_indices.len == 0) return error.EmptyActiveIndices;
    if (effective_balance_increment == 0) return error.InvalidEffectiveBalanceIncrement;
    if (seed.len != SEED_SIZE) return error.InvalidSeedLength;

    const shuffled_indices = try allocator.dupe(u32, active_indices);
    defer allocator.free(shuffled_indices);

    try unshuffleListParallel(u32, io, shuffled_indices, seed, @intCast(rounds));

    const max_random_value: i64 = 0xffff;
    const max_increments = @divTrunc(max_effective_balance, effective_balance_increment);

    var cached_hash_input = @as([(SEED_SIZE + 8)]u8, @splat(0));
    @memcpy(cached_hash_input[0..SEED_SIZE], seed);
    var cached_hash: [sha256.digest_length]u8 = undefined;

    var i: u32 = 0;
    var count: usize = 0;
    while (count < out.len) {
        const candidate_index = shuffled_indices[i % shuffled_indices.len];

        if (i % 16 == 0) {
            std.mem.writeInt(u32, cached_hash_input[SEED_SIZE..][0..4], i / 16, .little);
            sha256.hash(&cached_hash_input, &cached_hash);
        }
        const random_value: i64 = std.mem.readInt(u16, cached_hash[(i % 16) * 2 ..][0..2], .little);
        if (candidate_index >= effective_balance_increments.len) {
            return error.EffectiveBalanceIncrementsOutOfBounds;
        }
        const candidate_increments: i64 = effective_balance_increments[candidate_index];

        // `getCommitteeIndices` wraps on overflow here and in the counter, so this does too.
        if (candidate_increments *% max_random_value >= max_increments *% random_value) {
            out[count] = candidate_index;
            count += 1;
        }
        i +%= 1;
    }
}

/// Fills caller-owned `out`, which must not alias the inputs. An error may leave it partially written.
/// Returns `error.Canceled` if the caller is canceled while waiting on the shuffle's tasks on
/// `io`. `io` is unused when sampling falls back to one shuffled index per candidate.
pub fn computeSyncCommitteeIndicesInto(
    allocator: Allocator,
    io: std.Io,
    seed: []const u8,
    active_indices: []const u32,
    effective_balance_increments: []const u16,
    rand_byte_count: ByteCount,
    max_effective_balance: i64,
    effective_balance_increment: i64,
    rounds: u32,
    out: []u32,
) !void {
    // Preserve the per-candidate sampler's round-count behavior outside the list shuffle's range.
    if (rand_byte_count == .two and rounds > 0 and rounds <= std.math.maxInt(u8) and
        active_indices.len <= std.math.maxInt(u32))
    {
        return getCommitteeIndicesFromListShuffle(
            allocator,
            io,
            seed,
            active_indices,
            effective_balance_increments,
            max_effective_balance,
            effective_balance_increment,
            rounds,
            out,
        );
    }
    return getCommitteeIndices(
        seed,
        active_indices,
        effective_balance_increments,
        rand_byte_count,
        max_effective_balance,
        effective_balance_increment,
        rounds,
        out,
    );
}

/// Fills `out` by sampling from the pre-shuffled `indices`, weighted by
/// effective balance; one SHA-256 per 16 candidates.
fn computePtcIndicesInner(
    seed: *const [SEED_SIZE]u8,
    indices: []const u32,
    effective_balance_increments: []const u16,
    max_ebi: i64,
    out: []u32,
) !void {
    const max_random_value: i64 = 0xffff;
    const indices_len = indices.len;

    var hash_input = @as([(SEED_SIZE + 8)]u8, @splat(0));
    @memcpy(hash_input[0..SEED_SIZE], seed);

    var digest: [sha256.digest_length]u8 = undefined;
    var count: usize = 0;

    var i: usize = 0;
    // bounded by `count` so an empty `out` cannot spin; the inner break still
    // stops mid-block, which also keeps `out[count]` in range
    outer: while (count < out.len) : (i += 16) {
        // one SHA-256 per 16 candidates; encode block index in bytes 32..40
        std.mem.writeInt(u64, hash_input[SEED_SIZE..][0..8], i / 16, .little);
        sha256.hash(&hash_input, &digest);

        // consume all 16 u16 random values from this hash block
        for (0..16) |j| {
            const candidate_index = indices[(i + j) % indices_len];
            const random_value: i64 = std.mem.readInt(u16, digest[j * 2 ..][0..2], .little);
            if (candidate_index >= effective_balance_increments.len) {
                // the reference panics on the out-of-bounds read
                return error.EffectiveBalanceIncrementsOutOfBounds;
            }
            const ebi: i64 = effective_balance_increments[candidate_index];
            // accept if ebi / max_ebi >= random_value / max_random_value;
            // wrapping multiplies mirror the reference release-mode behavior
            if (ebi *% max_random_value >= max_ebi *% random_value) {
                out[count] = candidate_index;
                count += 1;
                if (count == out.len) {
                    break :outer;
                }
            }
        }
    }
}

/// Samples one slot's payload timeliness committee into `out`, whose length is
/// the committee size. Caller owns `out`.
pub fn computePtcIndicesInto(
    seed: []const u8,
    indices: []const u32,
    effective_balance_increments: []const u16,
    max_effective_balance_electra: i64,
    effective_balance_increment: i64,
    out: []u32,
) !void {
    // The reference panics on a non-32-byte seed and on `% 0`, and divides by
    // zero on a zero increment; return errors instead. An empty `out` is a
    // no-op, where the reference would loop forever.
    if (seed.len != SEED_SIZE) {
        return error.InvalidSeedLength;
    }
    if (indices.len == 0) {
        return error.EmptyActiveIndices;
    }
    if (effective_balance_increment == 0) {
        return error.InvalidEffectiveBalanceIncrement;
    }
    if (out.len == 0) {
        return;
    }

    const max_ebi = @divTrunc(max_effective_balance_electra, effective_balance_increment);
    try computePtcIndicesInner(seed[0..SEED_SIZE], indices, effective_balance_increments, max_ebi, out);
}

/// Samples every slot's payload timeliness committee for an epoch into `out`,
/// which must hold `slots_per_epoch * ptc_size` entries, slot-major.
/// `slot_offsets` (length `slots_per_epoch + 1`) marks each slot's window into
/// the flat `shuffling`; per-slot seed is
/// `sha256(epoch_seed ++ u64le(start_slot + slot))`. Caller owns `out`.
pub fn computePtcIndicesForEpochInto(
    epoch_seed: []const u8,
    start_slot: u32,
    slots_per_epoch: u32,
    shuffling: []const u32,
    slot_offsets: []const u32,
    effective_balance_increments: []const u16,
    ptc_size: u32,
    max_effective_balance_electra: i64,
    effective_balance_increment: i64,
    out: []u32,
) !void {
    // graceful errors where the reference panics (see computePtcIndicesInto)
    if (epoch_seed.len != SEED_SIZE) {
        return error.InvalidSeedLength;
    }
    if (effective_balance_increment == 0) {
        return error.InvalidEffectiveBalanceIncrement;
    }
    const slots: usize = slots_per_epoch;
    if (slot_offsets.len < slots + 1) {
        return error.InvalidSlotOffsets;
    }
    if (out.len != slots * ptc_size) {
        return error.InvalidOutputLength;
    }

    const max_ebi = @divTrunc(max_effective_balance_electra, effective_balance_increment);

    var slot_seed_input = @as([(SEED_SIZE + 8)]u8, @splat(0));
    @memcpy(slot_seed_input[0..SEED_SIZE], epoch_seed);

    for (0..slots) |i| {
        // per-slot seed: sha256(epoch_seed ++ u64le(start_slot + i))
        std.mem.writeInt(u64, slot_seed_input[SEED_SIZE..][0..8], @as(u64, start_slot) + i, .little);
        var slot_seed: [SEED_SIZE]u8 = undefined;
        sha256.hash(&slot_seed_input, &slot_seed);

        const start = slot_offsets[i];
        const end = slot_offsets[i + 1];
        if (start > end or end > shuffling.len) {
            return error.InvalidSlotOffsets;
        }
        const slot_indices = shuffling[start..end];
        if (slot_indices.len == 0) {
            return error.EmptyActiveIndices;
        }

        if (ptc_size != 0) {
            try computePtcIndicesInner(
                &slot_seed,
                slot_indices,
                effective_balance_increments,
                max_ebi,
                out[i * ptc_size ..][0..ptc_size],
            );
        }
    }
}

test {
    _ = @import("committee_indices_test.zig");
}
