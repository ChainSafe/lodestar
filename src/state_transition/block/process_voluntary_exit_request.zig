const std = @import("std");
const c = @import("constants");
const ct = @import("consensus_types");
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const izar = @import("../utils/izar.zig");
const isActiveValidatorView = @import("../utils/validator.zig").isActiveValidatorView;
const getPendingBalanceToWithdraw = @import("../utils/validator.zig").getPendingBalanceToWithdraw;
const initiateValidatorExit = @import("./initiate_validator_exit.zig").initiateValidatorExit;

/// [New in PQ:EIP8531] Initiates the exit of the validator with `request.pubkey` if it can exit.
/// The system contract verified the signature of the exit.
pub fn processVoluntaryExitRequest(
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    pq_registration_positions: *PqRegistrationPositionsCache,
    request: *const ct.izar.VoluntaryExitRequest.Type,
    diag: ?*Diagnostics,
) !void {
    // The record must hold the key: the index of a key is whichever branch added it last
    const index = try izar.findXmssValidatorIndex(io, epoch_cache, state, &request.pubkey) orelse return;
    var validators = try state.validators();
    var validator = try validators.get(@intCast(index));

    const current_epoch = epoch_cache.epoch;
    if (!try isActiveValidatorView(validator, current_epoch)) return;
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;
    if (current_epoch < try validator.get("activation_epoch") + config.chain.SHARD_COMMITTEE_PERIOD) return;
    if (try getPendingBalanceToWithdraw(.izar, state, index) != 0) return;

    try initiateValidatorExit(.izar, config, epoch_cache, state, pq_registration_positions, validator, index, diag);
}
