const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const c = @import("constants");
const preset = @import("preset").preset;
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;
const validator_utils = @import("../utils/validator.zig");
const getSweepThreshold = validator_utils.getSweepThreshold;
const setSweepThreshold = validator_utils.setSweepThreshold;

pub fn processSetSweepThresholdRequest(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).SetSweepThresholdRequest.Type,
) !void {
    const validator_index = epoch_cache.pubkey_cache.get(io, request.validator_pubkey) orelse return;
    if (validator_index >= try state.validatorsCount()) return;

    var validators = try state.validators();
    var validator = try validators.getReadonly(@intCast(validator_index));
    var withdrawal_credentials = (try validator.getFieldRoot("withdrawal_credentials")).*;
    if (!hasCompoundingWithdrawalCredential(&withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const threshold = request.threshold;
    if (getSweepThreshold(&withdrawal_credentials) == threshold) return;
    var balances = try state.balances();
    if (threshold < try balances.get(@intCast(validator_index))) return;
    if (threshold % preset.EFFECTIVE_BALANCE_INCREMENT != 0) return;
    if (threshold < preset.MIN_ACTIVATION_BALANCE) return;
    if (threshold > preset.MAX_EFFECTIVE_BALANCE_ELECTRA) return;

    setSweepThreshold(&withdrawal_credentials, threshold);
    var mutable_validator = try validators.get(@intCast(validator_index));
    try mutable_validator.setValue("withdrawal_credentials", &withdrawal_credentials);
}

test {
    _ = @import("process_set_sweep_threshold_request_test.zig");
}
