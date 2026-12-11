const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const c = @import("constants");
const preset = @import("preset").preset;
const HezeTestState = @import("../test_utils/root.zig").HezeTestState;
const epoch_transition_cache = @import("../cache/epoch_transition_cache.zig");
const EpochTransitionCache = epoch_transition_cache.EpochTransitionCache;
const processEffectiveBalanceUpdates = @import("process_effective_balance_updates.zig").processEffectiveBalanceUpdates;

const eth = preset.EFFECTIVE_BALANCE_INCREMENT;

test "Heze caps effective balances at the sweep threshold" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    defer epoch_transition_cache.deinitReusedEpochTransitionCache();

    var fixture: HezeTestState = undefined;
    try fixture.init(allocator, &pool, 0, &.{
        // Effective balance above a lowered threshold and a topped up balance
        .{ .threshold_increments = 40, .effective_balance = 100 * eth, .balance = 140 * eth },
        .{ .threshold_increments = 64, .effective_balance = 32 * eth, .balance = 100 * eth },
        // Unset threshold reads as the default
        .{ .threshold_increments = 0, .effective_balance = 32 * eth, .balance = 100 * eth },
        .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, .effective_balance = 32 * eth, .balance = 40 * eth },
        // Within hysteresis, an effective balance above the threshold stays
        .{ .threshold_increments = 40, .effective_balance = 41 * eth, .balance = 41 * eth + eth / 10 },
    });
    defer fixture.deinit();

    var cache = try EpochTransitionCache.init(allocator, std.testing.io, &fixture.config, fixture.epoch_cache, &fixture.any_state);
    defer cache.deinit();
    _ = try processEffectiveBalanceUpdates(.heze, allocator, std.testing.io, fixture.epoch_cache, fixture.state(), &cache);

    const expected = [_]u64{ 40 * eth, 64 * eth, 100 * eth, 32 * eth, 41 * eth };
    var validators = try fixture.state().validators();
    for (expected, 0..) |effective_balance, i| {
        var validator = try validators.get(i);
        std.testing.expectEqual(effective_balance, try validator.get("effective_balance")) catch |err| {
            std.debug.print("validator {d}\n", .{i});
            return err;
        };
        try std.testing.expectEqual(effective_balance / eth, fixture.epoch_cache.getEffectiveBalanceIncrements().items[i]);
    }
}
