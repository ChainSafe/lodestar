const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const BeaconState = @import("fork_types").BeaconState;
const ValidatorIndex = @import("consensus_types").primitive.ValidatorIndex.Type;

/// Increase the balance for a validator with the given ``index`` by ``delta``.
pub fn increaseBalance(comptime fork: ForkSeq, state: *BeaconState(fork), index: ValidatorIndex, delta: u64) !void {
    var balances = try state.balances();
    const current = try balances.get(index);
    const next = try std.math.add(u64, current, delta);
    try balances.set(index, next);
}

/// Decrease the balance for a validator with the given ``index`` by ``delta``.
/// Set to 0 when underflow.
pub fn decreaseBalance(comptime fork: ForkSeq, state: *BeaconState(fork), index: ValidatorIndex, delta: u64) !void {
    var balances = try state.balances();
    const current = try balances.get(index);
    const next = if (current > delta) current - delta else 0;
    try balances.set(index, next);
}

/// Returns `error.InvalidOutputLength` if `out.len` is not the validator count.
/// `out` must not overlap the epoch cache's effective balance increments.
pub fn getEffectiveBalanceIncrementsZeroInactiveInto(cached_state: *CachedBeaconState, out: []u16) !void {
    const active_indices = cached_state.epoch_cache.getCurrentShuffling().active_indices;

    const validator_count = try cached_state.state.validatorsCount();
    if (out.len != validator_count) return error.InvalidOutputLength;

    const effective_balance_increments = cached_state.epoch_cache.getEffectiveBalanceIncrements();
    @memcpy(out, effective_balance_increments.items[0..validator_count]);

    switch ((try cached_state.state.validators()).inner) {
        inline else => |validators_view| {
            try validators_view.commit();
            var validators_it = validators_view.iteratorReadonly(0);
            var j: usize = 0;
            for (0..validator_count) |i| {
                const validator = (try validators_it.nextValuePtr()).?;
                const slashed = validator.slashed;
                if (j < active_indices.len and i == active_indices[j]) {
                    j += 1;
                    if (slashed) {
                        out[i] = 0;
                    }
                } else {
                    out[i] = 0;
                }
            }
        },
    }
}

test {
    _ = @import("balance_test.zig");
}
