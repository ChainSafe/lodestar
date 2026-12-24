const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const io = testing.io;
const xmss = @import("lean_xmss");
const TreeCache = @import("TreeCache.zig");

test "the cache records inclusive bounds and exactly the nodes at heights 10, 18 and 25" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "tree", .{ .read = true });
    defer file.close(io);
    const leaves = try xmss.LeafRange.forKey(11);
    var tree = try xmss.SigningTree.generate(allocator, io, &@splat(1), 11, .none);
    defer tree.deinit(allocator);
    try TreeCache.write(io, file, &tree);

    var bytes: [96]u8 = undefined;
    try testing.expectEqual(bytes.len, try file.readPositionalAll(io, &bytes, 0));
    try testing.expectEqualSlices(u8, "\x00\x00\x00\x00\xff\x07\x00\x00LXMT\x00\x00\x00\x01", bytes[0..16]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(10)), bytes[16..56]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(18)), bytes[56..76]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(25)), bytes[76..96]);
    try testing.expectEqual(leaves, (try TreeCache.readHeader(io, file)).leaves);

    // All three ranges would give the same file length as the valid key.
    for ([_]xmss.LeafRange{
        .{ .first = 1, .last = 2047 },
        .{ .first = 0, .last = 2046 },
        .{ .first = 1023, .last = 1024 },
    }) |invalid| {
        errdefer std.debug.print("range {any}\n", .{invalid});
        var bounds: [8]u8 = undefined;
        std.mem.writeInt(u32, bounds[0..4], invalid.first, .little);
        std.mem.writeInt(u32, bounds[4..8], invalid.last, .little);
        try file.writePositionalAll(io, &bounds, 0);
        try testing.expectError(error.InvalidCache, TreeCache.readHeader(io, file));
        const cache: TreeCache = .{ .io = io, .file = file, .leaves = invalid };
        try testing.expectError(error.InvalidCache, xmss.Subtree.fromCache(&@splat(1), &tree.public_key, 1024, &cache));
    }
    try file.writePositionalAll(io, bytes[0..8], 0);
    for ([_]usize{ 97, 95, 56, 16, 15, 0 }) |len| {
        errdefer std.debug.print("cache length {d}\n", .{len});
        try file.setLength(io, len);
        try testing.expectError(error.InvalidCache, TreeCache.readHeader(io, file));
    }
}

test "a cache read cannot cross into the next level" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "tree", .{ .read = true });
    defer file.close(io);
    var tree = try xmss.SigningTree.generate(allocator, io, &@splat(1), 11, .none);
    defer tree.deinit(allocator);
    try TreeCache.write(io, file, &tree);
    const cache = try TreeCache.readHeader(io, file);

    var nodes: [2]xmss.Hash = undefined;
    try cache.readNodes(10, 1, nodes[0..1]);
    try testing.expectEqual(tree.nodesAtHeight(10)[1], nodes[0]);
    try testing.expectError(error.InvalidCache, cache.readNodes(10, 1, &nodes));
    try testing.expectError(error.InvalidCache, cache.readNodes(18, 1, nodes[0..1]));
    try testing.expectError(error.InvalidCache, cache.readNodes(25, std.math.maxInt(u32), &nodes));
}

test "the disk path matches the in-memory path across partial and full groups" {
    const seed: xmss.Seed = @splat(7);
    const leaves = try xmss.LeafRange.forKey(26);
    const indices = [_]u32{ leaves.first, 0x212_3456, leaves.last };
    const roots = try allocator.alloc(xmss.Hash, leaves.subtreeCount());
    defer allocator.free(roots);
    // Only the three subtrees being prepared need actual WOTS leaves.
    for (roots, 0..) |*root, i| {
        root.* = @splat(0);
        std.mem.writeInt(u32, root[0..4], @intCast(i), .little);
    }
    for (indices) |index| {
        const offset = index >> 10;
        roots[offset] = try xmss.SigningTree.subtreeRoot(&seed, 26, offset);
    }
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, 26, roots);
    defer tree.deinit(allocator);

    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "tree", .{ .read = true });
    defer file.close(io);
    try TreeCache.write(io, file, &tree);
    const cache = try TreeCache.readHeader(io, file);
    try testing.expectEqual(leaves, cache.leaves);
    for (indices) |index| {
        errdefer std.debug.print("leaf {d}\n", .{index});
        const expected = try tree.prepareSubtree(&seed, index);
        const actual = try xmss.Subtree.fromCache(&seed, &tree.public_key, index, &cache);
        try testing.expectEqual(expected.leaves, actual.leaves);
        try testing.expectEqualSlices(xmss.Hash, &expected.nodes.upper_path, &actual.nodes.upper_path);
        const message: xmss.Message = @splat(9);
        const sig = try actual.sign(&seed, index, &message);
        try testing.expect(xmss.verify(&tree.public_key, &message, &sig));
    }
}
