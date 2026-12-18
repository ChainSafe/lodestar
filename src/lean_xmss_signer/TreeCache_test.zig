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
    const leaves: xmss.LeafRange = .{ .first = 1023, .last = 1024 };
    var tree = try xmss.SigningTree.generatePruned(allocator, io, &@splat(1), leaves, .none);
    defer tree.deinit(allocator);
    try TreeCache.write(io, file, &tree);

    var bytes: [96]u8 = undefined;
    try testing.expectEqual(bytes.len, try file.readPositionalAll(io, &bytes, 0));
    try testing.expectEqualSlices(u8, "\xff\x03\x00\x00\x00\x04\x00\x00LXMT\x00\x00\x00\x01", bytes[0..16]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(10)), bytes[16..56]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(18)), bytes[56..76]);
    try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(tree.nodesAtHeight(25)), bytes[76..96]);
    try testing.expectEqual(leaves, (try TreeCache.readHeader(io, file)).leaves);

    try file.writePositionalAll(io, bytes[4..8], 0);
    try file.writePositionalAll(io, bytes[0..4], 4);
    try testing.expectError(error.InvalidCache, TreeCache.readHeader(io, file));
    try file.writePositionalAll(io, bytes[0..8], 0);
    for ([_]usize{ 97, 95, 56, 16, 15, 0 }) |len| {
        errdefer std.debug.print("cache length {d}\n", .{len});
        try file.setLength(io, len);
        try testing.expectError(error.InvalidCache, TreeCache.readHeader(io, file));
    }
}

test "the disk path matches the in-memory path across partial and full groups" {
    const seed: xmss.Seed = @splat(7);
    const leaves: xmss.LeafRange = .{ .first = 0x7fff_fffe, .last = 0x8200_0001 };
    const indices = [_]u32{ leaves.first, 0x8123_4567, leaves.last };
    const roots = try allocator.alloc(xmss.Hash, try leaves.subtreeCount());
    defer allocator.free(roots);
    // Only the three subtrees being prepared need actual WOTS leaves.
    for (roots, 0..) |*root, i| {
        root.* = @splat(0);
        std.mem.writeInt(u32, root[0..4], @intCast(i), .little);
    }
    for (indices) |index| {
        const offset = (index >> 10) - (leaves.first >> 10);
        roots[offset] = try xmss.SigningTree.subtreeRoot(&seed, leaves, offset);
    }
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, leaves, roots);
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
