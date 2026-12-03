//! Tests for `vector.zig`.

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const test_utils = @import("test_utils.zig");
const BoolType = @import("bool.zig").BoolType;
const UintType = @import("uint.zig").UintType;
const ByteVectorType = @import("byte_vector.zig").ByteVectorType;
const FixedContainerType = @import("container.zig").FixedContainerType;
const FixedListType = @import("list.zig").FixedListType;
const VariableContainerType = @import("container.zig").VariableContainerType;
const TypeTestCase = test_utils.TypeTestCase;
const FixedVectorType = @import("vector.zig").FixedVectorType;
const VariableVectorType = @import("vector.zig").VariableVectorType;
const ByteListType = @import("byte_list.zig").ByteListType;

test "FixedVectorType - canonical boolean tree deserialization" {
    const allocator = std.testing.allocator;
    const byte_count = @as(usize, pmt.ChunkedLeaf.K) * 32 + 1;

    inline for (.{ false, true }) |chunked_leaf| {
        const Vector = FixedVectorType(BoolType(), byte_count, .{ .chunked_leaf = chunked_leaf });
        var pool = try Node.Pool.init(.{
            .page_allocator = allocator,
            .allocator = allocator,
            .pool_size = 1024,
        });
        defer pool.deinit();

        var data: [byte_count]u8 = undefined;
        for (&data, 0..) |*byte, i| byte.* = @intCast(i % 2);

        const node = try Vector.tree.deserializeFromBytes(&pool, &data);
        defer pool.unref(node);
        const root = node.getRoot(&pool).*;

        var value: Vector.Type = undefined;
        try Vector.tree.toValue(node, &pool, &value);
        for (value, 0..) |item, i| try std.testing.expectEqual(i % 2 == 1, item);

        var serialized: [byte_count]u8 = undefined;
        const written = try Vector.tree.serializeIntoBytes(node, &pool, &serialized);
        try std.testing.expectEqual(byte_count, written);
        try std.testing.expectEqualSlices(u8, &data, &serialized);

        const nodes_in_use = pool.getNodesInUse();
        const next_free_node = pool.next_free_node;
        for ([_]usize{ 0, 31, 32, byte_count - 2, byte_count - 1 }) |index| {
            const original = data[index];
            defer data[index] = original;
            for ([_]u8{ 2, 0xff }) |invalid| {
                data[index] = invalid;
                try std.testing.expectError(
                    error.invalidBoolean,
                    Vector.tree.deserializeFromBytes(&pool, &data),
                );
                try std.testing.expectEqual(nodes_in_use, pool.getNodesInUse());
                try std.testing.expectEqual(next_free_node, pool.next_free_node);
                try std.testing.expectEqualSlices(u8, &root, node.getRoot(&pool));
            }
        }
    }
}

test "FixedVectorType - clone, equals, and default_root" {
    const Checkpoint = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
    });
    const CheckpointVector = FixedVectorType(Checkpoint, 4, .{});
    var vector: CheckpointVector.Type = CheckpointVector.default_value;
    vector[0].epoch = 42;

    var cloned: CheckpointVector.Type = undefined;
    try CheckpointVector.clone(&vector, &cloned);
    try std.testing.expect(&vector != &cloned);
    try std.testing.expect(CheckpointVector.equals(&vector, &cloned));
    cloned[0].epoch = 43;
    try std.testing.expect(!CheckpointVector.equals(&vector, &cloned));

    const CheckpointHex = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
        root_hex: ByteVectorType(64),
    });
    const CheckpointHexVector = FixedVectorType(CheckpointHex, 4, .{});
    var cloned2: CheckpointHexVector.Type = undefined;
    try CheckpointVector.clone(&vector, &cloned2);
    try std.testing.expectEqual(@as(u8, 42), cloned2[0].epoch);

    const VectorU64 = FixedVectorType(UintType(64), 4, .{});
    var expected_root: [32]u8 = undefined;
    try VectorU64.hashTreeRoot(&VectorU64.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &VectorU64.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1024 });
    defer pool.deinit();
    const node = try VectorU64.tree.default(&pool);
    defer pool.unref(node);
    try std.testing.expectEqualSlices(u8, &expected_root, node.getRoot(&pool));
}

test "VariableVectorType - clone and default_root" {
    const allocator = std.testing.allocator;
    const FieldA = FixedListType(UintType(8), 32, .{});
    const Foo = VariableContainerType(struct { a: FieldA });
    const FooVector = VariableVectorType(Foo, 4);
    var foo_vector: FooVector.Type = FooVector.default_value;
    defer FooVector.deinit(allocator, &foo_vector);
    try foo_vector[0].a.append(allocator, 100);

    var cloned = FooVector.default_value;
    defer FooVector.deinit(allocator, &cloned);
    try FooVector.clone(allocator, &foo_vector, &cloned);
    try std.testing.expect(&foo_vector != &cloned);
    try std.testing.expect(FooVector.equals(&foo_vector, &cloned));
    try std.testing.expectEqualSlices(u8, &.{100}, cloned[0].a.items);

    const Bar = VariableContainerType(struct { a: FieldA, b: UintType(8) });
    const BarVector = VariableVectorType(Bar, 4);
    var cloned2 = BarVector.default_value;
    defer BarVector.deinit(allocator, &cloned2);
    try FooVector.cloneInto(BarVector, allocator, &foo_vector, &cloned2);
    try std.testing.expectEqualSlices(u8, &.{100}, cloned2[0].a.items);

    const ListU64 = FixedListType(UintType(64), 8, .{});
    const VectorList = VariableVectorType(ListU64, 2);
    var expected_root: [32]u8 = undefined;
    try VectorList.hashTreeRoot(&VectorList.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &VectorList.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    const node = try VectorList.tree.default(&pool);
    defer pool.unref(node);
    try std.testing.expectEqualSlices(u8, &expected_root, node.getRoot(&pool));
}

test "VectorType - basic, composite, and variable value, JSON, and tree roundtrip" {
    const allocator = std.testing.allocator;

    const u64_case = TypeTestCase{
        .id = "4 u64 values",
        .serializedHex = "0xa086010000000000400d030000000000e093040000000000801a060000000000",
        .json =
        \\["100000","200000","300000","400000"]
        ,
        .rootHex = "0xa086010000000000400d030000000000e093040000000000801a060000000000",
    };
    try test_utils.typeTest(FixedVectorType(UintType(64), 4, .{})).run(allocator, &u64_case);

    const root_case = TypeTestCase{
        .id = "4 roots",
        .serializedHex = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        .json =
        \\["0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]
        ,
        .rootHex = "0x56019bafbc63461b73e21c6eae0c62e8d5b8e05cb0ac065777dc238fcf9604e6",
    };
    try test_utils.typeTest(FixedVectorType(ByteVectorType(32), 4, .{})).run(allocator, &root_case);

    const Container = FixedContainerType(struct {
        a: UintType(64),
        b: UintType(64),
    });
    const container_cases = [_]TypeTestCase{
        .{
            .id = "4 containers",
            .serializedHex = "0x01000000000000000200000000000000030000000000000004000000000000000500000000000000060000000000000007000000000000000800000000000000",
            .json =
            \\[{"a":"1","b":"2"},{"a":"3","b":"4"},{"a":"5","b":"6"},{"a":"7","b":"8"}]
            ,
            .rootHex = "0x99cb728885028dc2c35af59794139055007536d3ed8efb214db6b8798fcc8480",
        },
        .{
            .id = "4 containers larger",
            .serializedHex = "0x0000000000000000000000000000000040e2010000000000f1fb0900000000004794030000000000f8ad0b00000000004e46050000000000ff5f0d0000000000",
            .json =
            \\[{"a":"0","b":"0"},{"a":"123456","b":"654321"},{"a":"234567","b":"765432"},{"a":"345678","b":"876543"}]
            ,
            .rootHex = "0xb1a797eb50654748ba239010edccea7b46b55bf740730b700684f48b0c478372",
        },
    };
    for (&container_cases) |*tc| try test_utils.typeTest(FixedVectorType(Container, 4, .{})).run(allocator, tc);

    const var_case = TypeTestCase{
        .id = "variable vector [[1,2],[5,6]]",
        .serializedHex = "0x08000000180000000100000000000000020000000000000005000000000000000600000000000000",
        .json =
        \\[["1","2"],["5","6"]]
        ,
        .rootHex = "0x0014c485ce39c8071f69631566b1d1ad51e2b0b5abc3c7a299a6fac1abce9e49",
    };
    try test_utils.typeTest(VariableVectorType(FixedListType(UintType(64), 8, .{}), 2)).run(allocator, &var_case);
}

test "FixedVectorType opts.chunked_leaf=true: value, tree, and bytes roundtrip" {
    const allocator = std.testing.allocator;
    const ChunkedLeaf = pmt.ChunkedLeaf;
    const lengths = .{ 2 * @as(usize, ChunkedLeaf.K) * 4 + 7, 2 * @as(usize, ChunkedLeaf.K) * 4 };

    inline for (lengths) |length| {
        const VecT = FixedVectorType(UintType(64), length, .{ .chunked_leaf = true });
        var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 4096 });
        defer pool.deinit();

        var src: VecT.Type = undefined;
        for (0..length) |i| src[i] = @as(u64, @intCast(i * 31 + 1));

        const tree_id = try VecT.tree.fromValue(&pool, &src);
        defer pool.unref(tree_id);

        var dst: VecT.Type = undefined;
        try VecT.tree.toValue(tree_id, &pool, &dst);
        try std.testing.expectEqualSlices(u64, &src, &dst);

        const VecLeafT = FixedVectorType(UintType(64), length, .{});
        const leaf_tree_id = try VecLeafT.tree.fromValue(&pool, &src);
        defer pool.unref(leaf_tree_id);
        try std.testing.expectEqualSlices(u8, leaf_tree_id.getRoot(&pool), tree_id.getRoot(&pool));

        const buf = try allocator.alloc(u8, length * @sizeOf(u64));
        defer allocator.free(buf);
        try std.testing.expectEqual(length * @sizeOf(u64), try VecT.tree.serializeIntoBytes(tree_id, &pool, buf));

        const round_id = try VecT.tree.deserializeFromBytes(&pool, buf);
        defer pool.unref(round_id);
        try std.testing.expectEqualSlices(u8, tree_id.getRoot(&pool), round_id.getRoot(&pool));
    }
}

test "fixed vector streaming hashes match trees across packed batch boundaries" {
    const allocator = std.testing.allocator;
    inline for (.{ UintType(64), BoolType() }) |Element| {
        const per_chunk = 32 / Element.fixed_size;
        inline for (.{ 1, per_chunk - 1, per_chunk, per_chunk + 1, 63 * per_chunk, 64 * per_chunk, 65 * per_chunk + 1 }) |len| {
            const Vector = FixedVectorType(Element, len, .{});
            var value: Vector.Type = undefined;
            for (&value, 0..) |*item, i| item.* = if (Element.kind == .bool) i % 3 == 0 else @intCast(i * 17);
            var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
            defer pool.deinit();
            const node = try Vector.tree.fromValue(&pool, &value);
            defer pool.unref(node);
            var root: [32]u8 = undefined;
            try Vector.hashTreeRoot(&value, &root);
            try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
            var bytes: [Vector.fixed_size]u8 = undefined;
            _ = Vector.serializeIntoBytes(&value, &bytes);
            try Vector.serialized.hashTreeRoot(&bytes, &root);
            try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
            try std.testing.expectError(error.InvalidSize, Vector.serialized.hashTreeRoot(bytes[0 .. bytes.len - 1], &root));
        }
    }
}

test "fixed composite vector streaming hashes match tree roots" {
    const Element = FixedContainerType(struct { number: UintType(64), root: ByteVectorType(32) });
    const Vector = FixedVectorType(Element, 65, .{});
    var value = Vector.default_value;
    for (&value, 0..) |*item, i| item.* = .{ .number = i, .root = @splat(@intCast(i)) };
    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1024 });
    defer pool.deinit();
    const node = try Vector.tree.fromValue(&pool, &value);
    defer pool.unref(node);
    var root: [32]u8 = undefined;
    try Vector.hashTreeRoot(&value, &root);
    try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
    var bytes: [Vector.fixed_size]u8 = undefined;
    _ = Vector.serializeIntoBytes(&value, &bytes);
    try Vector.serialized.hashTreeRoot(&bytes, &root);
    try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
}

test "variable vector hashes match tree roots across batch boundaries" {
    const allocator = std.testing.allocator;
    const Element = @import("byte_list.zig").ByteListType(33);
    inline for (.{ 1, 63, 64, 65, 129 }) |len| {
        const Vector = VariableVectorType(Element, len);
        var value = Vector.default_value;
        defer Vector.deinit(allocator, &value);
        for (&value, 0..) |*item, i| {
            try item.resize(allocator, i % 34);
            @memset(item.items, @truncate(i));
        }
        var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 2048 });
        defer pool.deinit();
        const node = try Vector.tree.fromValue(&pool, &value);
        defer pool.unref(node);
        const bytes = try allocator.alloc(u8, Vector.serializedSize(&value));
        defer allocator.free(bytes);
        _ = Vector.serializeIntoBytes(&value, bytes);
        var root: [32]u8 = undefined;
        try Vector.hashTreeRoot(&value, &root);
        try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
        try Vector.serialized.hashTreeRoot(bytes, &root);
        try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
        std.mem.writeInt(u32, bytes[0..4], 0, .little);
        try std.testing.expectError(error.zeroOffset, Vector.serialized.hashTreeRoot(bytes, &root));
    }
}

test "memory_safety: VariableVector deserializeFromBytes leaves out deinit-safe on malformed input" {
    const Vector = VariableVectorType(ByteListType(2), 3);
    const cases = .{
        .{ &[_]u8{ 12, 0, 0, 0, 13, 0, 0, 0, 12, 0, 0, 0, 1 }, error.offsetNotIncreasing },
        .{ &[_]u8{ 12, 0, 0, 0, 13, 0, 0, 0, 16, 0, 0, 0, 1, 2, 3, 4 }, error.invalidLength },
    };
    inline for (cases) |case| {
        var out = Vector.default_value;
        defer Vector.deinit(std.testing.allocator, &out);
        try std.testing.expectError(
            case[1],
            Vector.deserializeFromBytes(std.testing.allocator, case[0], &out),
        );
    }
}

test "memory_safety: VariableVector deserializeFromBytes leaves out deinit-safe on OOM" {
    const Vector = VariableVectorType(ByteListType(2), 2);
    const serialized = [_]u8{ 8, 0, 0, 0, 9, 0, 0, 0, 1, 2, 3 };

    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator, bytes: []const u8) !void {
            var out = Vector.default_value;
            defer Vector.deinit(allocator, &out);
            try Vector.deserializeFromBytes(allocator, bytes, &out);
            try std.testing.expectEqualSlices(u8, &.{1}, out[0].items);
            try std.testing.expectEqualSlices(u8, &.{ 2, 3 }, out[1].items);
        }
    }.run, .{&serialized});
}
