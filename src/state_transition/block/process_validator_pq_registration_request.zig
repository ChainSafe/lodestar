const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const getValidatorPqRegistration = @import("../utils/heze.zig").getValidatorPqRegistration;
const isPqPubkeyRegisteredByOther = @import("../utils/heze.zig").isPqPubkeyRegisteredByOther;
const upsertValidatorPqRegistration = @import("../utils/heze.zig").upsertValidatorPqRegistration;
const c = @import("constants");
const hasExecutionWithdrawalCredential = @import("../utils/electra.zig").hasExecutionWithdrawalCredential;
const isActiveValidatorView = @import("../utils/validator.zig").isActiveValidatorView;

pub fn processValidatorPqRegistrationRequest(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    request: *const ForkTypes(fork).ValidatorPQRegistrationRequest.Type,
) !void {
    const validator_index = try epoch_cache.getValidatorIndex(io, state, &request.validator_pubkey) orelse return;
    const validator_count = try state.validatorsCount();
    if (validator_index >= validator_count) return;

    var validators = try state.validators();
    var validator = try validators.getReadonly(@intCast(validator_index));
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const withdrawal_credentials = try validator.getFieldRoot("withdrawal_credentials");
    if (!hasExecutionWithdrawalCredential(withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;

    var target_index = validator_index;
    var pq_data = request.pq_data;
    // A request is a consolidation if the first 32 bytes of its PQ data are zero
    if (std.mem.allEqual(u8, request.pq_data[0..32], 0)) {
        // The last 48 bytes of the PQ data are the public key of the target
        target_index = epoch_cache.pubkey_cache.get(io, request.pq_data[32..80].*) orelse return;
        if (target_index >= validator_count) return;
        if (target_index == validator_index) return;
        if (request.sweep_threshold != 0) return;

        const target_validator = try validators.getReadonly(@intCast(target_index));
        if (!try isActiveValidatorView(target_validator, epoch_cache.epoch)) return;
        if (try target_validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

        // Verify the target has registered for itself
        const target_registration = try getValidatorPqRegistration(fork, state, pq_registration_positions, target_index) orelse return;
        if (target_registration.target_index != target_index) return;
        pq_data = @splat(0);
    } else {
        if (try isPqPubkeyRegisteredByOther(fork, io, epoch_cache, state, pq_registration_positions, validator_index, request.pq_data[0..40].*)) return;
    }

    try upsertValidatorPqRegistration(fork, io, epoch_cache, state, pq_registration_positions, &.{
        .validator_index = validator_index,
        .pq_data = pq_data,
        .target_index = target_index,
        .sweep_threshold = request.sweep_threshold,
        .slot = try state.slot(),
    });
}
