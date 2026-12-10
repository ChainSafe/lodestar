//! Tests for `byte_list.zig`.

const std = @import("std");
const test_utils = @import("test_utils.zig");
const expectEqualRoots = test_utils.expectEqualRoots;
const expectEqualSerializedAlloc = test_utils.expectEqualSerializedAlloc;
const Node = @import("persistent_merkle_tree").Node;
const TypeTestCase = test_utils.TypeTestCase;
const ByteListType = @import("byte_list.zig").ByteListType;

test "ByteListType - clone, default_root, and tree.zeros" {
    const allocator = std.testing.allocator;

    const Bits = ByteListType(44);
    var b = Bits.default_value;
    defer b.deinit(allocator);
    try b.append(allocator, 5);

    var cloned = Bits.default_value;
    defer cloned.deinit(allocator);
    try Bits.value.clone(allocator, &b, &cloned);
    try std.testing.expect(&b != &cloned);
    try std.testing.expectEqualSlices(u8, b.items, cloned.items);
    try expectEqualRoots(Bits, b, cloned);
    try expectEqualSerializedAlloc(Bits, allocator, b, cloned);

    const ByteList256 = ByteListType(256);
    var expected_root: [32]u8 = undefined;
    try ByteList256.value.hashTreeRoot(&ByteList256.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &ByteList256.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    const default_node = try ByteList256.tree.default(&pool);
    defer pool.unref(default_node);
    try std.testing.expectEqualSlices(u8, &expected_root, default_node.getRoot(&pool));

    for (0..ByteList256.limit) |len| {
        const tree_node = try ByteList256.tree.zeros(&pool, len);
        defer pool.unref(tree_node);

        var value = ByteList256.default_value;
        defer ByteList256.value.deinit(allocator, &value);
        try value.resize(allocator, len);
        @memset(value.items, 0);

        var zero_root: [32]u8 = undefined;
        try ByteList256.value.hashTreeRoot(&value, &zero_root);
        try std.testing.expectEqualSlices(u8, &zero_root, tree_node.getRoot(&pool));
    }
}

test "ByteListType" {
    const test_cases = [_]TypeTestCase{
        .{ .id = "empty", .serializedHex = "0x", .json =
        \\"0x"
        , .rootHex = "0xe8e527e84f666163a90ef900e013f56b0a4d020148b2224057b719f351b003a6" },
        .{ .id = "4 bytes zero", .serializedHex = "0x00000000", .json =
        \\"0x00000000"
        , .rootHex = "0xa39babe565305429771fc596a639d6e05b2d0304297986cdd2ef388c1936885e" },
        .{
            .id = "4 bytes some value",
            .serializedHex = "0x0cb94737",
            .json =
            \\"0x0cb94737"
            ,
            .rootHex = "0x2e14da116ecbec4c8d693656fb5b69bb0ea9e84ecdd15aba7be1c008633f2885",
        },
        .{
            .id = "32 bytes zero",
            .serializedHex = "0x0000000000000000000000000000000000000000000000000000000000000000",
            .json =
            \\"0x0000000000000000000000000000000000000000000000000000000000000000"
            ,
            .rootHex = "0xbae146b221eca758702e29b45ee7f7dc3eea17d119dd0a3094481e3f94706c96",
        },
        .{
            .id = "32 bytes some value",
            .serializedHex = "0x0cb947377e177f774719ead8d210af9c6461f41baf5b4082f86a3911454831b8",
            .json =
            \\"0x0cb947377e177f774719ead8d210af9c6461f41baf5b4082f86a3911454831b8"
            ,
            .rootHex = "0x50425dbd7a34b50b20916e965ce5c060abe6516ac71bb00a4afebe5d5c4568b8",
        },
        .{
            .id = "96 bytes zero",
            .serializedHex = "0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
            .json =
            \\"0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"
            ,
            .rootHex = "0xcd09661f4b2109fb26decd60c004444ea5308a304203412280bd2af3ace306bf",
        },
        .{
            .id = "96 bytes some value",
            .serializedHex = "0xb55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1",
            .json =
            \\"0xb55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1"
            ,
            .rootHex = "0x5d3ae4b886c241ffe8dc7ae1b5f0e2fb9b682e1eac2ddea292ef02cc179e6903",
        },
    };
    const allocator = std.testing.allocator;
    const List = ByteListType(256);

    const TypeTest = test_utils.typeTest(List);

    for (test_cases[0..]) |*tc| {
        try TypeTest.run(allocator, tc);
    }
}

test "memory_safety: ByteListType tree reads allocate only fresh output" {
    const allocator = std.testing.allocator;
    const List = ByteListType(1025);
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    for ([_]usize{ 0, 1, 7, 8, 31, 32, 33, 255, 256, 257, List.limit }) |len| {
        var value = List.default_value;
        defer List.value.deinit(allocator, &value);
        try value.resize(allocator, len);
        for (value.items, 0..) |*byte, i| byte.* = @truncate(i);
        const node = try List.tree.fromValue(&pool, &value);
        defer pool.unref(node);
        const before = node.getRoot(&pool).*;
        const zero = try List.tree.zeros(&pool, len);
        defer pool.unref(zero);
        for ([_]Node.Id{ node, zero }, 0..) |input, input_index| {
            var failing = std.testing.FailingAllocator.init(allocator, .{
                .fail_index = @intFromBool(len != 0),
                .resize_fail_index = 0,
            });
            var out = List.default_value;
            defer List.value.deinit(failing.allocator(), &out);
            try List.tree.toValue(failing.allocator(), input, &pool, &out);
            if (input_index == 0) {
                try std.testing.expect(List.value.equals(&value, &out));
                try std.testing.expectEqualSlices(u8, &before, node.getRoot(&pool));
            } else {
                var root: [32]u8 = undefined;
                try List.value.hashTreeRoot(&out, &root);
                try std.testing.expectEqualSlices(u8, zero.getRoot(&pool), &root);
            }
            try std.testing.expect(!failing.has_induced_failure);
        }
    }
}
