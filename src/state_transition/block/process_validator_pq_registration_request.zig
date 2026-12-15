const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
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
    request: *const ForkTypes(fork).ValidatorPQRegistrationRequest.Type,
) !void {
    const validator_index = epoch_cache.pubkey_cache.get(io, request.validator_pubkey) orelse return;
    if (validator_index >= try state.validatorsCount()) return;

    var validators = try state.validators();
    var validator = try validators.getReadonly(@intCast(validator_index));
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const withdrawal_credentials = try validator.getFieldRoot("withdrawal_credentials");
    if (!hasExecutionWithdrawalCredential(withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;

    if (try isPqPubkeyRegisteredByOther(fork, io, epoch_cache, state, pq_registration_positions, validator_index, request.pq_data[0..40].*)) return;
    try upsertValidatorPqRegistration(fork, io, epoch_cache, state, pq_registration_positions, validator_index, request.pq_data);
}
