//! Tests for `byte_vector.zig`.

const std = @import("std");
const expectEqualRoots = @import("test_utils.zig").expectEqualRoots;
const expectEqualSerialized = @import("test_utils.zig").expectEqualSerialized;
const Node = @import("persistent_merkle_tree").Node;
const ByteVectorType = @import("byte_vector.zig").ByteVectorType;

fn testByteVectorRoundtrip(
    allocator: std.mem.Allocator,
    comptime length: usize,
    value: [length]u8,
    expected_root: [32]u8,
) !void {
    const BV = ByteVectorType(length);

    var serialized: [length]u8 = undefined;
    try std.testing.expectEqual(length, BV.serializeIntoBytes(&value, &serialized));
    try std.testing.expectEqualSlices(u8, &value, &serialized);

    var root: [32]u8 = undefined;
    try BV.hashTreeRoot(&value, &root);
    try std.testing.expectEqualSlices(u8, &expected_root, &root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 64 });
    defer pool.deinit();

    const from_val = try BV.tree.fromValue(&pool, &value);
    try std.testing.expectEqualSlices(u8, &expected_root, from_val.getRoot(&pool));

    var tree_serialized: [length]u8 = undefined;
    _ = try BV.tree.serializeIntoBytes(from_val, &pool, &tree_serialized);
    try std.testing.expectEqualSlices(u8, &serialized, &tree_serialized);

    const from_bytes = try BV.tree.deserializeFromBytes(&pool, &serialized);
    try std.testing.expectEqualSlices(u8, &expected_root, from_bytes.getRoot(&pool));

    var value_from_tree: BV.Type = undefined;
    try BV.tree.toValue(from_bytes, &pool, &value_from_tree);
    try std.testing.expectEqualSlices(u8, &value, &value_from_tree);
}

test "ByteVectorType - clone and default_root" {
    const Bytes = ByteVectorType(44);
    var b = @as([44]u8, @splat(1));
    var cloned: [44]u8 = undefined;
    try Bytes.clone(&b, &cloned);
    try std.testing.expect(&b != &cloned);
    try std.testing.expectEqualSlices(u8, &b, &cloned);
    try expectEqualRoots(Bytes, b, cloned);
    try expectEqualSerialized(Bytes, b, cloned);

    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1024 });
    defer pool.deinit();

    inline for ([_]usize{ 4, 32, 96 }) |len| {
        const BV = ByteVectorType(len);
        var expected_root: [32]u8 = undefined;
        try BV.hashTreeRoot(&BV.default_value, &expected_root);
        try std.testing.expectEqualSlices(u8, &expected_root, &BV.default_root);
        const node = try BV.tree.default(&pool);
        try std.testing.expectEqualSlices(u8, &BV.default_root, node.getRoot(&pool));
    }
}

test "ByteVectorType - value and tree roundtrip across lengths" {
    const allocator = std.testing.allocator;
    const v32 = [_]u8{ 0x0c, 0xb9, 0x47, 0x37, 0x7e, 0x17, 0x7f, 0x77, 0x47, 0x19, 0xea, 0xd8, 0xd2, 0x10, 0xaf, 0x9c, 0x64, 0x61, 0xf4, 0x1b, 0xaf, 0x5b, 0x40, 0x82, 0xf8, 0x6a, 0x39, 0x11, 0x45, 0x48, 0x31, 0xb8 };
    const chunk96 = [_]u8{ 0xb5, 0x5b, 0x85, 0x92, 0xbc, 0xac, 0x47, 0x59, 0x06, 0x63, 0x14, 0x81, 0xbb, 0xc7, 0x46, 0xbc, 0xa7, 0x33, 0x9d, 0x04, 0xab, 0x10, 0x85, 0xe8, 0x48, 0x84, 0xa7, 0x00, 0xc0, 0x3d, 0xe4, 0xb1 };

    const cases = .{
        .{ 4, @as([4]u8, @splat(0x00)), @as([32]u8, @splat(0x00)) },
        .{ 4, [_]u8{ 0x0c, 0xb9, 0x47, 0x37 }, [_]u8{ 0x0c, 0xb9, 0x47, 0x37 } ++ @as([28]u8, @splat(0x00)) },
        .{ 32, @as([32]u8, @splat(0x00)), @as([32]u8, @splat(0x00)) },
        .{ 32, v32, v32 },
        .{ 96, @as([96]u8, @splat(0x00)), [_]u8{ 0xdb, 0x56, 0x11, 0x4e, 0x00, 0xfd, 0xd4, 0xc1, 0xf8, 0x5c, 0x89, 0x2b, 0xf3, 0x5a, 0xc9, 0xa8, 0x92, 0x89, 0xaa, 0xec, 0xb1, 0xeb, 0xd0, 0xa9, 0x6c, 0xde, 0x60, 0x6a, 0x74, 0x8b, 0x5d, 0x71 } },
        .{ 96, chunk96 ++ chunk96 ++ chunk96, [_]u8{ 0x03, 0x2e, 0xec, 0xca, 0x63, 0x7b, 0x67, 0xfd, 0x92, 0x2e, 0x0e, 0x42, 0x1b, 0x4b, 0xe9, 0xc2, 0x29, 0x48, 0x71, 0x9b, 0xa0, 0x2c, 0x6d, 0x03, 0xeb, 0x2c, 0x61, 0xcf, 0xdc, 0x4c, 0xb3, 0xe3 } },
    };

    inline for (cases) |tc| {
        try testByteVectorRoundtrip(allocator, tc[0], tc[1], tc[2]);
    }
}

test "memory_safety: ByteVector tree.deserializeFromBytes should reclaim partial leaves on pool exhaustion" {
    const VectorType = ByteVectorType(64);
    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1 });
    defer pool.deinit();

    const baseline = pool.getNodesInUse();
    const bytes = @as([VectorType.fixed_size]u8, @splat(0));

    try std.testing.expectError(
        error.PoolExhausted,
        VectorType.tree.deserializeFromBytes(&pool, &bytes),
    );
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}

test "memory_safety: ByteVector tree.fromValue should reclaim leaves when the pool is exhausted" {
    const VectorType = ByteVectorType(64);
    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 2 });
    defer pool.deinit();

    const baseline = pool.getNodesInUse();

    try std.testing.expectError(
        error.PoolExhausted,
        VectorType.tree.fromValue(&pool, &VectorType.default_value),
    );
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}
