const std = @import("std");
const types = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const Validator = types.phase0.Validator;

const Epoch = types.primitive.Epoch.Type;
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const BeaconState = @import("fork_types").BeaconState;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const WithdrawalCredentials = types.primitive.Root.Type;
const hasCompoundingWithdrawalCredential = @import("./electra.zig").hasCompoundingWithdrawalCredential;

pub fn isActiveValidator(validator: *const Validator.Type, epoch: Epoch) bool {
    return validator.activation_epoch <= epoch and epoch < validator.exit_epoch;
}

pub fn isActiveValidatorView(validator: *Validator.TreeView, epoch: Epoch) !bool {
    const activation_epoch: Epoch = @intCast(try validator.get("activation_epoch"));
    const exit_epoch: Epoch = @intCast(try validator.get("exit_epoch"));
    return activation_epoch <= epoch and epoch < exit_epoch;
}

pub fn isSlashableValidator(validator: *const Validator.Type, epoch: Epoch) bool {
    return !validator.slashed and validator.activation_epoch <= epoch and epoch < validator.withdrawable_epoch;
}

pub fn getActivationChurnLimit(config: *const BeaconConfig, fork: ForkSeq, active_validator_count: usize) usize {
    if (fork.gte(.deneb)) {
        return @min(config.chain.MAX_PER_EPOCH_ACTIVATION_CHURN_LIMIT, getChurnLimit(config, active_validator_count));
    }

    return getChurnLimit(config, active_validator_count);
}

pub fn getChurnLimit(config: *const BeaconConfig, active_validator_count: usize) usize {
    return @max(config.chain.MIN_PER_EPOCH_CHURN_LIMIT, @divFloor(active_validator_count, config.chain.CHURN_LIMIT_QUOTIENT));
}

pub fn getBalanceChurnLimit(total_active_balance_increments: u64, churn_limit_quotient: u64, min_per_epoch_churn_limit: u64) u64 {
    const churn_limit_by_total_active_balance = (total_active_balance_increments / churn_limit_quotient) * preset.EFFECTIVE_BALANCE_INCREMENT;

    const churn = @max(churn_limit_by_total_active_balance, min_per_epoch_churn_limit);

    return churn - (churn % preset.EFFECTIVE_BALANCE_INCREMENT);
}

pub fn getBalanceChurnLimitFromCache(epoch_cache: *const EpochCache) u64 {
    return getBalanceChurnLimit(epoch_cache.total_active_balance_increments, epoch_cache.config.chain.CHURN_LIMIT_QUOTIENT, epoch_cache.config.chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
}

pub fn getActivationExitChurnLimit(epoch_cache: *const EpochCache) u64 {
    return @min(epoch_cache.config.chain.MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT, getBalanceChurnLimitFromCache(epoch_cache));
}

pub fn getActivationBalanceChurnLimit(epoch_cache: *const EpochCache) u64 {
    return @min(epoch_cache.config.chain.MAX_PER_EPOCH_ACTIVATION_CHURN_LIMIT_GLOAS, getExitChurnLimit(epoch_cache));
}

pub fn getExitChurnLimit(epoch_cache: *const EpochCache) u64 {
    return getBalanceChurnLimit(epoch_cache.total_active_balance_increments, epoch_cache.config.chain.CHURN_LIMIT_QUOTIENT_GLOAS, epoch_cache.config.chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
}

pub fn getConsolidationChurnLimitForFork(comptime fork: ForkSeq, epoch_cache: *const EpochCache) u64 {
    if (fork.gte(.gloas)) return getBalanceChurnLimit(epoch_cache.total_active_balance_increments, epoch_cache.config.chain.CONSOLIDATION_CHURN_LIMIT_QUOTIENT, 0);
    return getConsolidationChurnLimit(epoch_cache);
}

pub fn getConsolidationChurnLimit(epoch_cache: *const EpochCache) u64 {
    return getBalanceChurnLimitFromCache(epoch_cache) - getActivationExitChurnLimit(epoch_cache);
}

pub fn getMaxEffectiveBalance(withdrawal_credentials: *const WithdrawalCredentials) u64 {
    // Compounding withdrawal credential only available since Electra
    if (hasCompoundingWithdrawalCredential(withdrawal_credentials)) {
        return preset.MAX_EFFECTIVE_BALANCE_ELECTRA;
    }
    return preset.MIN_ACTIVATION_BALANCE;
}

/// Highest effective balance a validator can reach at `fork`.
pub fn maxEffectiveBalanceAtFork(fork: ForkSeq) u64 {
    if (fork.gte(.heze)) return preset.MAX_EFFECTIVE_BALANCE_HEZE;
    if (fork.gte(.electra)) return preset.MAX_EFFECTIVE_BALANCE_ELECTRA;
    return preset.MAX_EFFECTIVE_BALANCE;
}

const sweep_threshold_start = c.SWEEP_THRESHOLD_CREDENTIAL_OFFSET;
const sweep_threshold_end = sweep_threshold_start + c.SWEEP_THRESHOLD_CREDENTIAL_LENGTH;

/// Sweep threshold stored in bytes 1..2 of compounding credentials, in EFFECTIVE_BALANCE_INCREMENT
/// units; a value outside [MIN_ACTIVATION_BALANCE, MAX_EFFECTIVE_BALANCE_HEZE] reads as the default,
/// MAX_EFFECTIVE_BALANCE_ELECTRA.
pub fn getSweepThreshold(withdrawal_credentials: *const WithdrawalCredentials) u64 {
    if (!hasCompoundingWithdrawalCredential(withdrawal_credentials)) {
        return getMaxEffectiveBalance(withdrawal_credentials);
    }
    const increments = std.mem.readInt(u16, withdrawal_credentials[sweep_threshold_start..sweep_threshold_end], .little);
    const threshold = @as(u64, increments) * preset.EFFECTIVE_BALANCE_INCREMENT;
    if (threshold < preset.MIN_ACTIVATION_BALANCE or threshold > preset.MAX_EFFECTIVE_BALANCE_HEZE) {
        return preset.MAX_EFFECTIVE_BALANCE_ELECTRA;
    }
    return threshold;
}

/// Asserts that `threshold` fits the 2-byte field.
pub fn setSweepThreshold(withdrawal_credentials: *WithdrawalCredentials, threshold: u64) void {
    const increments = threshold / preset.EFFECTIVE_BALANCE_INCREMENT;
    std.debug.assert(increments <= std.math.maxInt(u16));
    std.mem.writeInt(u16, withdrawal_credentials[sweep_threshold_start..sweep_threshold_end], @intCast(increments), .little);
}

/// Per-validator effective balance ceiling: the sweep threshold from Heze, the max effective balance before.
pub fn getEffectiveBalanceLimit(comptime fork: ForkSeq, withdrawal_credentials: *const WithdrawalCredentials) u64 {
    if (comptime fork.lt(.electra)) return preset.MAX_EFFECTIVE_BALANCE;
    if (comptime fork.gte(.heze)) return getSweepThreshold(withdrawal_credentials);
    return getMaxEffectiveBalance(withdrawal_credentials);
}

pub fn getPendingBalanceToWithdraw(comptime fork: ForkSeq, state: *BeaconState(fork), validator_index: ValidatorIndex) !u64 {
    var total: u64 = 0;

    var pending_partial_withdrawals = try state.pendingPartialWithdrawals();
    try pending_partial_withdrawals.commit();
    const len = try pending_partial_withdrawals.length();
    var it = pending_partial_withdrawals.iteratorReadonly(0);
    for (0..len) |_| {
        const pending_partial_withdrawal = try it.nextValue();
        if (pending_partial_withdrawal.validator_index == validator_index) {
            total += pending_partial_withdrawal.amount;
        }
    }
    return total;
}

test {
    _ = @import("validator_test.zig");
}
