const std = @import("std");
const ct = @import("consensus_types");
const config_module = @import("config");
const BeaconConfig = config_module.BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const Node = @import("persistent_merkle_tree").Node;
const upgradeStateToIzar = @import("upgrade_state_to_izar.zig").upgradeStateToIzar;

test "Izar upgrade is refused and leaves the Heze state to the caller" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    const config = BeaconConfig.init(config_module.mainnet.chain_config, @splat(0));
    var value = ct.heze.BeaconState.default_value;
    defer ct.heze.BeaconState.value.deinit(allocator, &value);

    var source = BeaconState(.heze){ .inner = try ct.heze.BeaconState.TreeView.fromValue(allocator, &pool, &value) };
    defer source.deinit();
    try std.testing.expectError(error.IzarUpgradeNotSupported, upgradeStateToIzar(&config, &source));
}
