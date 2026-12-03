//! Tests for `slashings_cache.zig`.

const std = @import("std");
const types = @import("consensus_types");
const Slot = types.primitive.Slot.Type;
const Validator = types.phase0.Validator.Type;
const SlashingsCache = @import("slashings_cache.zig").SlashingsCache;

test "SlashingsCache init, query, and clone" {
    const allocator = std.testing.allocator;

    var empty = try SlashingsCache.initEmpty(allocator);
    defer empty.deinit();
    try std.testing.expect(empty.latest_block_slot == null);
    try std.testing.expect(!empty.isSlashed(0));
    try std.testing.expect(!empty.isSlashed(100));
    try std.testing.expect(!empty.isInitialized(0));
    try std.testing.expect(!empty.isInitialized(42));
    empty.updateLatestBlockSlot(42);
    try std.testing.expect(empty.isInitialized(42));
    try std.testing.expect(!empty.isInitialized(43));

    var validators: [5]Validator = undefined;
    @memset(std.mem.asBytes(&validators), 0);
    validators[1].slashed = true;
    validators[3].slashed = true;

    var validator_ptrs: [5]*const Validator = undefined;
    for (0..5) |i| validator_ptrs[i] = &validators[i];

    var original = try SlashingsCache.initFromValidators(allocator, 42, &validator_ptrs);
    defer original.deinit();

    try std.testing.expectEqual(@as(?Slot, 42), original.latest_block_slot);
    for ([_]bool{ false, true, false, true, false }, 0..) |expected, i| {
        try std.testing.expectEqual(expected, original.isSlashed(i));
    }

    var clone_buffer: [256]u8 = undefined;
    var clone_fba = std.heap.FixedBufferAllocator.init(&clone_buffer);
    var cloned = try original.clone(clone_fba.allocator());
    defer cloned.deinit();
    try std.testing.expect(cloned.isSlashed(1));
    try std.testing.expectEqual(@as(?Slot, 42), cloned.latest_block_slot);

    original.updateLatestBlockSlot(50);
    try original.recordValidatorSlashing(50, 2, null);
    try std.testing.expectEqual(@as(?Slot, 42), cloned.latest_block_slot);
    try std.testing.expect(!cloned.isSlashed(2));

    // Resizing and freeing the clone must use its own allocator, not the original's.
    try cloned.recordValidatorSlashing(42, 128, null);
    try std.testing.expect(cloned.isSlashed(128));
    try std.testing.expect(!original.isSlashed(128));
}

test "SlashingsCache recordValidatorSlashing requires initialization and grows capacity" {
    const allocator = std.testing.allocator;
    var cache = try SlashingsCache.initEmpty(allocator);
    defer cache.deinit();

    try std.testing.expectError(error.SlashingsCacheUninitialized, cache.recordValidatorSlashing(10, 5, null));

    cache.updateLatestBlockSlot(10);
    try cache.recordValidatorSlashing(10, 5, null);
    try std.testing.expect(cache.isSlashed(5));
    try std.testing.expectError(error.SlashingsCacheUninitialized, cache.recordValidatorSlashing(11, 6, null));

    try cache.recordValidatorSlashing(10, 1000, null);
    try std.testing.expect(cache.isSlashed(1000));
    try std.testing.expect(!cache.isSlashed(999));
}
