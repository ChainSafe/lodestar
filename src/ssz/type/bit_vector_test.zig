//! Tests for `bit_vector.zig`.

const std = @import("std");
const test_utils = @import("test_utils.zig");
const expectEqualRoots = test_utils.expectEqualRoots;
const expectEqualSerialized = test_utils.expectEqualSerialized;
const Node = @import("persistent_merkle_tree").Node;
const TypeTestCase = test_utils.TypeTestCase;
const BitVectorType = @import("bit_vector.zig").BitVectorType;

test "BitVectorType - sanity, clone, equals, and default_root" {
    const length = 44;
    const Bits = BitVectorType(length);
    var b: Bits.Type = Bits.default_value;
    try b.set(0, true);
    try b.set(length - 1, true);

    try std.testing.expectEqual(true, try b.get(0));
    for (1..length - 1) |i| {
        try std.testing.expectEqual(false, try b.get(i));
    }
    try std.testing.expectEqual(true, try b.get(length - 1));

    var b_buf: [Bits.fixed_size]u8 = undefined;
    _ = Bits.serializeIntoBytes(&b, &b_buf);
    var b_decoded = Bits.default_value;
    try Bits.deserializeFromBytes(&b_buf, &b_decoded);
    try std.testing.expect(Bits.equals(&b, &b_decoded));

    var cloned: Bits.Type = undefined;
    try Bits.clone(&b, &cloned);
    try std.testing.expect(&b != &cloned);
    try std.testing.expectEqualSlices(u8, &b.data, &cloned.data);
    try expectEqualRoots(Bits, b, cloned);
    try expectEqualSerialized(Bits, b, cloned);

    try cloned.set(1, true);
    try std.testing.expect(!Bits.equals(&b, &cloned));

    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1024 });
    defer pool.deinit();

    inline for ([_]usize{ 128, 513 }) |bits| {
        const BV = BitVectorType(bits);
        var expected_root: [32]u8 = undefined;
        try BV.hashTreeRoot(&BV.default_value, &expected_root);
        try std.testing.expectEqualSlices(u8, &BV.default_root, &expected_root);
        const node = try BV.tree.default(&pool);
        defer pool.unref(node);
        try std.testing.expectEqualSlices(u8, &BV.default_root, node.getRoot(&pool));
    }
}

test "BitVectorType - value, JSON, and tree roundtrip" {
    const allocator = std.testing.allocator;
    const cases_128 = [_]TypeTestCase{
        .{
            .id = "empty",
            .serializedHex = "0x00000000000000000000000000000001",
            .json =
            \\"0x00000000000000000000000000000001"
            ,
            .rootHex = "0x0000000000000000000000000000000100000000000000000000000000000000",
        },
        .{
            .id = "some value",
            .serializedHex = "0xb55b8592bcac475906631481bbc746bc",
            .json =
            \\"0xb55b8592bcac475906631481bbc746bc"
            ,
            .rootHex = "0xb55b8592bcac475906631481bbc746bc00000000000000000000000000000000",
        },
    };
    const cases_512 = [_]TypeTestCase{
        .{
            .id = "empty",
            .serializedHex = "0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001",
            .json =
            \\"0x00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001"
            ,
            .rootHex = "0x90f4b39548df55ad6187a1d20d731ecee78c545b94afd16f42ef7592d99cd365",
        },
        .{
            .id = "some value",
            .serializedHex = "0xb55b8592bcac475906631481bbc746bccb647cbb184136609574cacb2958b55bb55b8592bcac475906631481bbc746bccb647cbb184136609574cacb2958b55b",
            .json =
            \\"0xb55b8592bcac475906631481bbc746bccb647cbb184136609574cacb2958b55bb55b8592bcac475906631481bbc746bccb647cbb184136609574cacb2958b55b"
            ,
            .rootHex = "0xf5619a9b3c6831a68fdbd1b30b69843c778b9d36ed1ff6831339ba0f723dbea0",
        },
    };

    for (&cases_128) |*tc| try test_utils.typeTest(BitVectorType(128)).run(allocator, tc);
    for (&cases_512) |*tc| try test_utils.typeTest(BitVectorType(512)).run(allocator, tc);
}

test "memory_safety: BitVector tree.deserializeFromBytes should reclaim partial leaves on pool exhaustion" {
    const VectorType = BitVectorType(512);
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

test "memory_safety: BitVector tree.fromValue should reclaim leaves when the pool is exhausted" {
    const VectorType = BitVectorType(512);
    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 2 });
    defer pool.deinit();

    const baseline = pool.getNodesInUse();

    try std.testing.expectError(
        error.PoolExhausted,
        VectorType.tree.fromValue(&pool, &VectorType.default_value),
    );
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}
