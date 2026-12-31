const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const ForkSeq = @import("config").ForkSeq;
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const c = @import("constants");
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const WithdrawalsResult = @import("process_withdrawals.zig").WithdrawalsResult;
const withdrawnSoFar = @import("process_withdrawals.zig").withdrawnSoFar;
const gloas = @import("../utils/gloas.zig");
const decreaseBalance = @import("../utils/balance.zig").decreaseBalance;
const getEffectiveBalanceLimit = @import("../utils/validator.zig").getEffectiveBalanceLimit;
const getWithdrawalAddress = @import("../utils/validator.zig").getWithdrawalAddress;
const hasSweepAddress = @import("../utils/validator.zig").hasSweepAddress;

pub fn getExpectedWithdrawals(comptime fork: ForkSeq, epoch_cache: *const EpochCache, state: *BeaconState(fork), out: *WithdrawalsResult, diag: ?*Diagnostics) !void {
    std.debug.assert(out.withdrawals.capacity == preset.MAX_WITHDRAWALS_PER_PAYLOAD);
    std.debug.assert(out.withdrawals.items.len == 0);
    const epoch = epoch_cache.epoch;
    var next_index = try state.nextWithdrawalIndex();
    var builders = try state.inner.getReadonly("builders");
    var pending_builders = try state.inner.getReadonly("builder_pending_withdrawals");
    try pending_builders.commit();
    const pending_builders_len = try pending_builders.length();
    var pending_builder_it = pending_builders.iteratorReadonly(0);
    // From Izar the limit leaves room for other withdrawals, refunds of legacy deposits could otherwise take nearly
    // all of a payload
    const builder_withdrawals_limit = if (comptime fork.gte(.izar)) preset.MAX_WITHDRAWALS_PER_PAYLOAD / 2 else preset.MAX_WITHDRAWALS_PER_PAYLOAD - 1;
    for (0..@min(pending_builders_len, builder_withdrawals_limit)) |_| {
        const withdrawal = (try pending_builder_it.nextValue()).?;
        out.withdrawals.appendAssumeCapacity(.{
            .index = next_index,
            .validator_index = gloas.convertBuilderIndexToValidatorIndex(withdrawal.builder_index),
            .address = withdrawal.fee_recipient,
            .amount = withdrawal.amount,
        });
        next_index += 1;
        out.processed_builder_withdrawals_count += 1;
    }

    var validators = try state.validators();
    var balances = try state.balances();
    var partials = try state.pendingPartialWithdrawals();
    try partials.commit();
    const partials_len = try partials.length();
    var partial_it = partials.iteratorReadonly(0);
    const partial_bound = @min(out.withdrawals.items.len + preset.MAX_PENDING_PARTIALS_PER_WITHDRAWALS_SWEEP, preset.MAX_WITHDRAWALS_PER_PAYLOAD - 1);
    for (0..partials_len) |i| {
        if (out.withdrawals.items.len >= partial_bound) break;
        const partial = (try partial_it.nextValue()).?;
        if (partial.withdrawable_epoch > epoch) break;
        errdefer Diagnostics.fallback(
            diag,
            "operation=pending_partial_withdrawal position={d} validator_index={d}",
            .{ i, partial.validator_index },
        );
        var validator: ForkTypes(fork).Validator.Type = undefined;
        try validators.getValue(partial.validator_index, &validator);
        const balance = (try balances.get(partial.validator_index)) -| try withdrawnSoFar(out.withdrawals.items, partial.validator_index);
        if (validator.exit_epoch == c.FAR_FUTURE_EPOCH and validator.effective_balance >= preset.MIN_ACTIVATION_BALANCE and balance > preset.MIN_ACTIVATION_BALANCE) {
            const amount = @min(balance - preset.MIN_ACTIVATION_BALANCE, partial.amount);
            out.withdrawals.appendAssumeCapacity(.{
                .index = next_index,
                .validator_index = partial.validator_index,
                .address = getWithdrawalAddress(&validator),
                .amount = amount,
            });
            next_index += 1;
        }
        out.processed_partial_withdrawals_count += 1;
    }

    const builder_count = try builders.length();
    const next_builder = try state.inner.get("next_withdrawal_builder_index");
    for (0..@min(builder_count, preset.MAX_BUILDERS_PER_WITHDRAWALS_SWEEP)) |n| {
        if (out.withdrawals.items.len >= preset.MAX_WITHDRAWALS_PER_PAYLOAD - 1) break;
        if (next_builder >= builder_count) {
            try Diagnostics.fail(
                diag,
                error.InvalidNextWithdrawalBuilderIndex,
                "next_builder_index={d} builder_count={d}",
                .{ next_builder, builder_count },
            );
        }
        const index = (next_builder + n) % builder_count;
        errdefer Diagnostics.fallback(diag, "operation=builder_withdrawal_sweep builder_index={d} builder_count={d}", .{ index, builder_count });
        var builder: ForkTypes(fork).Builder.Type = undefined;
        try builders.getValue(index, &builder);
        // From Izar the sweep leaves the balance of the builder's pending payments, which the upgrade can exit a
        // builder with and which do not always fit in one payload
        const balance = if (comptime fork.lt(.izar))
            builder.balance -| try withdrawnSoFar(out.withdrawals.items, gloas.convertBuilderIndexToValidatorIndex(index))
        else if (builder.withdrawable_epoch <= epoch and builder.balance > 0)
            builder.balance -| try gloas.getPendingBalanceToWithdrawForBuilder(fork, state, index)
        else
            0;
        if (builder.withdrawable_epoch <= epoch and balance > 0) {
            out.withdrawals.appendAssumeCapacity(.{
                .index = next_index,
                .validator_index = gloas.convertBuilderIndexToValidatorIndex(index),
                .address = builder.execution_address,
                .amount = balance,
            });
            next_index += 1;
        }
        out.processed_builders_sweep_count += 1;
    }

    const validator_count = try validators.length();
    const next_validator = try state.nextWithdrawalValidatorIndex();
    if (next_validator >= validator_count) {
        try Diagnostics.fail(
            diag,
            error.InvalidNextWithdrawalValidatorIndex,
            "next_validator_index={d} validator_count={d}",
            .{ next_validator, validator_count },
        );
    }
    try validators.commit();
    try balances.commit();
    var validator_it = validators.iteratorReadonly(next_validator);
    var balance_it = balances.iteratorReadonly(next_validator);
    for (0..@min(validator_count, preset.MAX_VALIDATORS_PER_WITHDRAWALS_SWEEP)) |n| {
        if (out.withdrawals.items.len == preset.MAX_WITHDRAWALS_PER_PAYLOAD) break;
        const index = (next_validator + n) % validator_count;
        if (index == 0 and n > 0) {
            validator_it = validators.iteratorReadonly(0);
            balance_it = balances.iteratorReadonly(0);
        }
        errdefer Diagnostics.fallback(
            diag,
            "operation=validator_withdrawal_sweep validator_index={d} validator_count={d}",
            .{ index, validator_count },
        );
        const validator = (try validator_it.nextValuePtr()).?;
        const balance = (try balance_it.next()).? -| try withdrawnSoFar(out.withdrawals.items, index);
        out.sampled_validators += 1;
        if (balance == 0 or !hasSweepAddress(validator)) continue;
        const max_balance = getEffectiveBalanceLimit(fork, validator);
        const amount = if (validator.withdrawable_epoch <= epoch)
            balance
        else if (validator.effective_balance == max_balance and balance > max_balance)
            balance - max_balance
        else
            continue;
        out.withdrawals.appendAssumeCapacity(.{
            .index = next_index,
            .validator_index = index,
            .address = getWithdrawalAddress(validator),
            .amount = amount,
        });
        next_index += 1;
    }
}

pub fn processWithdrawals(comptime fork: ForkSeq, state: *BeaconState(fork), result: *const WithdrawalsResult, diag: ?*Diagnostics) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=process_withdrawals fork={s} withdrawals={d}",
        .{ @tagName(fork), result.withdrawals.items.len },
    );
    if (!try gloas.isParentBlockFull(fork, state)) return;
    for (result.withdrawals.items) |withdrawal| {
        if (gloas.isBuilderIndex(withdrawal.validator_index)) {
            var builders = try state.inner.get("builders");
            const index = gloas.convertValidatorIndexToBuilderIndex(withdrawal.validator_index);
            // The refund of a legacy deposit, which no builder funds
            if (comptime fork.gte(.izar)) {
                if (index == c.BUILDER_INDEX_DEPOSIT_REFUND) continue;
            }
            errdefer if (diag) |d| {
                const count: ?usize = builders.length() catch null;
                Diagnostics.fallback(
                    d,
                    "withdrawal_index={d} builder_index={d} builder_count={?d} amount={d}",
                    .{ withdrawal.index, index, count, withdrawal.amount },
                );
            };
            var builder: ForkTypes(fork).Builder.Type = undefined;
            try builders.getValue(index, &builder);
            builder.balance -|= withdrawal.amount;
            try builders.setValue(index, &builder);
        } else {
            errdefer Diagnostics.fallback(
                diag,
                "withdrawal_index={d} validator_index={d} amount={d}",
                .{ withdrawal.index, withdrawal.validator_index, withdrawal.amount },
            );
            try decreaseBalance(fork, state, withdrawal.validator_index, withdrawal.amount);
        }
    }
    if (result.processed_partial_withdrawals_count > 0) {
        var partials = try state.pendingPartialWithdrawals();
        const remaining = try partials.sliceFrom(result.processed_partial_withdrawals_count);
        errdefer remaining.deinit();
        try state.setPendingPartialWithdrawals(remaining);
    }
    try state.inner.setValue("payload_expected_withdrawals", &result.withdrawals);
    if (result.processed_builder_withdrawals_count > 0) {
        var pending = try state.inner.get("builder_pending_withdrawals");
        const remaining = try pending.sliceFrom(result.processed_builder_withdrawals_count);
        errdefer remaining.deinit();
        try state.inner.set("builder_pending_withdrawals", remaining);
    }
    var builders = try state.inner.getReadonly("builders");
    const builder_count = try builders.length();
    if (builder_count > 0) {
        const next = try state.inner.get("next_withdrawal_builder_index");
        try state.inner.set("next_withdrawal_builder_index", (next + result.processed_builders_sweep_count) % builder_count);
    }
    const items = result.withdrawals.items;
    if (items.len > 0) try state.setNextWithdrawalIndex(items[items.len - 1].index + 1);
    const validator_count = try state.validatorsCount();
    if (validator_count == 0) {
        try Diagnostics.fail(
            diag,
            error.InvalidNextWithdrawalValidatorIndex,
            "validator_count={d} cannot advance withdrawal sweep",
            .{validator_count},
        );
    }
    const next_validator = if (items.len == preset.MAX_WITHDRAWALS_PER_PAYLOAD)
        items[items.len - 1].validator_index + 1
    else
        (try state.nextWithdrawalValidatorIndex()) + preset.MAX_VALIDATORS_PER_WITHDRAWALS_SWEEP;
    try state.setNextWithdrawalValidatorIndex(next_validator % validator_count);
}

test {
    _ = @import("process_withdrawals_gloas_test.zig");
}
