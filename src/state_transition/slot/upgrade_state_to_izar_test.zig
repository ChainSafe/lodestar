const std = @import("std");
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const config_module = @import("config");
const BeaconConfig = config_module.BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const Node = @import("persistent_merkle_tree").Node;
const upgradeStateToIzar = @import("upgrade_state_to_izar.zig").upgradeStateToIzar;

test "Izar upgrade sets the fork and preserves state fields" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    const config = BeaconConfig.init(config_module.mainnet.chain_config, @splat(0));
    var value = ct.heze.BeaconState.default_value;
    defer ct.heze.BeaconState.value.deinit(allocator, &value);
    value.slot = 3 * preset.SLOTS_PER_EPOCH;
    value.fork.current_version = config.chain.HEZE_FORK_VERSION;
    try value.balances.append(allocator, 17);

    var source = BeaconState(.heze){ .inner = try ct.heze.BeaconState.TreeView.fromValue(allocator, &pool, &value) };
    var source_owned = true;
    defer if (source_owned) source.deinit();
    var upgraded = try upgradeStateToIzar(&config, &source);
    source_owned = false;
    defer upgraded.deinit();

    var fork = ct.izar.Fork.default_value;
    try upgraded.inner.getValue(allocator, "fork", &fork);
    try std.testing.expectEqualSlices(u8, &config.chain.HEZE_FORK_VERSION, &fork.previous_version);
    try std.testing.expectEqualSlices(u8, &config.chain.IZAR_FORK_VERSION, &fork.current_version);
    try std.testing.expectEqual(3, fork.epoch);
    var balances = try upgraded.balances();
    try std.testing.expectEqual(17, try balances.get(0));
}
