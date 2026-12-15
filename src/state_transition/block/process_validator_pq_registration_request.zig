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
    const source_index = epoch_cache.pubkey_cache.get(io, request.source_pubkey) orelse return;
    const target_index = epoch_cache.pubkey_cache.get(io, request.target_pubkey) orelse return;
    const validator_count = try state.validatorsCount();
    if (source_index >= validator_count or target_index >= validator_count) return;

    var validators = try state.validators();
    var source_validator = try validators.getReadonly(@intCast(source_index));
    if (try source_validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const withdrawal_credentials = try source_validator.getFieldRoot("withdrawal_credentials");
    if (!hasExecutionWithdrawalCredential(withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;

    if (source_index == target_index) {
        if (try isPqPubkeyRegisteredByOther(fork, io, epoch_cache, state, pq_registration_positions, source_index, request.pq_data[0..36].*)) return;
    } else {
        // Verify the PQ data is zeroed
        if (!std.mem.allEqual(u8, &request.pq_data, 0)) return;
        // Verify the source is not the target of a pending consolidation
        if (try pending_consolidation_targets.contains(fork, state, source_index)) return;
        // Verify the target has registered for itself
        const target_registration = try getValidatorPqRegistration(fork, state, pq_registration_positions, target_index) orelse return;
        if (target_registration.target_index != target_index) return;
    }

    try upsertValidatorPqRegistration(fork, io, epoch_cache, state, pq_registration_positions, &.{
        .validator_index = source_index,
        .target_index = target_index,
        .pq_data = request.pq_data,
        .sweep_threshold = request.sweep_threshold,
        .slot = try state.slot(),
    });
}
