const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const PendingConsolidationTargets = @import("pending_consolidation_targets.zig").PendingConsolidationTargets;
const getValidatorPqRegistration = @import("../utils/heze.zig").getValidatorPqRegistration;
const isPqPubkeyRegisteredByOther = @import("../utils/heze.zig").isPqPubkeyRegisteredByOther;
const upsertValidatorPqRegistration = @import("../utils/heze.zig").upsertValidatorPqRegistration;
const c = @import("constants");
const hasExecutionWithdrawalCredential = @import("../utils/electra.zig").hasExecutionWithdrawalCredential;

pub fn processValidatorPqRegistrationRequest(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    pending_consolidation_targets: *PendingConsolidationTargets,
    request: *const ForkTypes(fork).ValidatorPQRegistrationRequest.Type,
) !void {
    const validator_index = epoch_cache.pubkey_cache.get(io, request.validator_pubkey) orelse return;
    const validator_count = try state.validatorsCount();
    if (validator_index >= validator_count) return;

    var validators = try state.validators();
    var validator = try validators.getReadonly(@intCast(validator_index));
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const withdrawal_credentials = try validator.getFieldRoot("withdrawal_credentials");
    if (!hasExecutionWithdrawalCredential(withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;

    var target_index = validator_index;
    if (std.mem.eql(u8, &request.target_pubkey, &request.validator_pubkey)) {
        if (try isPqPubkeyRegisteredByOther(fork, io, epoch_cache, state, pq_registration_positions, validator_index, request.pq_data[0..40].*)) return;
    } else {
        // A consolidation has no PQ data and no sweep threshold
        if (!std.mem.allEqual(u8, &request.pq_data, 0)) return;
        if (request.sweep_threshold != 0) return;

        target_index = epoch_cache.pubkey_cache.get(io, request.target_pubkey) orelse return;
        if (target_index >= validator_count) return;

        // Verify the validator is not the target of a pending consolidation
        if (try pending_consolidation_targets.contains(fork, state, validator_index)) return;
        // Verify the target has registered for itself
        const target_registration = try getValidatorPqRegistration(fork, state, pq_registration_positions, target_index) orelse return;
        if (target_registration.target_index != target_index) return;
    }

    try upsertValidatorPqRegistration(fork, io, epoch_cache, state, pq_registration_positions, &.{
        .validator_index = validator_index,
        .pq_data = request.pq_data,
        .target_index = target_index,
        .sweep_threshold = request.sweep_threshold,
        .slot = try state.slot(),
    });
}
