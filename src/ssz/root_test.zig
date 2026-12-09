//! Tests for `root.zig`.

const std = @import("std");
const UintType = @import("type/uint.zig").UintType;
const FixedProgressiveListType = @import("type/progressive_list.zig").FixedProgressiveListType;
const ProgressiveBitListType = @import("type/progressive_bit_list.zig").ProgressiveBitListType;
const FixedProgressiveContainerType = @import("type/progressive_container.zig").FixedProgressiveContainerType;
const CompatibleUnionType = @import("type/compatible_union.zig").CompatibleUnionType;
const testing = std.testing;
const ssz = @import("root.zig");
const types = ssz.types;

test "SSZ bit schemas use the standalone packed value types" {
    const bit_array = @import("bit_array");
    const List = ssz.BitListType(17);
    const Vector = ssz.BitVectorType(17);
    const Progressive = ssz.ProgressiveBitListType(.{});

    try testing.expect(List.Type == bit_array.BitList(.{ .limit = 17 }));
    try testing.expect(Vector.Type == bit_array.BitVector(17));
    try testing.expect(Progressive.Type == bit_array.BitList(.{ .limit = bit_array.unlimited }));
    try testing.expect(ssz.isBitListType(List));
    try testing.expect(!ssz.isBitListType(Progressive));
    try testing.expect(ssz.isBitVectorType(Vector));
    try testing.expect(ssz.isProgressiveBitListType(Progressive));
}

test "redundant SSZ helper APIs are not exposed" {
    try testing.expect(!@hasDecl(types, "isProgressiveListType"));
    try testing.expect(!@hasDecl(types, "isCompatibleUnionType"));
    try testing.expect(!@hasDecl(ssz, "Hasher"));
    try testing.expect(!@hasDecl(ssz, "HasherData"));
}

test "memory_safety: progressive tree deserialization uses the standard pool API" {
    const List = FixedProgressiveListType(UintType(64), .{});
    const Bits = ProgressiveBitListType(.{});
    const Container = FixedProgressiveContainerType(struct {
        a: UintType(64),
    }, &.{1});
    const Union = CompatibleUnionType(.{
        .{ 1, UintType(64) },
        .{ 2, UintType(64) },
    });

    inline for (.{ List, Bits, Container, Union }) |ST| {
        try std.testing.expect(@hasDecl(ST.tree, "fromBytes"));
        if (comptime @hasDecl(ST.tree, "fromBytes")) {
            try std.testing.expectEqual(2, @typeInfo(@TypeOf(ST.tree.fromBytes)).@"fn".param_types.len);
        }
    }
}

test "tree views round-trip bytes and values through a common interface" {
    const Byte = UintType(8);
    const Fields = struct { n: Byte };
    const Cell = ssz.FixedContainerType(Fields);
    const encoded = [_]u8{0b101};
    const allocator = testing.allocator;
    var pool = try @import("persistent_merkle_tree").Node.Pool.init(.{ .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    inline for (.{
        ssz.BitListType(8),
        ssz.BitVectorType(8),
        ssz.ProgressiveBitListType(.{}),
        ssz.ByteVectorType(1),
        ssz.FixedVectorType(Cell, 1, .{}),
        ssz.ByteListType(2),
        ssz.FixedListType(Cell, 2, .{}),
        ssz.FixedProgressiveListType(Byte, .{}),
        ssz.FixedProgressiveListType(Cell, .{}),
        Cell,
        ssz.StructContainerType(Fields),
    }) |S| {
        const decoded = try S.TreeView.fromBytes(allocator, &pool, &encoded);
        defer decoded.deinit();
        var value = S.init;
        defer if (comptime !ssz.isFixedType(S)) S.value.deinit(allocator, &value);
        try decoded.toValue(allocator, &value);

        const rebuilt = try S.TreeView.fromValue(allocator, &pool, &value);
        defer rebuilt.deinit();
        try testing.expectEqual(encoded.len, try rebuilt.serializedSize());
        var out: [encoded.len]u8 = undefined;
        try testing.expectEqual(encoded.len, try rebuilt.toBytes(&out));
        try testing.expectEqualSlices(u8, &encoded, &out);

        var expected_root: [32]u8 = undefined;
        try S.bytes.hashTreeRoot(&encoded, &expected_root);
        try testing.expectEqualSlices(u8, &expected_root, try rebuilt.hashTreeRoot());
        var copied_root: [32]u8 = undefined;
        try rebuilt.hashTreeRootInto(&copied_root);
        try testing.expectEqualSlices(u8, &expected_root, &copied_root);
    }
}

test "container getValue materializes pending changes to a BitList field" {
    const Bits = ssz.BitListType(17);
    const Parent = ssz.VariableContainerType(struct { bits: Bits });
    const allocator = testing.allocator;
    var pool = try @import("persistent_merkle_tree").Node.Pool.init(.{ .allocator = allocator, .pool_size = 256 });
    defer pool.deinit();
    const parent = try Parent.TreeView.fromBytes(allocator, &pool, &.{ 4, 0, 0, 0, 0b101 });
    defer parent.deinit();
    const bits = try parent.get("bits");
    try bits.set(1, true);

    var actual = Bits.init;
    defer Bits.value.deinit(allocator, &actual);
    try parent.getValue(allocator, "bits", &actual);
    try testing.expectEqual(2, actual.bit_len);
    try testing.expect(try actual.get(0));
    try testing.expect(try actual.get(1));
}
