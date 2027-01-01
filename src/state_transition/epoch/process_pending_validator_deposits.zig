const std = @import("std");
const Allocator = std.mem.Allocator;
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const c = @import("constants");
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const addPqValidatorToRegistry = @import("../block/process_deposit.zig").addPqValidatorToRegistry;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const findXmssValidatorIndex = @import("../utils/izar.zig").findXmssValidatorIndex;
const getActivationBalanceChurnLimit = @import("../utils/validator.zig").getActivationBalanceChurnLimit;
const increaseBalance = @import("../utils/balance.zig").increaseBalance;

const PendingValidatorDeposit = ct.izar.PendingValidatorDeposit.Type;

/// `process_pending_deposits` from Izar. The deposits have no signature to verify.
/// Records effective balance limits for validators added during this flow.
pub fn processPendingValidatorDeposits(
    allocator: Allocator,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    cache: *EpochTransitionCache,
) !void {
    const next_epoch = epoch_cache.epoch + 1;
    const available_for_processing = try state.depositBalanceToConsume() + getActivationBalanceChurnLimit(.izar, epoch_cache);
    const finalized_slot = computeStartSlotAtEpoch(try state.finalizedEpoch());

    var pending_deposits = try state.pendingValidatorDeposits();
    try pending_deposits.commit();
    const deposit_count = @min(try pending_deposits.length(), preset.MAX_PENDING_DEPOSITS_PER_EPOCH_IZAR);
    var pending_deposits_it = pending_deposits.iteratorReadonly(0);

    var processed_amount: u64 = 0;
    var next_deposit_index: usize = 0;
    var is_churn_limit_reached = false;
    var deposits_to_postpone: std.ArrayList(PendingValidatorDeposit) = .empty;
    defer deposits_to_postpone.deinit(allocator);

    while (next_deposit_index < deposit_count) : (next_deposit_index += 1) {
        const deposit = (try pending_deposits_it.nextValue()).?;
        // Check if deposit has been finalized, otherwise, stop processing.
        if (deposit.slot > finalized_slot) break;

        const validator_index = try findXmssValidatorIndex(io, epoch_cache, state, &deposit.pubkey);
        var is_validator_exited = false;
        var is_validator_withdrawn = false;
        if (validator_index) |index| {
            var validators = try state.validators();
            var validator: ct.izar.Validator.Type = undefined;
            try validators.getValue(@intCast(index), &validator);
            is_validator_exited = validator.exit_epoch < c.FAR_FUTURE_EPOCH;
            is_validator_withdrawn = validator.withdrawable_epoch < next_epoch;
        }

        if (!is_validator_withdrawn) {
            if (is_validator_exited) {
                // Validator is exiting, postpone the deposit until after withdrawable epoch
                try deposits_to_postpone.append(allocator, deposit);
                continue;
            }
            // Check if deposit fits in the churn, otherwise, do no more deposit processing in this epoch.
            is_churn_limit_reached = processed_amount + deposit.amount > available_for_processing;
            if (is_churn_limit_reached) break;
            processed_amount += deposit.amount;
        }
        // The balance of a withdrawn validator will never become active, it is increased without consuming churn
        try applyDeposit(io, epoch_cache, state, &deposit, validator_index, cache);
    }

    if (next_deposit_index > 0) {
        const remaining = try pending_deposits.sliceFrom(next_deposit_index);
        try state.setPendingValidatorDeposits(remaining);
        pending_deposits = remaining;
    }
    for (deposits_to_postpone.items) |*deposit| try pending_deposits.pushValue(deposit);

    // Accumulate churn only if the churn limit has been hit.
    try state.setDepositBalanceToConsume(if (is_churn_limit_reached) available_for_processing - processed_amount else 0);
}

fn applyDeposit(
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    deposit: *const PendingValidatorDeposit,
    validator_index: ?u64,
    cache: *EpochTransitionCache,
) !void {
    if (validator_index) |index| {
        try increaseBalance(.izar, state, index, deposit.amount);
        if (cache.balances) |*balances| balances.items[@intCast(index)] += deposit.amount;
        return;
    }
    const max_effective_balance = try addPqValidatorToRegistry(io, epoch_cache, state, deposit);
    cache.appendEffectiveBalanceLimit(max_effective_balance);
    if (cache.balances) |*balances| balances.appendAssumeCapacity(deposit.amount);
}
