const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;

/// The orb devnets start at Izar genesis. The upgrade from Heze (`upgrade_to_pq`), which swaps in
/// the registered XMSS keys and exits validators without one, is not implemented: fail rather than
/// reinterpret a Heze state as an Izar one.
pub fn upgradeStateToIzar(config: *const BeaconConfig, heze_state: *BeaconState(.heze)) !BeaconState(.izar) {
    _ = config;
    _ = heze_state;
    return error.IzarUpgradeNotSupported;
}

test {
    _ = @import("upgrade_state_to_izar_test.zig");
}
