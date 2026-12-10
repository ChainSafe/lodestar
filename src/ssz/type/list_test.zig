//! Tests for `list.zig`.

const std = @import("std");
const DoubleFreeDetectAllocator = @import("testing_allocators").DoubleFreeDetectAllocator;
const ByteListType = @import("byte_list.zig").ByteListType;
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const BoolType = @import("bool.zig").BoolType;
const UintType = @import("uint.zig").UintType;
const ByteVectorType = @import("byte_vector.zig").ByteVectorType;
const FixedContainerType = @import("container.zig").FixedContainerType;
const VariableContainerType = @import("container.zig").VariableContainerType;
const TypeTestCase = @import("test_utils.zig").TypeTestCase;
const FixedListType = @import("list.zig").FixedListType;
const VariableListType = @import("list.zig").VariableListType;
const BitListType = @import("bit_list.zig").BitListType;
const mixInLength = @import("hashing").mixInLength;

const PoolExhaustionCheckpoint = FixedContainerType(struct {
    epoch: UintType(64),
    root: ByteVectorType(32),
});

test "FixedListType - canonical boolean tree deserialization" {
    const allocator = std.testing.allocator;
    const byte_count = @as(usize, pmt.ChunkedLeaf.K) * 32 + 1;

    inline for (.{ false, true }) |chunked_leaf| {
        const List = FixedListType(BoolType(), byte_count, .{ .chunked_leaf = chunked_leaf });
        var pool = try Node.Pool.init(.{
            .page_allocator = allocator,
            .allocator = allocator,
            .pool_size = 1024,
        });
        defer pool.deinit();

        var data: [byte_count]u8 = undefined;
        for (&data, 0..) |*byte, i| byte.* = @intCast(i % 2);

        const node = try List.tree.fromBytes(&pool, &data);
        defer pool.unref(node);
        const root = node.getRoot(&pool).*;

        var value = List.default_value;
        defer List.value.deinit(allocator, &value);
        try List.tree.toValue(allocator, node, &pool, &value);
        try std.testing.expectEqual(byte_count, value.items.len);
        for (value.items, 0..) |item, i| try std.testing.expectEqual(i % 2 == 1, item);

        var serialized: [byte_count]u8 = undefined;
        const written = try List.tree.toBytes(node, &pool, &serialized);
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
                    List.tree.fromBytes(&pool, &data),
                );
                try std.testing.expectEqual(nodes_in_use, pool.getNodesInUse());
                try std.testing.expectEqual(next_free_node, pool.next_free_node);
                try std.testing.expectEqualSlices(u8, &root, node.getRoot(&pool));
            }
        }
    }
}

test "list hashes match tree roots across batch boundaries" {
    const allocator = std.testing.allocator;
    inline for (.{ UintType(64), BoolType(), PoolExhaustionCheckpoint }) |Element| {
        const List = FixedListType(Element, 4096, .{});
        for ([_]usize{ 0, 1, 3, 63, 64, 65, 127, 128, 129, 513 }) |len| {
            var value = List.default_value;
            defer List.value.deinit(allocator, &value);
            try value.resize(allocator, len);
            for (value.items, 0..) |*item, i| {
                item.* = switch (Element.kind) {
                    .uint => @intCast(i + 1),
                    .bool => i % 2 == 0,
                    .container => .{ .epoch = @intCast(i + 1), .root = @splat(@intCast(i % 256)) },
                    else => unreachable,
                };
            }
            var pool = try Node.Pool.init(.{
                .page_allocator = allocator,
                .allocator = allocator,
                .pool_size = 4096,
            });
            defer pool.deinit();
            const node = try List.tree.fromValue(&pool, &value);
            defer pool.unref(node);
            const expected = node.getRoot(&pool).*;
            const bytes = try allocator.alloc(u8, List.value.serializedSize(&value));
            defer allocator.free(bytes);
            _ = List.value.toBytes(&value, bytes);

            var actual: [32]u8 = undefined;
            try List.value.hashTreeRoot(&value, &actual);
            try std.testing.expectEqualSlices(u8, &expected, &actual);
            try List.bytes.hashTreeRoot(bytes, &actual);
            try std.testing.expectEqualSlices(u8, &expected, &actual);
        }
    }
}

test "nested list hashing streams variable element roots" {
    const allocator = std.testing.allocator;
    const Element = FixedListType(UintType(64), 8, .{});
    const List = VariableListType(Element, 256);
    var value = List.default_value;
    defer List.value.deinit(allocator, &value);
    try value.appendNTimes(allocator, Element.default_value, 129);
    for (value.items, 0..) |*item, i| {
        try item.appendNTimes(allocator, @as(u64, @intCast(i + 1)), i % 9);
    }
    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 2048,
    });
    defer pool.deinit();
    const node = try List.tree.fromValue(&pool, &value);
    defer pool.unref(node);
    const expected = node.getRoot(&pool).*;
    const bytes = try allocator.alloc(u8, List.value.serializedSize(&value));
    defer allocator.free(bytes);
    _ = List.value.toBytes(&value, bytes);

    var actual: [32]u8 = undefined;
    try List.value.hashTreeRoot(&value, &actual);
    try std.testing.expectEqualSlices(u8, &expected, &actual);
    try List.bytes.hashTreeRoot(bytes, &actual);
    try std.testing.expectEqualSlices(u8, &expected, &actual);
    std.mem.writeInt(u32, bytes[4..8], 0, .little);
    try std.testing.expectError(error.offsetNotIncreasing, List.bytes.hashTreeRoot(bytes, &actual));
}

test "list hashing rejects values beyond the declared limit" {
    inline for (.{ FixedListType(UintType(64), 2, .{}), VariableListType(ByteListType(8), 2) }) |List| {
        var items: [3]List.Element.Type = @splat(List.Element.default_value);
        var value: List.Type = .empty;
        value.items = &items;
        value.capacity = items.len;
        var out: [32]u8 = undefined;
        try std.testing.expectError(error.gtLimit, List.value.hashTreeRoot(&value, &out));
    }
}

test "memory_safety: fixed list tree reads allocate only fresh output" {
    const allocator = std.testing.allocator;
    inline for (.{ UintType(64), BoolType(), PoolExhaustionCheckpoint }) |Element| {
        inline for (.{ false, true }) |chunked| {
            if (!chunked or Element.kind != .container) {
                const List = FixedListType(Element, pmt.ChunkedLeaf.K * 64, .{ .chunked_leaf = chunked });
                var failing = std.testing.FailingAllocator.init(allocator, .{});
                var pool = try Node.Pool.init(.{
                    .page_allocator = allocator,
                    .allocator = failing.allocator(),
                    .pool_size = 16384,
                });
                defer pool.deinit();

                inline for (.{ 0, 1, 31, 32, 33, pmt.ChunkedLeaf.K * 32 + 1 }) |len| {
                    var value = List.default_value;
                    defer List.value.deinit(allocator, &value);
                    try value.resize(allocator, len);
                    for (value.items, 0..) |*item, i| {
                        item.* = switch (Element.kind) {
                            .uint => @intCast(i + 1),
                            .bool => i % 2 == 0,
                            .container => .{ .epoch = @intCast(i + 1), .root = @splat(@intCast(i % 256)) },
                            else => unreachable,
                        };
                    }
                    const node = try List.tree.fromValue(&pool, &value);
                    defer pool.unref(node);
                    const before = node.getRoot(&pool).*;
                    const zero = try List.tree.zeros(&pool, len);
                    defer pool.unref(zero);

                    for ([_]Node.Id{ node, zero }, 0..) |input, input_index| {
                        var out = List.default_value;
                        defer List.value.deinit(failing.allocator(), &out);
                        failing.fail_index = failing.alloc_index + @intFromBool(len != 0);
                        failing.resize_fail_index = failing.resize_index;
                        defer {
                            failing.fail_index = std.math.maxInt(usize);
                            failing.resize_fail_index = std.math.maxInt(usize);
                        }

                        try List.tree.toValue(failing.allocator(), input, &pool, &out);
                        try std.testing.expectEqual(@as(usize, len), out.items.len);
                        if (input_index == 0) {
                            try std.testing.expect(List.value.equals(&value, &out));
                            try std.testing.expectEqualSlices(u8, &before, node.getRoot(&pool));
                        } else {
                            for (out.items) |item| {
                                try std.testing.expect(Element.value.equals(&Element.default_value, &item));
                            }
                        }
                        try std.testing.expect(!failing.has_induced_failure);
                    }
                }
            }
        }
    }
}

test "memory_safety: variable list tree reads allocate only materialized values" {
    const allocator = std.testing.allocator;
    const Element = ByteListType(8);
    const List = VariableListType(Element, 8);
    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 64,
    });
    defer pool.deinit();
    var value = List.default_value;
    defer List.value.deinit(allocator, &value);
    try value.appendNTimes(allocator, Element.default_value, 3);
    const node = try List.tree.fromValue(&pool, &value);
    defer pool.unref(node);

    var failing = std.testing.FailingAllocator.init(allocator, .{});
    var out = List.default_value;
    defer List.value.deinit(failing.allocator(), &out);
    // The output buffer is the only allocation: empty elements own no memory.
    failing.fail_index = failing.alloc_index + 1;
    failing.resize_fail_index = failing.resize_index;

    try List.tree.toValue(failing.allocator(), node, &pool, &out);
    try std.testing.expect(List.value.equals(&value, &out));
    try std.testing.expect(!failing.has_induced_failure);
}

test "memory_safety: variable list tree reads leave partial values deinit-safe" {
    const allocator = std.testing.allocator;
    const Element = ByteListType(8);
    const List = VariableListType(Element, 8);
    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 64,
    });
    defer pool.deinit();
    var value = List.default_value;
    defer List.value.deinit(allocator, &value);
    try value.appendNTimes(allocator, Element.default_value, 3);
    for (value.items, 0..) |*item, i| try item.append(allocator, @intCast(i + 1));
    const node = try List.tree.fromValue(&pool, &value);
    defer pool.unref(node);
    const before = node.getRoot(&pool).*;

    try std.testing.checkAllAllocationFailures(allocator, struct {
        fn run(failing: std.mem.Allocator, source: Node.Id, source_pool: *Node.Pool, expected: *const List.Type) !void {
            var out = List.default_value;
            defer List.value.deinit(failing, &out);
            try List.tree.toValue(failing, source, source_pool, &out);
            try std.testing.expect(List.value.equals(expected, &out));
        }
    }.run, .{ node, &pool, &value });
    try std.testing.expectEqualSlices(u8, &before, node.getRoot(&pool));
}

test "ListType - clone, equals, default_root, and tree.zeros" {
    const allocator = std.testing.allocator;

    const Checkpoint = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
    });
    const CheckpointList = FixedListType(Checkpoint, 8, .{});
    var list: CheckpointList.Type = CheckpointList.default_value;
    defer CheckpointList.value.deinit(allocator, &list);
    const cp: Checkpoint.Type = .{ .epoch = 41, .root = @as([32]u8, @splat(1)) };
    try list.append(allocator, cp);

    var cloned: CheckpointList.Type = CheckpointList.default_value;
    defer cloned.deinit(allocator);
    try CheckpointList.value.clone(allocator, &list, &cloned);
    try std.testing.expect(&list != &cloned);
    try std.testing.expect(CheckpointList.value.equals(&list, &cloned));
    try cloned.append(allocator, cp);
    try std.testing.expect(!CheckpointList.value.equals(&list, &cloned));

    const CheckpointHex = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
        root_hex: ByteVectorType(64),
    });
    const CheckpointHexList = FixedListType(CheckpointHex, 8, .{});
    var list_hex: CheckpointHexList.Type = CheckpointHexList.default_value;
    defer list_hex.deinit(allocator);
    try CheckpointList.value.cloneInto(CheckpointHexList, allocator, &list, &list_hex);
    try std.testing.expectEqual(@as(usize, 1), list_hex.items.len);
    try std.testing.expectEqual(cp.epoch, list_hex.items[0].epoch);
    try std.testing.expectEqualSlices(u8, &cp.root, &list_hex.items[0].root);

    const FieldA = FixedListType(UintType(8), 32, .{});
    const Foo = VariableContainerType(struct { a: FieldA });
    const ListFoo = VariableListType(Foo, 8);
    var vlist = ListFoo.default_value;
    defer ListFoo.value.deinit(allocator, &vlist);
    var fielda = FieldA.default_value;
    try fielda.append(allocator, 100);
    try vlist.append(allocator, .{ .a = fielda });

    var vcloned: ListFoo.Type = ListFoo.default_value;
    defer ListFoo.value.deinit(allocator, &vcloned);
    try ListFoo.value.clone(allocator, &vlist, &vcloned);
    try std.testing.expect(&vlist != &vcloned);
    try std.testing.expect(ListFoo.value.equals(&vlist, &vcloned));

    const Bar = VariableContainerType(struct { a: FieldA, b: UintType(8) });
    const ListBar = VariableListType(Bar, 8);
    var list_bar: ListBar.Type = ListBar.default_value;
    defer ListBar.value.deinit(allocator, &list_bar);
    try ListFoo.value.cloneInto(ListBar, allocator, &vlist, &list_bar);
    try std.testing.expectEqual(@as(usize, 1), list_bar.items.len);
    try std.testing.expect(FieldA.value.equals(&list_bar.items[0].a, &fielda));

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    const ListU16 = FixedListType(UintType(16), 8, .{});
    const ListU32 = FixedListType(UintType(32), 16, .{});
    const ListListU32 = VariableListType(ListU32, 16);

    inline for (.{ ListU32, ListListU32 }) |LT| {
        var expected_root: [32]u8 = undefined;
        try LT.value.hashTreeRoot(&LT.default_value, &expected_root);
        try std.testing.expectEqualSlices(u8, &expected_root, &LT.default_root);
        const node = try LT.tree.default(&pool);
        defer pool.unref(node);
        try std.testing.expectEqualSlices(u8, &expected_root, node.getRoot(&pool));
    }

    inline for (.{ ListU16, ListListU32 }) |LT| {
        for (0..LT.limit) |len| {
            const tree_node = try LT.tree.zeros(&pool, len);
            defer pool.unref(tree_node);

            var value = LT.default_value;
            defer LT.value.deinit(allocator, &value);
            try value.resize(allocator, len);
            @memset(value.items, LT.Element.default_value);

            var expected_root: [32]u8 = undefined;
            try LT.value.hashTreeRoot(&value, &expected_root);
            try std.testing.expectEqualSlices(u8, &expected_root, tree_node.getRoot(&pool));
        }
    }
}

test "ListType - basic, composite, and variable value, JSON, and tree roundtrip" {
    const allocator = std.testing.allocator;
    const typeTest = @import("test_utils.zig").typeTest;

    const u8_cases = [_]TypeTestCase{
        .{ .id = "u8 empty", .serializedHex = "0x", .json = "[]", .rootHex = "0x28ba1834a3a7b657460ce79fa3a1d909ab8828fd557659d4d0554a9bdbc0ec30" },
        .{
            .id = "u8 4 values",
            .serializedHex = "0x01020304",
            .json =
            \\["1","2","3","4"]
            ,
            .rootHex = "0xbac511d1f641d6b8823200bb4b3cced3bd4720701f18571dff35a5d2a40190fa",
        },
    };
    for (&u8_cases) |*tc| try typeTest(FixedListType(UintType(8), 128, .{})).run(allocator, tc);

    const u64_cases = [_]TypeTestCase{
        .{ .id = "u64 empty", .serializedHex = "0x", .json = "[]", .rootHex = "0x52e2647abc3d0c9d3be0387f3f0d925422c7a4e98cf4489066f0f43281a899f3" },
        .{
            .id = "u64 4 values",
            .serializedHex = "0xa086010000000000400d030000000000e093040000000000801a060000000000",
            .json =
            \\["100000","200000","300000","400000"]
            ,
            .rootHex = "0xd1daef215502b7746e5ff3e8833e399cb249ab3f81d824be60e174ff5633c1bf",
        },
        .{
            .id = "u64 8 values",
            .serializedHex = "0xa086010000000000400d030000000000e093040000000000801a060000000000a086010000000000400d030000000000e093040000000000801a060000000000",
            .json =
            \\["100000","200000","300000","400000","100000","200000","300000","400000"]
            ,
            .rootHex = "0xb55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1",
        },
    };
    for (&u64_cases) |*tc| try typeTest(FixedListType(UintType(64), 128, .{})).run(allocator, tc);

    const root_cases = [_]TypeTestCase{
        .{ .id = "roots empty", .serializedHex = "0x", .json = "[]", .rootHex = "0x96559674a79656e540871e1f39c9b91e152aa8cddb71493e754827c4cc809d57" },
        .{
            .id = "2 roots",
            .serializedHex = "0xddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            .json =
            \\["0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]
            ,
            .rootHex = "0x0cb947377e177f774719ead8d210af9c6461f41baf5b4082f86a3911454831b8",
        },
    };
    for (&root_cases) |*tc| try typeTest(FixedListType(ByteVectorType(32), 128, .{})).run(allocator, tc);

    const Container = FixedContainerType(struct { a: UintType(64), b: UintType(64) });
    const container_cases = [_]TypeTestCase{
        .{ .id = "containers empty", .serializedHex = "0x", .json = "[]", .rootHex = "0x96559674a79656e540871e1f39c9b91e152aa8cddb71493e754827c4cc809d57" },
        .{
            .id = "2 containers",
            .serializedHex = "0x0000000000000000000000000000000040e2010000000000f1fb090000000000",
            .json =
            \\[{"a":"0","b":"0"},{"a":"123456","b":"654321"}]
            ,
            .rootHex = "0x8ff94c10d39ffa84aa937e2a077239c2742cb425a2a161744a3e9876eb3c7210",
        },
    };
    for (&container_cases) |*tc| try typeTest(FixedListType(Container, 128, .{})).run(allocator, tc);

    const var_cases = [_]TypeTestCase{
        .{ .id = "empty", .serializedHex = "0x", .json = "[]", .rootHex = "0x7a0501f5957bdf9cb3a8ff4966f02265f968658b7a9c62642cba1165e86642f5" },
        .{
            .id = "2 full values",
            .serializedHex = "0x080000000c0000000100020003000400",
            .json =
            \\[["1","2"],["3","4"]]
            ,
            .rootHex = "0x58140d48f9c24545c1e3a50f1ebcca85fd40433c9859c0ac34342fc8e0a800b8",
        },
        .{
            .id = "2 empty values",
            .serializedHex = "0x0800000008000000",
            .json = "[[],[]]",
            .rootHex = "0xe839a22714bda05923b611d07be93b4d707027d29fd9eef7aa864ed587e462ec",
        },
    };
    for (&var_cases) |*tc| try typeTest(VariableListType(FixedListType(UintType(16), 2, .{}), 2)).run(allocator, tc);
}

test "FixedListType opts.chunked_leaf=true: value, tree, and bytes roundtrip" {
    const allocator = std.testing.allocator;
    const ChunkedLeaf = pmt.ChunkedLeaf;
    const ListT = FixedListType(UintType(64), 1 << 20, .{ .chunked_leaf = true });
    const ListLeafT = FixedListType(UintType(64), 1 << 20, .{});

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 4096 });
    defer pool.deinit();

    for ([_]usize{ 2 * @as(usize, ChunkedLeaf.K) * 4 + 7, 2 * @as(usize, ChunkedLeaf.K) * 4 }) |item_count| {
        var src = ListT.Type.empty;
        defer src.deinit(allocator);
        try src.ensureTotalCapacity(allocator, item_count);
        for (0..item_count) |i| try src.append(allocator, @as(u64, @intCast(i * 31 + 1)));

        const tree_id = try ListT.tree.fromValue(&pool, &src);
        defer pool.unref(tree_id);

        var dst = ListT.Type.empty;
        defer dst.deinit(allocator);
        try ListT.tree.toValue(allocator, tree_id, &pool, &dst);
        try std.testing.expectEqualSlices(u64, src.items, dst.items);

        const leaf_tree_id = try ListLeafT.tree.fromValue(&pool, &src);
        defer pool.unref(leaf_tree_id);
        try std.testing.expectEqualSlices(u8, leaf_tree_id.getRoot(&pool), tree_id.getRoot(&pool));

        const buf = try allocator.alloc(u8, item_count * @sizeOf(u64));
        defer allocator.free(buf);
        try std.testing.expectEqual(item_count * @sizeOf(u64), try ListT.tree.toBytes(tree_id, &pool, buf));

        const round_id = try ListT.tree.fromBytes(&pool, buf);
        defer pool.unref(round_id);
        try std.testing.expectEqualSlices(u8, tree_id.getRoot(&pool), round_id.getRoot(&pool));
    }
}

test "FixedListType chunked serialization needs no scratch allocation" {
    const allocator = std.testing.allocator;
    const items_per_chunked_leaf = @as(usize, pmt.ChunkedLeaf.K) * 4;

    inline for (.{ items_per_chunked_leaf, 4 * items_per_chunked_leaf }) |limit| {
        const List = FixedListType(UintType(64), limit, .{ .chunked_leaf = true });
        const lengths = [_]usize{
            0,
            1,
            3,
            4,
            5,
            items_per_chunked_leaf - 1,
            items_per_chunked_leaf,
            items_per_chunked_leaf + 1,
            2 * items_per_chunked_leaf + 7,
            limit,
        };
        for (lengths) |len| {
            if (len > limit) continue;

            var failing = std.testing.FailingAllocator.init(allocator, .{});
            var pool = try Node.Pool.init(.{
                .page_allocator = failing.allocator(),
                .allocator = failing.allocator(),
                .pool_size = 64,
            });
            defer pool.deinit();

            var value = List.default_value;
            defer List.value.deinit(allocator, &value);
            try value.resize(allocator, len);
            for (value.items, 0..) |*item, i| item.* = @as(u64, @intCast(i + 1)) * 0x01020304050607;

            const root = try List.tree.fromValue(&pool, &value);
            defer pool.unref(root);
            const zero_root = try List.tree.zeros(&pool, len);
            defer pool.unref(zero_root);

            const expected = try allocator.alloc(u8, List.value.serializedSize(&value));
            defer allocator.free(expected);
            _ = List.value.toBytes(&value, expected);

            const out = try allocator.alloc(u8, expected.len + 8);
            defer allocator.free(out);

            failing.fail_index = failing.alloc_index;
            failing.resize_fail_index = failing.resize_index;
            @memset(out, 0xaa);
            try std.testing.expectEqual(
                expected.len,
                try List.tree.toBytes(root, &pool, out),
            );
            try std.testing.expectEqualSlices(u8, expected, out[0..expected.len]);
            try std.testing.expect(std.mem.allEqual(u8, out[expected.len..], 0xaa));

            @memset(expected, 0);
            @memset(out, 0xaa);
            try std.testing.expectEqual(
                expected.len,
                try List.tree.toBytes(zero_root, &pool, out),
            );
            try std.testing.expectEqualSlices(u8, expected, out[0..expected.len]);
            try std.testing.expect(std.mem.allEqual(u8, out[expected.len..], 0xaa));
            try std.testing.expect(!failing.has_induced_failure);
        }
    }
}

test "FixedListType chunked serialization preserves mixed zero subtrees without allocating" {
    const allocator = std.testing.allocator;
    const bytes_per_chunked_leaf = @as(usize, pmt.ChunkedLeaf.K) * 32;
    const List = FixedListType(UintType(8), 4 * bytes_per_chunked_leaf, .{ .chunked_leaf = true });
    var failing = std.testing.FailingAllocator.init(allocator, .{});
    var pool = try Node.Pool.init(.{
        .page_allocator = failing.allocator(),
        .allocator = failing.allocator(),
        .pool_size = 64,
    });
    defer pool.deinit();

    var expected: [2 * bytes_per_chunked_leaf + 7]u8 = undefined;
    for (&expected, 0..) |*byte, i| byte.* = @truncate(i + 1);
    @memset(expected[bytes_per_chunked_leaf..][0..bytes_per_chunked_leaf], 0);

    const root = try List.tree.fromBytes(&pool, &expected);
    defer pool.unref(root);
    const mixed_root = try root.setNodeAtDepth(
        &pool,
        List.chunk_depth + 1 - pmt.ChunkedLeaf.k_log2,
        1,
        @fromBackingInt(pmt.ChunkedLeaf.k_log2),
    );
    defer pool.unref(mixed_root);

    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;
    var out: [expected.len + 8]u8 = @splat(0xaa);
    try std.testing.expectEqual(
        expected.len,
        try List.tree.toBytes(mixed_root, &pool, &out),
    );
    try std.testing.expectEqualSlices(u8, &expected, out[0..expected.len]);
    try std.testing.expect(std.mem.allEqual(u8, out[expected.len..], 0xaa));
    try std.testing.expect(!failing.has_induced_failure);
}

test "memory_safety: VariableList clone should keep destination deinit-safe on allocation failure" {
    const Bytes = ByteListType(8);
    const ListType = VariableListType(Bytes, 2);

    var source = ListType.default_value;
    defer ListType.value.deinit(std.testing.allocator, &source);
    try source.append(std.testing.allocator, Bytes.default_value);
    try source.items[0].append(std.testing.allocator, 1);
    try source.append(std.testing.allocator, Bytes.default_value);
    try source.items[1].append(std.testing.allocator, 2);

    var backing = DoubleFreeDetectAllocator.init(std.testing.allocator, std.math.maxInt(usize));
    defer backing.deinit();

    try std.testing.checkAllAllocationFailures(backing.allocator(), struct {
        fn run(allocator: std.mem.Allocator, input: *const ListType.Type) !void {
            var cloned = ListType.default_value;
            defer ListType.value.deinit(allocator, &cloned);
            try ListType.value.clone(allocator, input, &cloned);
            try std.testing.expect(ListType.value.equals(input, &cloned));
        }
    }.run, .{&source});
    try std.testing.expect(!backing.double_free);
    try std.testing.expectEqual(@as(usize, 0), backing.live.count());
}

test "memory_safety: VariableList bytes.toValue leaves out deinit-safe on malformed input" {
    const List = VariableListType(ByteListType(2), 4);
    const cases = .{
        // Offset 8 declares two elements, so `out` is resized before offset 4 moves backward.
        .{ &[_]u8{ 8, 0, 0, 0, 4, 0, 0, 0 }, error.offsetNotIncreasing },
        // Element 0 decodes into an allocation; element 1 holds three bytes, over its limit of two.
        .{ &[_]u8{ 8, 0, 0, 0, 9, 0, 0, 0, 1, 2, 3, 4 }, error.invalidLength },
    };
    inline for (cases) |case| {
        var out = List.default_value;
        defer List.value.deinit(std.testing.allocator, &out);
        try std.testing.expectError(
            case[1],
            List.bytes.toValue(std.testing.allocator, case[0], &out),
        );
    }
}

test "memory_safety: VariableList bytes.toValue leaves out deinit-safe on OOM" {
    const List = VariableListType(ByteListType(2), 4);
    const serialized = [_]u8{ 8, 0, 0, 0, 9, 0, 0, 0, 1, 2, 3 };

    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator, bytes: []const u8) !void {
            var out = List.default_value;
            defer List.value.deinit(allocator, &out);
            try List.bytes.toValue(allocator, bytes, &out);
            try std.testing.expectEqualSlices(u8, &.{1}, out.items[0].items);
            try std.testing.expectEqualSlices(u8, &.{ 2, 3 }, out.items[1].items);
        }
    }.run, .{&serialized});
}

test "memory_safety: TreeView composite list fromValue - pool exhaustion leaves no orphan nodes" {
    const ListType = FixedListType(PoolExhaustionCheckpoint, 16, .{});

    var list: ListType.Type = .empty;
    defer list.deinit(std.testing.allocator);
    for (0..6) |i| try list.append(std.testing.allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

    var saw_exhaustion = false;
    // Adding one slot per attempt moves the failure through element construction and then the
    // list parents.
    for (0..64) |pool_size| {
        var pool = try Node.Pool.init(.{
            .page_allocator = std.testing.allocator,
            .allocator = std.testing.allocator,
            .pool_size = @intCast(pool_size),
        });
        defer pool.deinit();

        const baseline = pool.getNodesInUse();
        const root = ListType.tree.fromValue(&pool, &list) catch |err| switch (err) {
            error.PoolExhausted => {
                saw_exhaustion = true;
                try std.testing.expectEqual(baseline, pool.getNodesInUse());
                continue;
            },
            else => return err,
        };
        pool.unref(root);
        try std.testing.expectEqual(baseline, pool.getNodesInUse());
        try std.testing.expect(saw_exhaustion);
        return;
    }
    return error.TestUnexpectedResult;
}

test "memory_safety: composite list tree.fromBytes - pool exhaustion leaves no orphan nodes" {
    const ListType = FixedListType(PoolExhaustionCheckpoint, 16, .{});

    var list: ListType.Type = .empty;
    defer list.deinit(std.testing.allocator);
    for (0..6) |i| try list.append(std.testing.allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

    const bytes = try std.testing.allocator.alloc(u8, ListType.value.serializedSize(&list));
    defer std.testing.allocator.free(bytes);
    _ = ListType.value.toBytes(&list, bytes);

    var saw_exhaustion = false;
    // Adding one slot per attempt moves the failure through element parsing and then the list
    // parents.
    for (0..64) |pool_size| {
        var pool = try Node.Pool.init(.{
            .page_allocator = std.testing.allocator,
            .allocator = std.testing.allocator,
            .pool_size = @intCast(pool_size),
        });
        defer pool.deinit();

        const baseline = pool.getNodesInUse();
        const root = ListType.tree.fromBytes(&pool, bytes) catch |err| switch (err) {
            error.PoolExhausted => {
                saw_exhaustion = true;
                try std.testing.expectEqual(baseline, pool.getNodesInUse());
                continue;
            },
            else => return err,
        };
        pool.unref(root);
        try std.testing.expectEqual(baseline, pool.getNodesInUse());
        try std.testing.expect(saw_exhaustion);
        return;
    }
    return error.TestUnexpectedResult;
}

test "memory_safety: composite list tree.fromBytes - malformed input errors without leaking" {
    const ListType = FixedListType(PoolExhaustionCheckpoint, 16, .{});

    var list: ListType.Type = .empty;
    defer list.deinit(std.testing.allocator);
    for (0..6) |i| try list.append(std.testing.allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

    const bytes = try std.testing.allocator.alloc(u8, ListType.value.serializedSize(&list));
    defer std.testing.allocator.free(bytes);
    _ = ListType.value.toBytes(&list, bytes);

    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 512 });
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    // Every truncated prefix must either parse cleanly (a shorter valid list) or error, and
    // never leak pool nodes either way.
    var len: usize = 0;
    while (len <= bytes.len) : (len += 1) {
        const root = ListType.tree.fromBytes(&pool, bytes[0..len]) catch {
            try std.testing.expectEqual(baseline, pool.getNodesInUse());
            continue;
        };
        pool.unref(root);
        try std.testing.expectEqual(baseline, pool.getNodesInUse());
    }
}

test "zero-limit lists hold no element and root at the empty-list root" {
    const allocator = std.testing.allocator;
    // `chunk_count` is 0, so the contents merkleize to one zero chunk before the length mix-in.
    var empty_root: [32]u8 = @splat(0);
    mixInLength(0, &empty_root);

    const Numbers = FixedListType(UintType(64), 0, .{});
    const cases = .{
        .{ Numbers, &[_]u8{}, &[_]u8{ 1, 0, 0, 0, 0, 0, 0, 0 } },
        .{ ByteListType(0), &[_]u8{}, &[_]u8{1} },
        .{ VariableListType(Numbers, 0), &[_]u8{}, &[_]u8{ 4, 0, 0, 0 } },
        .{ BitListType(0), &[_]u8{0b1}, &[_]u8{0b11} },
    };
    var pool = try Node.Pool.init(.{ .allocator = allocator, .page_allocator = allocator, .pool_size = 64 });
    defer pool.deinit();

    inline for (cases) |case| {
        const L = case[0];
        try std.testing.expectEqualSlices(u8, &empty_root, &L.default_root);

        var value = L.default_value;
        defer L.value.deinit(allocator, &value);
        try L.bytes.toValue(allocator, case[1], &value);
        var root: [32]u8 = undefined;
        try L.value.hashTreeRoot(&value, &root);
        try std.testing.expectEqualSlices(u8, &empty_root, &root);

        const node = try L.tree.fromBytes(&pool, case[1]);
        defer pool.unref(node);
        try std.testing.expectEqualSlices(u8, &empty_root, node.getRoot(&pool));

        var one_element = L.default_value;
        defer L.value.deinit(allocator, &one_element);
        try std.testing.expect(std.meta.isError(L.bytes.toValue(allocator, case[2], &one_element)));
        try std.testing.expect(std.meta.isError(L.tree.fromBytes(&pool, case[2])));
    }
}
