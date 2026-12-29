const std = @import("std");
const types = @import("consensus_types");
const Epoch = types.primitive.Epoch.Type;
const ForkSeq = @import("config").ForkSeq;
const preset = @import("preset").preset;
const c = @import("constants");
const isActiveValidator = @import("./validator.zig").isActiveValidator;

const TIMELY_TARGET = 1 << c.TIMELY_TARGET_FLAG_INDEX;

/// Whether the epoch cache keeps running sums of the unslashed target votes. From Izar only the votes of the core
/// justify, and they are summed from the state, so the running sums have no reader and stay at zero.
pub fn hasTargetUnslashedBalances(fork: ForkSeq) bool {
    return fork.gte(.altair) and fork.lt(.izar);
}

pub fn sumTargetUnslashedBalanceIncrements(participations: []const u8, epoch: Epoch, validators: anytype) u64 {
    std.debug.assert(participations.len == validators.len);
    var total: u64 = 0;
    for (participations, 0..) |participation, i| {
        if ((participation & TIMELY_TARGET) == TIMELY_TARGET) {
            const validator = validators[i];
            if (isActiveValidator(validator, epoch) and !validator.slashed) {
                total += @divFloor(validator.effective_balance, preset.EFFECTIVE_BALANCE_INCREMENT);
            }
        }
    }

    return total;
}
