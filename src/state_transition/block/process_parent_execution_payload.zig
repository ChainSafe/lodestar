const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const Allocator = std.mem.Allocator;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconBlock = @import("fork_types").BeaconBlock;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const preset = @import("preset").preset;
const processDepositRequest = @import("./process_deposit_request.zig").processDepositRequest;
const processDepositRequestIzar = @import("./process_deposit_request.zig").processDepositRequestIzar;
const processValidatorPreregistrationRequest = @import("./process_preregistration_request.zig").processValidatorPreregistrationRequest;
const processBuilderPreregistrationRequest = @import("./process_preregistration_request.zig").processBuilderPreregistrationRequest;
const processVoluntaryExitRequest = @import("./process_voluntary_exit_request.zig").processVoluntaryExitRequest;
const processSetSweepThresholdRequest = @import("./process_set_sweep_threshold_request.zig").processSetSweepThresholdRequest;
const processWithdrawalRequest = @import("./process_withdrawal_request.zig").processWithdrawalRequest;
const processConsolidationRequest = @import("./process_consolidation_request.zig").processConsolidationRequest;
const processBuilderDepositRequest = @import("./process_builder_deposit_request.zig").processBuilderDepositRequestWithIndex;
const processBuilderExitRequest = @import("./process_builder_exit_request.zig").processBuilderExitRequestWithIndex;
const validator_pq = @import("./process_validator_pq_registration_request.zig");
const processValidatorPqRegistrationRequest = validator_pq.processValidatorPqRegistrationRequest;
const processBuilderPqRegistrationRequest = @import("./process_builder_pq_registration_request.zig").processBuilderPqRegistrationRequest;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const IndexedBuilderState = @import("indexed_builder_state.zig").IndexedBuilderState;

pub fn processParentExecutionPayload(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    block: *const BeaconBlock(.full, fork),
    diag: ?*Diagnostics,
) !void {
    const bid = &block.body().inner.signed_execution_payload_bid.message;
    errdefer Diagnostics.fallback(
        diag,
        "operation=process_parent_execution_payload block_slot={d} parent_hash=0x{x}",
        .{ block.slot(), &bid.parent_block_hash },
    );
    const parent_bid = try state.inner.getReadonly("latest_execution_payload_bid");

    const requests = &block.body().inner.parent_execution_requests;
    const is_parent_block_full = std.mem.eql(u8, &bid.parent_block_hash, try parent_bid.getFieldRoot("block_hash"));
    if (!is_parent_block_full) {
        const pq_empty = (if (comptime fork.gte(.heze))
            requests.validator_pq_registrations.items.len == 0 and requests.builder_pq_registrations.items.len == 0
        else
            true) and (if (comptime fork.gte(.izar))
            requests.validator_preregistrations.items.len == 0 and requests.builder_preregistrations.items.len == 0 and requests.voluntary_exits.items.len == 0 and requests.sweep_thresholds.items.len == 0
        else
            true);
        if (requests.deposits.items.len != 0 or
            requests.withdrawals.items.len != 0 or
            requests.consolidations.items.len != 0 or
            requests.builder_deposits.items.len != 0 or
            requests.builder_exits.items.len != 0 or
            !pq_empty)
        {
            if (comptime fork.gte(.heze)) {
                try Diagnostics.fail(
                    diag,
                    error.ParentExecutionRequestsNotEmpty,
                    "deposits={d} withdrawals={d} consolidations={d} builder_deposits={d} builder_exits={d} validator_pq_registrations={d} builder_pq_registrations={d}",
                    .{
                        requests.deposits.items.len,
                        requests.withdrawals.items.len,
                        requests.consolidations.items.len,
                        requests.builder_deposits.items.len,
                        requests.builder_exits.items.len,
                        requests.validator_pq_registrations.items.len,
                        requests.builder_pq_registrations.items.len,
                    },
                );
            } else {
                try Diagnostics.fail(
                    diag,
                    error.ParentExecutionRequestsNotEmpty,
                    "deposits={d} withdrawals={d} consolidations={d} builder_deposits={d} builder_exits={d}",
                    .{ requests.deposits.items.len, requests.withdrawals.items.len, requests.consolidations.items.len, requests.builder_deposits.items.len, requests.builder_exits.items.len },
                );
            }
        }
        return;
    }

    var requests_root: [32]u8 = undefined;
    if (comptime fork.gte(.izar)) {
        const parent_bid_slot = try parent_bid.get("slot");
        if (computeEpochAtSlot(parent_bid_slot) < config.chain.IZAR_FORK_EPOCH) {
            // [Modified in PQ:EIP8530] A full parent from before the upgrade commits to the Heze type
            if (requests.validator_preregistrations.items.len != 0 or requests.builder_preregistrations.items.len != 0 or requests.voluntary_exits.items.len != 0 or requests.sweep_thresholds.items.len != 0) {
                try Diagnostics.fail(diag, error.PreIzarParentRequestsNotEmpty, "parent_bid_slot={d}", .{parent_bid_slot});
            }
            const heze_requests: ForkTypes(.heze).ExecutionRequests.Type = .{
                .deposits = requests.deposits,
                .withdrawals = requests.withdrawals,
                .consolidations = requests.consolidations,
                .builder_deposits = requests.builder_deposits,
                .builder_exits = requests.builder_exits,
                .validator_pq_registrations = requests.validator_pq_registrations,
                .builder_pq_registrations = requests.builder_pq_registrations,
            };
            try ForkTypes(.heze).ExecutionRequests.value.hashTreeRoot(&heze_requests, &requests_root);
        } else {
            try ForkTypes(fork).ExecutionRequests.value.hashTreeRoot(requests, &requests_root);
        }
    } else if (comptime fork.gte(.heze)) {
        const parent_bid_slot = try parent_bid.get("slot");
        if (computeEpochAtSlot(parent_bid_slot) < config.chain.HEZE_FORK_EPOCH) {
            if (requests.validator_pq_registrations.items.len != 0 or requests.builder_pq_registrations.items.len != 0) {
                try Diagnostics.fail(
                    diag,
                    error.PreHezeParentPqRegistrationsNotEmpty,
                    "parent_bid_slot={d} validator_pq_registrations={d} builder_pq_registrations={d}",
                    .{ parent_bid_slot, requests.validator_pq_registrations.items.len, requests.builder_pq_registrations.items.len },
                );
            }
            const gloas_requests: ForkTypes(.gloas).ExecutionRequests.Type = .{
                .deposits = requests.deposits,
                .withdrawals = requests.withdrawals,
                .consolidations = requests.consolidations,
                .builder_deposits = requests.builder_deposits,
                .builder_exits = requests.builder_exits,
            };
            try ForkTypes(.gloas).ExecutionRequests.value.hashTreeRoot(&gloas_requests, &requests_root);
        } else {
            try ForkTypes(fork).ExecutionRequests.value.hashTreeRoot(requests, &requests_root);
        }
    } else {
        try ForkTypes(fork).ExecutionRequests.value.hashTreeRoot(requests, &requests_root);
    }
    const expected_root = try parent_bid.getFieldRoot("execution_requests_root");
    if (!std.mem.eql(u8, &requests_root, expected_root)) {
        try Diagnostics.fail(
            diag,
            error.ParentExecutionRequestsRootMismatch,
            "expected=0x{x} actual=0x{x}",
            .{ expected_root, &requests_root },
        );
    }

    try applyParentExecutionPayload(fork, allocator, io, config, epoch_cache, state, pq_registration_positions, requests, diag);
}

pub fn applyParentExecutionPayload(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    requests: *const ForkTypes(fork).ExecutionRequests.Type,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(diag, "operation=apply_parent_execution_payload fork={s}", .{@tagName(fork)});
    const parent_bid = try state.inner.getReadonly("latest_execution_payload_bid");
    const parent_block_hash = (try parent_bid.getFieldRoot("block_hash")).*;
    const parent_bid_value = try parent_bid.get("value");
    const parent_slot = try state.latestBlockHeaderSlot();
    const parent_epoch = computeEpochAtSlot(parent_slot);
    const current_epoch = computeEpochAtSlot(try state.slot());

    if (parent_epoch == current_epoch) {
        try settleBuilderPayment(fork, state, preset.SLOTS_PER_EPOCH + (parent_slot % preset.SLOTS_PER_EPOCH), diag);
    } else if (parent_epoch + 1 == current_epoch) {
        try settleBuilderPayment(fork, state, parent_slot % preset.SLOTS_PER_EPOCH, diag);
    } else if (parent_bid_value > 0) {
        var withdrawal = ForkTypes(fork).BuilderPendingWithdrawal.Type{
            .fee_recipient = undefined,
            .amount = parent_bid_value,
            .builder_index = try parent_bid.get("builder_index"),
        };
        try parent_bid.getValue(allocator, "fee_recipient", &withdrawal.fee_recipient);
        var builder_pending_withdrawals = try state.inner.get("builder_pending_withdrawals");
        try builder_pending_withdrawals.pushValue(&withdrawal);
        try state.inner.set("builder_pending_withdrawals", builder_pending_withdrawals);
    }

    for (requests.deposits.items, 0..) |*deposit, i| {
        errdefer Diagnostics.fallback(diag, "operation=deposits index={d} parent_slot={d}", .{ i, parent_slot });
        if (comptime fork.gte(.izar)) try processDepositRequestIzar(allocator, state, deposit) else try processDepositRequest(fork, state, deposit);
    }

    for (requests.withdrawals.items, 0..) |*withdrawal, i| {
        errdefer Diagnostics.fallback(diag, "operation=withdrawals index={d} parent_slot={d}", .{ i, parent_slot });
        try processWithdrawalRequest(fork, io, config, epoch_cache, state, pq_registration_positions, withdrawal, diag);
    }

    for (requests.consolidations.items, 0..) |*consolidation, i| {
        errdefer Diagnostics.fallback(diag, "operation=consolidations index={d} parent_slot={d}", .{ i, parent_slot });
        try processConsolidationRequest(fork, io, config, epoch_cache, state, pq_registration_positions, consolidation);
    }

    const has_builder_pq_registrations = if (comptime fork == .heze)
        requests.builder_pq_registrations.items.len > 0
    else
        false;
    var indexed_builder: ?IndexedBuilderState(fork) = if (requests.builder_deposits.items.len > 0 or
        requests.builder_exits.items.len > 0 or
        has_builder_pq_registrations)
        try IndexedBuilderState(fork).init(allocator, io, state)
    else
        null;
    defer if (indexed_builder) |*indexed| indexed.deinit();

    if (indexed_builder) |*indexed| {
        for (requests.builder_deposits.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=builder_deposits index={d} parent_slot={d}", .{ i, parent_slot });
            try processBuilderDepositRequest(fork, config, state, request, indexed);
        }
        for (requests.builder_exits.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=builder_exits index={d} parent_slot={d}", .{ i, parent_slot });
            try processBuilderExitRequest(fork, config, state, request, indexed);
        }
    }

    // The Izar upgrade consumes the registrations, requests after it are ignored
    if (comptime fork == .heze) {
        for (requests.validator_pq_registrations.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=validator_pq_registrations index={d} parent_slot={d}", .{ i, parent_slot });
            try processValidatorPqRegistrationRequest(fork, io, epoch_cache, state, pq_registration_positions, request);
        }
        for (requests.builder_pq_registrations.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=builder_pq_registrations index={d} parent_slot={d}", .{ i, parent_slot });
            try processBuilderPqRegistrationRequest(fork, state, request, &indexed_builder.?);
        }
    }

    if (comptime fork.gte(.izar)) {
        for (requests.validator_preregistrations.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=validator_preregistrations index={d} parent_slot={d}", .{ i, parent_slot });
            try processValidatorPreregistrationRequest(allocator, io, epoch_cache, state, request);
        }
        for (requests.builder_preregistrations.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=builder_preregistrations index={d} parent_slot={d}", .{ i, parent_slot });
            try processBuilderPreregistrationRequest(allocator, epoch_cache, state, request);
        }
        for (requests.voluntary_exits.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=voluntary_exits index={d} parent_slot={d}", .{ i, parent_slot });
            try processVoluntaryExitRequest(io, config, epoch_cache, state, pq_registration_positions, request, diag);
        }
        for (requests.sweep_thresholds.items, 0..) |*request, i| {
            errdefer Diagnostics.fallback(diag, "operation=sweep_thresholds index={d} parent_slot={d}", .{ i, parent_slot });
            try processSetSweepThresholdRequest(io, epoch_cache, state, request);
        }
    }

    var execution_payload_availability = try state.inner.get("execution_payload_availability");
    try execution_payload_availability.set(parent_slot % preset.SLOTS_PER_HISTORICAL_ROOT, true);
    try state.inner.set("execution_payload_availability", execution_payload_availability);
    try state.inner.setValue("latest_block_hash", &parent_block_hash);
}

fn settleBuilderPayment(comptime fork: ForkSeq, state: *BeaconState(fork), payment_index: u64, diag: ?*Diagnostics) !void {
    var builder_pending_payments = try state.inner.get("builder_pending_payments");
    if (payment_index >= 2 * preset.SLOTS_PER_EPOCH) {
        try Diagnostics.fail(
            diag,
            error.InvalidBuilderPendingPaymentIndex,
            "payment_index={d} payment_count={d}",
            .{ payment_index, 2 * preset.SLOTS_PER_EPOCH },
        );
    }

    var payment: ForkTypes(fork).BuilderPendingPayment.Type = undefined;
    try builder_pending_payments.getValue(payment_index, &payment);
    if (payment.withdrawal.amount > 0) {
        var builder_pending_withdrawals = try state.inner.get("builder_pending_withdrawals");
        try builder_pending_withdrawals.pushValue(&payment.withdrawal);
        try state.inner.set("builder_pending_withdrawals", builder_pending_withdrawals);
    }

    const default_payment = ForkTypes(fork).BuilderPendingPayment.default_value;
    try builder_pending_payments.setValue(payment_index, &default_payment);
}

test {
    _ = @import("process_parent_execution_payload_test.zig");
}
