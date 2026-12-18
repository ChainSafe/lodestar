const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;

/// Consumes gloas_state only on success. Compatible field roots remain shared.
pub fn upgradeStateToHeze(config: *const BeaconConfig, gloas_state: *BeaconState(.gloas)) !BeaconState(.heze) {
    try gloas_state.commit();
    var state = try gloas_state.upgradeUnsafe();
    errdefer state.deinit();

    try state.setFork(&.{
        .previous_version = try gloas_state.forkCurrentVersion(),
        .current_version = config.chain.HEZE_FORK_VERSION,
        .epoch = computeEpochAtSlot(try state.slot()),
    });

    try state.commit();

    gloas_state.deinit();
    return state;
}

test {
    _ = @import("upgrade_state_to_heze_test.zig");
}
