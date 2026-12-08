const std = @import("std");
const preset = @import("preset").preset;
const Projection = @import("Projection.zig");

const spe = preset.SLOTS_PER_EPOCH;

fn root(n: u8) [32]u8 {
    return @splat(n);
}

/// Blocks at the given slots, each the child of the previous one. A block's target root is the
/// latest block at or before the start of its epoch, as in fork choice.
fn chain(allocator: std.mem.Allocator, slots: []const u64, finalized_slot: u64) !Projection {
    var blocks: [16]Projection.Block = undefined;
    for (slots, 0..) |slot, i| {
        const start = slot - slot % spe;
        var target = root(0);
        var j = i + 1;
        while (j > 0) {
            j -= 1;
            if (slots[j] <= start) {
                target = root(@intCast(j + 1));
                break;
            }
        }
        blocks[i] = .{
            .root = root(@intCast(i + 1)),
            .parent_root = root(@intCast(i)),
            .target_root = target,
            .slot = slot,
        };
    }
    return Projection.init(allocator, blocks[0..slots.len], finalized_slot);
}

test "dependentRoot returns the last block before the epoch start" {
    // Blocks at slots 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5.
    var p = try chain(std.testing.allocator, &.{ 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5 }, 1);
    defer p.deinit();

    // Head at 2 * spe + 5 (epoch 2): current dependent is the last block before slot 2 * spe,
    // which is slot spe + 2 (root 3); previous dependent is the last block before spe (root 2).
    try std.testing.expectEqual(root(3), p.dependentRoot(4, .current).?);
    try std.testing.expectEqual(root(2), p.dependentRoot(4, .previous).?);
    // A block exactly at the epoch start returns its parent.
    try std.testing.expectEqual(root(3), p.dependentRoot(3, .current).?);
    // The genesis special case is left to fork choice.
    try std.testing.expectEqual(null, p.dependentRoot(0, .current));
    try std.testing.expectEqual(null, p.dependentRoot(2, .previous));
}

test "dependentRoot stops at the finalized slot" {
    var p = try chain(std.testing.allocator, &.{ 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5 }, spe + 2);
    defer p.deinit();

    try std.testing.expectEqual(root(3), p.dependentRoot(4, .current).?);
    try std.testing.expectEqual(null, p.dependentRoot(4, .previous));
}

test "shufflingDependentRoot follows the head block epoch" {
    var p = try chain(std.testing.allocator, &.{ 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5 }, 1);
    defer p.deinit();

    try std.testing.expectEqual(p.dependentRoot(4, .previous).?, p.shufflingDependentRoot(4, 2).?);
    try std.testing.expectEqual(p.dependentRoot(4, .current).?, p.shufflingDependentRoot(4, 3).?);
    try std.testing.expectEqual(root(5), p.shufflingDependentRoot(4, 4).?);
    try std.testing.expectEqual(null, p.shufflingDependentRoot(4, 1));
    try std.testing.expectEqual(null, p.find(&root(9)));
}

test "duplicate roots are rejected" {
    const b: Projection.Block = .{ .root = root(1), .parent_root = root(0), .target_root = root(1), .slot = 1 };
    try std.testing.expectError(error.DuplicateRoot, Projection.init(std.testing.allocator, &.{ b, b }, 0));
}
