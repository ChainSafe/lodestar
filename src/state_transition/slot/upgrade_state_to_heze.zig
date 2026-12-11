const std = @import("std");
const Allocator = std.mem.Allocator;
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const preset = @import("preset").preset;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;
const setSweepThreshold = @import("../utils/validator.zig").setSweepThreshold;

/// Consumes gloas_state only on success. Compatible field roots remain shared.
pub fn upgradeStateToHeze(allocator: Allocator, config: *const BeaconConfig, gloas_state: *BeaconState(.gloas)) !BeaconState(.heze) {
    try gloas_state.commit();
    var state = try gloas_state.upgradeUnsafe();
    errdefer state.deinit();

    try state.setFork(&.{
        .previous_version = try gloas_state.forkCurrentVersion(),
        .current_version = config.chain.HEZE_FORK_VERSION,
        .epoch = computeEpochAtSlot(try state.slot()),
    });

    try setDefaultSweepThresholds(allocator, &state);

    try state.commit();

    gloas_state.deinit();
    return state;
}

/// Every compounding validator starts at the default sweep threshold, whatever its credentials carried before.
fn setDefaultSweepThresholds(allocator: Allocator, state: *BeaconState(.heze)) !void {
    var validators = try state.validators();
    const validator_count = try validators.length();

    var indices: std.ArrayList(usize) = .empty;
    defer indices.deinit(allocator);
    var it = validators.iteratorReadonly(0);
    for (0..validator_count) |i| {
        const validator = try it.nextValue();
        if (!hasCompoundingWithdrawalCredential(&validator.withdrawal_credentials)) continue;
        var credentials = validator.withdrawal_credentials;
        setSweepThreshold(&credentials, preset.MAX_EFFECTIVE_BALANCE_ELECTRA);
        if (!std.mem.eql(u8, &credentials, &validator.withdrawal_credentials)) try indices.append(allocator, i);
    }

    for (indices.items) |i| {
        var validator = try validators.get(i);
        var credentials = (try validator.getFieldRoot("withdrawal_credentials")).*;
        setSweepThreshold(&credentials, preset.MAX_EFFECTIVE_BALANCE_ELECTRA);
        try validator.setValue("withdrawal_credentials", &credentials);
    }
}

test {
    _ = @import("upgrade_state_to_heze_test.zig");
}
