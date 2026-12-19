const std = @import("std");
const c = @import("constants");
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;

/// [New in Izar:EIP8148] Sets the max effective balance of the validator with
/// `request.validator_pubkey`, if the request comes from its execution address and the threshold is
/// valid. A threshold below the current balance is rejected, so a validator lowers it only after a
/// partial withdrawal.
pub fn processSetSweepThresholdRequest(
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    request: *const ct.izar.SetSweepThresholdRequest.Type,
) !void {
    const index = epoch_cache.pubkey_cache.getXmss(io, request.validator_pubkey) orelse return;
    var validators = try state.validators();
    if (index >= try validators.length()) return;
    var record: ct.izar.Validator.Type = undefined;
    try validators.getValue(@intCast(index), &record);
    // The cache may hold the index of another branch, confirm the key against the record
    if (!std.mem.eql(u8, &record.pubkey, &request.validator_pubkey)) return;

    if (!std.mem.eql(u8, &record.execution_address, &request.source_address)) return;
    if (record.exit_epoch != c.FAR_FUTURE_EPOCH) return;
    if (record.max_effective_balance == request.threshold) return;
    var balances = try state.balances();
    if (request.threshold < try balances.get(@intCast(index))) return;
    if (request.threshold % preset.EFFECTIVE_BALANCE_INCREMENT != 0) return;
    if (request.threshold < preset.MIN_ACTIVATION_BALANCE) return;
    if (request.threshold > preset.MAX_EFFECTIVE_BALANCE_IZAR) return;

    var validator = try validators.get(@intCast(index));
    try validator.set("max_effective_balance", request.threshold);
}
