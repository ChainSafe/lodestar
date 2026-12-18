const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const xmss = @import("root.zig");

test "a subtree signs out of order after the signing tree is freed" {
    const seed: xmss.Seed = @splat(5);
    const leaves: xmss.LeafRange = .{ .first = 1023, .last = 2048 };
    const key, const subtree = blk: {
        var tree = try xmss.SigningTree.generatePruned(allocator, testing.io, &seed, leaves, .none);
        defer tree.deinit(allocator);
        break :blk .{ tree.public_key, try tree.prepareSubtree(&seed, 1500) };
    };
    try testing.expectEqual(xmss.LeafRange{ .first = 1024, .last = 2047 }, subtree.leaves);
    for ([_]u32{ 1500, 2047, 1024, 1501, 1536, 1535 }, 0..) |index, i| {
        errdefer std.debug.print("leaf {d}\n", .{index});
        const message: xmss.Message = @splat(@intCast(i));
        const sig = try subtree.sign(&seed, index, &message);
        try testing.expectEqual(index, sig.leafIndex());
        try testing.expect(xmss.verify(&key, &message, &sig));
    }
    const message: xmss.Message = @splat(0);
    try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, leaves.first, &message));
    try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, leaves.last, &message));
}

test "partial subtrees keep the key's range for seed derivation" {
    const seed: xmss.Seed = @splat(6);
    const leaves: xmss.LeafRange = .{ .first = 1019, .last = 1030 };
    var tree = try xmss.SigningTree.generatePruned(allocator, testing.io, &seed, leaves, .none);
    defer tree.deinit(allocator);
    try testing.expectError(error.LeafOutOfRange, tree.prepareSubtree(&seed, 1018));
    try testing.expectError(error.WrongSeed, tree.prepareSubtree(&@splat(7), 1024));

    const message: xmss.Message = @splat(4);
    for ([_]xmss.LeafRange{ .{ .first = 1019, .last = 1023 }, .{ .first = 1024, .last = 1030 } }) |range| {
        errdefer std.debug.print("range {any}\n", .{range});
        const subtree = try tree.prepareSubtree(&seed, range.last);
        try testing.expectEqual(range, subtree.leaves);
        var pruned = try xmss.SigningTree.generatePruned(allocator, testing.io, &seed, range, .none);
        defer pruned.deinit(allocator);
        try testing.expect(!std.mem.eql(u8, &tree.public_key.parameter, &pruned.public_key.parameter));
        try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, range.first - 1, &message));
        try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, range.last + 1, &message));
        try testing.expectError(error.WrongSeed, subtree.sign(&@splat(7), range.first, &message));
        for (range.first..range.last + 1) |index| {
            errdefer std.debug.print("leaf {d}\n", .{index});
            const sig = try subtree.sign(&seed, @intCast(index), &message);
            try testing.expect(xmss.verify(&tree.public_key, &message, &sig));
            try testing.expect(!xmss.verify(&pruned.public_key, &message, &sig));
        }
    }
}

test "preparation rejects a mismatched subtree root" {
    const seed: xmss.Seed = @splat(0);
    const leaves: xmss.LeafRange = .{ .first = 2, .last = 4 };
    var root = try xmss.SigningTree.subtreeRoot(&seed, leaves, 0);
    root[0] ^= 1;
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, leaves, &.{root});
    defer tree.deinit(allocator);
    try testing.expectError(error.SignatureFault, tree.prepareSubtree(&seed, 3));
}
