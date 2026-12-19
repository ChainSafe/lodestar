const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const preset = @import("preset").preset;
const processSlashingsReset = @import("./process_slashings_reset.zig").processSlashingsReset;

test "processSlashingsReset floors total slashings at zero" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 200_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const epoch_cache = test_state.cached_state.epoch_cache;
    const state = test_state.cached_state.state.castToFork(.electra);
    const cache = test_state.epoch_transition_cache;
    const slash_index = (cache.current_epoch + 1) % preset.EPOCHS_PER_SLASHINGS_VECTOR;
    var slashings = try state.slashings();
    try slashings.set(slash_index, 2 * preset.EFFECTIVE_BALANCE_INCREMENT);
    epoch_cache.total_slashings_by_increment = 1;

    try processSlashingsReset(.electra, epoch_cache, state, cache);

    try std.testing.expectEqual(0, epoch_cache.total_slashings_by_increment);
    try std.testing.expectEqual(0, try slashings.get(slash_index));
}
