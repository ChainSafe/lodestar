const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const xmss = @import("root.zig");
const hash = @import("hash.zig");

test "cache validation distinguishes a wrong seed from a wrong range for every key size" {
    const seed: xmss.Seed = @splat(3);
    const wrong_seed: xmss.Seed = @splat(4);
    for (0..xmss.tree_height + 1) |b| {
        errdefer std.debug.print("key with 2^{d} leaves\n", .{b});
        const leaves = try xmss.LeafRange.forKey(@intCast(b));
        const key: xmss.PublicKey = .{ .parameter = hash.deriveParameter(&seed, leaves.last), .root = @splat(0) };
        const wrong_range: xmss.LeafRange = if (b == 0) .all else try xmss.LeafRange.forKey(0);
        try xmss.Subtree.validateCacheRange(&seed, &key, leaves);
        try testing.expectError(error.InvalidCache, xmss.Subtree.validateCacheRange(&seed, &key, wrong_range));
        try testing.expectError(error.WrongSeed, xmss.Subtree.validateCacheRange(&wrong_seed, &key, leaves));
    }
}

test "a subtree signs out of order after the signing tree is freed" {
    const seed: xmss.Seed = @splat(5);
    const key, const subtree = blk: {
        var tree = try xmss.SigningTree.generate(allocator, testing.io, &seed, 11, .none);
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
    try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, 1023, &message));
    try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, 2048, &message));
}

test "a key smaller than a subtree signs only the retained leaves" {
    const seed: xmss.Seed = @splat(6);
    var tree = try xmss.SigningTree.generate(allocator, testing.io, &seed, 3, .none);
    defer tree.deinit(allocator);
    try testing.expectError(error.LeafOutOfRange, tree.prepareSubtree(&seed, 8));
    try testing.expectError(error.WrongSeed, tree.prepareSubtree(&@splat(7), 0));

    const message: xmss.Message = @splat(4);
    const subtree = try tree.prepareSubtree(&seed, 7);
    try testing.expectEqual(xmss.LeafRange{ .first = 0, .last = 7 }, subtree.leaves);
    try testing.expectError(error.LeafOutOfRange, subtree.sign(&seed, 8, &message));
    try testing.expectError(error.WrongSeed, subtree.sign(&@splat(7), 0, &message));
    for (0..8) |index| {
        errdefer std.debug.print("leaf {d}\n", .{index});
        const sig = try subtree.sign(&seed, @intCast(index), &message);
        try testing.expect(xmss.verify(&tree.public_key, &message, &sig));
    }
}

test "preparation rejects a mismatched subtree root" {
    const seed: xmss.Seed = @splat(0);
    var root = try xmss.SigningTree.subtreeRoot(&seed, 2, 0);
    root[0] ^= 1;
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, 2, &.{root});
    defer tree.deinit(allocator);
    try testing.expectError(error.SignatureFault, tree.prepareSubtree(&seed, 3));
}
