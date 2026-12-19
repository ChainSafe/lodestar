const std = @import("std");
const c = @import("constants");
const preset = @import("preset").preset;
const ct = @import("consensus_types");
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const izar = @import("../utils/izar.zig");

/// [New in Izar:EIP8148] Sets the sweep threshold, `max_effective_balance`, of the validator with
/// `request.validator_pubkey`. A threshold below the balance is rejected, so a request cannot make the
/// sweep withdraw at once what the partial withdrawal queue would delay.
pub fn processSetSweepThresholdRequest(
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(.izar),
    request: *const ct.izar.SetSweepThresholdRequest.Type,
) !void {
    const index = try izar.findXmssValidatorIndex(io, epoch_cache, state, &request.validator_pubkey) orelse return;
    var validators = try state.validators();
    var validator: ct.izar.Validator.Type = undefined;
    try validators.getValue(@intCast(index), &validator);

    if (!std.mem.eql(u8, &validator.execution_address, &request.source_address)) return;
    if (validator.exit_epoch != c.FAR_FUTURE_EPOCH) return;
    if (validator.max_effective_balance == request.threshold) return;
    var balances = try state.balances();
    if (request.threshold < try balances.get(@intCast(index))) return;
    if (request.threshold % preset.EFFECTIVE_BALANCE_INCREMENT != 0) return;
    if (request.threshold < preset.MIN_ACTIVATION_BALANCE) return;
    if (request.threshold > preset.MAX_EFFECTIVE_BALANCE_IZAR) return;

    var view = try validators.get(@intCast(index));
    try view.set("max_effective_balance", request.threshold);
}
