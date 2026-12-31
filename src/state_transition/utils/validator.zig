const std = @import("std");
const types = @import("consensus_types");
const preset = @import("preset").preset;

const Epoch = types.primitive.Epoch.Type;
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const BeaconState = @import("fork_types").BeaconState;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const WithdrawalCredentials = types.primitive.Root.Type;
const hasCompoundingWithdrawalCredential = @import("./electra.zig").hasCompoundingWithdrawalCredential;
const hasExecutionWithdrawalCredential = @import("./electra.zig").hasExecutionWithdrawalCredential;

pub fn isActiveValidator(validator: anytype, epoch: Epoch) bool {
    return validator.activation_epoch <= epoch and epoch < validator.exit_epoch;
}

pub fn isActiveValidatorView(validator: anytype, epoch: Epoch) !bool {
    const activation_epoch: Epoch = @intCast(try validator.get("activation_epoch"));
    const exit_epoch: Epoch = @intCast(try validator.get("exit_epoch"));
    return activation_epoch <= epoch and epoch < exit_epoch;
}

pub fn isSlashableValidator(validator: anytype, epoch: Epoch) bool {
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

/// The balance that the churn limits are a share of, in increments: the stake of the core from Izar
fn getChurnBalanceIncrements(comptime fork: ForkSeq, epoch_cache: *const EpochCache) u64 {
    return if (comptime fork.gte(.izar)) epoch_cache.total_core_balance_increments else epoch_cache.total_active_balance_increments;
}

pub fn getActivationBalanceChurnLimit(comptime fork: ForkSeq, epoch_cache: *const EpochCache) u64 {
    const chain = &epoch_cache.config.chain;
    if (comptime fork.gte(.izar)) {
        return getBalanceChurnLimit(getChurnBalanceIncrements(fork, epoch_cache), chain.ACTIVATION_CHURN_LIMIT_QUOTIENT_IZAR, chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
    }
    return @min(chain.MAX_PER_EPOCH_ACTIVATION_CHURN_LIMIT_GLOAS, getExitChurnLimit(fork, epoch_cache));
}

pub fn getExitChurnLimit(comptime fork: ForkSeq, epoch_cache: *const EpochCache) u64 {
    return getBalanceChurnLimit(getChurnBalanceIncrements(fork, epoch_cache), epoch_cache.config.chain.CHURN_LIMIT_QUOTIENT_GLOAS, epoch_cache.config.chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
}

pub fn getConsolidationChurnLimitForFork(comptime fork: ForkSeq, epoch_cache: *const EpochCache) u64 {
    if (fork.gte(.gloas)) return getBalanceChurnLimit(getChurnBalanceIncrements(fork, epoch_cache), epoch_cache.config.chain.CONSOLIDATION_CHURN_LIMIT_QUOTIENT, 0);
    return getConsolidationChurnLimit(epoch_cache);
}

pub fn getCoreEntryChurnLimit(config: *const BeaconConfig, total_core_balance_increments: u64) u64 {
    return getBalanceChurnLimit(total_core_balance_increments, config.chain.CORE_ENTRY_CHURN_LIMIT_QUOTIENT, config.chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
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
    if (fork.gte(.izar)) return preset.MAX_EFFECTIVE_BALANCE_IZAR;
    if (fork.gte(.electra)) return preset.MAX_EFFECTIVE_BALANCE_ELECTRA;
    return preset.MAX_EFFECTIVE_BALANCE;
}

pub fn isSweepThresholdInRange(threshold: u64) bool {
    return threshold >= preset.MIN_ACTIVATION_BALANCE and threshold <= preset.MAX_EFFECTIVE_BALANCE_IZAR;
}

/// Effective balance limit of a validator record of `fork`: its sweep threshold from Izar, the max effective balance
/// before
pub fn getEffectiveBalanceLimit(comptime fork: ForkSeq, validator: anytype) u64 {
    if (comptime fork.lt(.electra)) return preset.MAX_EFFECTIVE_BALANCE;
    if (comptime fork.gte(.izar)) return validator.max_effective_balance;
    return getMaxEffectiveBalance(&validator.withdrawal_credentials);
}

/// Izar validators have an execution address and a sweep threshold in place of withdrawal credentials
fn hasWithdrawalCredentials(comptime Record: type) bool {
    return @hasField(Record, "withdrawal_credentials");
}

/// Address that the balance of a validator is withdrawn to. Only meaningful if `hasWithdrawalAddress`
pub fn getWithdrawalAddress(validator: anytype) [20]u8 {
    if (comptime !hasWithdrawalCredentials(@TypeOf(validator.*))) return validator.execution_address;
    return validator.withdrawal_credentials[12..32].*;
}

pub fn hasWithdrawalAddress(validator: anytype) bool {
    if (comptime !hasWithdrawalCredentials(@TypeOf(validator.*))) return true;
    return hasExecutionWithdrawalCredential(&validator.withdrawal_credentials);
}

/// Whether the sweep can withdraw from `validator`. An Izar validator that had BLS withdrawal credentials at the
/// upgrade has no address, its balance stays in the state
pub fn hasSweepAddress(validator: anytype) bool {
    if (comptime hasWithdrawalCredentials(@TypeOf(validator.*))) return hasWithdrawalAddress(validator);
    return !std.mem.allEqual(u8, &validator.execution_address, 0);
}

pub fn isCompoundingValidator(validator: anytype) bool {
    if (comptime !hasWithdrawalCredentials(@TypeOf(validator.*))) return true;
    return hasCompoundingWithdrawalCredential(&validator.withdrawal_credentials);
}

pub fn getPendingBalanceToWithdraw(comptime fork: ForkSeq, state: *BeaconState(fork), validator_index: ValidatorIndex) !u64 {
    var total: u64 = 0;

    var pending_partial_withdrawals = try state.pendingPartialWithdrawals();
    try pending_partial_withdrawals.commit();
    var it = pending_partial_withdrawals.iteratorReadonly(0);
    while (try it.nextValue()) |pending_partial_withdrawal| {
        if (pending_partial_withdrawal.validator_index == validator_index) {
            total += pending_partial_withdrawal.amount;
        }
    }
    return total;
}

test {
    _ = @import("validator_test.zig");
}
