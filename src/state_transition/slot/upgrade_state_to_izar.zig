const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;

/// Consumes heze_state only on success. Compatible field roots remain shared.
pub fn upgradeStateToIzar(config: *const BeaconConfig, heze_state: *BeaconState(.heze)) !BeaconState(.izar) {
    try heze_state.commit();
    var state = try heze_state.upgradeUnsafe();
    errdefer state.deinit();

    try state.setFork(&.{
        .previous_version = try heze_state.forkCurrentVersion(),
        .current_version = config.chain.IZAR_FORK_VERSION,
        .epoch = computeEpochAtSlot(try state.slot()),
    });

    try state.commit();

    heze_state.deinit();
    return state;
}

test {
    _ = @import("upgrade_state_to_izar_test.zig");
}
