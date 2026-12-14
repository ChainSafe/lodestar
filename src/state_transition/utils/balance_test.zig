//! Tests for `balance.zig`.

const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const EpochShuffling = @import("epoch_shuffling.zig").EpochShuffling;
const getEffectiveBalanceIncrementsZeroInactiveInto = @import("balance.zig").getEffectiveBalanceIncrementsZeroInactiveInto;

const validator_count = 16;
const inactive_indices = [_]usize{ 3, 10 };
const slashed_active_index = 5;
const slashed_inactive_index = 10;

fn contains(indices: []const usize, index: usize) bool {
    return std.mem.indexOfScalar(usize, indices, index) != null;
}

test "getEffectiveBalanceIncrementsZeroInactiveInto zeroes inactive and slashed validators" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 200_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, validator_count);
    defer test_state.deinit();
    const cached_state = test_state.cached_state;

    var validators = try cached_state.state.validators();
    for ([_]usize{ slashed_active_index, slashed_inactive_index }) |index| {
        var validator = try validators.get(index);
        try validator.set("slashed", true);
    }

    // Exclude some validators from the current shuffling so they count as inactive.
    const shuffling: *EpochShuffling = @constCast(cached_state.epoch_cache.getCurrentShuffling());
    const original_active_indices = shuffling.active_indices;
    defer shuffling.active_indices = original_active_indices;
    try std.testing.expectEqual(@as(usize, validator_count), original_active_indices.len);
    var active_indices: [validator_count - inactive_indices.len]u32 = undefined;
    var n: usize = 0;
    for (0..validator_count) |i| {
        if (contains(&inactive_indices, i)) continue;
        active_indices[n] = @intCast(i);
        n += 1;
    }
    shuffling.active_indices = &active_indices;

    // Garbage pre-fill proves every element is written.
    var out: [validator_count]u16 = @splat(0xffff);
    try getEffectiveBalanceIncrementsZeroInactiveInto(cached_state, &out);

    const increments = cached_state.epoch_cache.getEffectiveBalanceIncrements().items;
    for (0..validator_count) |i| {
        const zeroed = i == slashed_active_index or contains(&inactive_indices, i);
        const expected: u16 = if (zeroed) 0 else increments[i];
        if (!zeroed) try std.testing.expect(expected > 0);
        std.testing.expectEqual(expected, out[i]) catch |err| {
            std.debug.print("wrong increment for validator {d}\n", .{i});
            return err;
        };
    }
}

test "getEffectiveBalanceIncrementsZeroInactiveInto rejects output length mismatch" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 200_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, validator_count);
    defer test_state.deinit();

    var short: [validator_count - 1]u16 = @splat(0xffff);
    try std.testing.expectError(
        error.InvalidOutputLength,
        getEffectiveBalanceIncrementsZeroInactiveInto(test_state.cached_state, &short),
    );
    for (short) |v| try std.testing.expectEqual(@as(u16, 0xffff), v);

    var long: [validator_count + 1]u16 = @splat(0xffff);
    try std.testing.expectError(
        error.InvalidOutputLength,
        getEffectiveBalanceIncrementsZeroInactiveInto(test_state.cached_state, &long),
    );

    var empty: [0]u16 = .{};
    try std.testing.expectError(
        error.InvalidOutputLength,
        getEffectiveBalanceIncrementsZeroInactiveInto(test_state.cached_state, &empty),
    );
}
