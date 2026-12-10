//! Tests for `bit_list.zig`.

const std = @import("std");
const test_utils = @import("test_utils.zig");
const expectEqualRoots = test_utils.expectEqualRoots;
const expectEqualSerializedAlloc = test_utils.expectEqualSerializedAlloc;
const TypeTestCase = test_utils.TypeTestCase;
const Node = @import("persistent_merkle_tree").Node;
const BitListType = @import("bit_list.zig").BitListType;

test "BitListType - sanity, clone, equals, default_root, and tree.zeros" {
    const allocator = std.testing.allocator;
    const Bits = BitListType(40);
    var b: Bits.Type = try Bits.Type.fromBitLen(allocator, 30);
    defer b.deinit(allocator);
    b.setAssumeCapacity(2, true);

    const b_buf = try allocator.alloc(u8, Bits.value.serializedSize(&b));
    defer allocator.free(b_buf);
    _ = Bits.value.toBytes(&b, b_buf);
    var b_decoded = Bits.default_value;
    defer Bits.value.deinit(allocator, &b_decoded);
    try Bits.bytes.toValue(allocator, b_buf, &b_decoded);
    try std.testing.expectEqual(false, try b_decoded.get(0));
    try std.testing.expect(Bits.value.equals(&b, &b_decoded));

    var cloned = Bits.default_value;
    defer cloned.deinit(allocator);
    try Bits.value.clone(allocator, &b, &cloned);
    try std.testing.expect(&b != &cloned);
    try std.testing.expectEqual(b.bit_len, cloned.bit_len);
    try std.testing.expectEqualSlices(u8, b.data.items, cloned.data.items);
    try expectEqualRoots(Bits, b, cloned);
    try expectEqualSerializedAlloc(Bits, allocator, b, cloned);

    try cloned.resize(allocator, 29);
    try std.testing.expect(!Bits.value.equals(&b, &cloned));

    const Bits2048 = BitListType(2048);
    var expected_root: [32]u8 = undefined;
    try Bits2048.value.hashTreeRoot(&Bits2048.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &Bits2048.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    const default_node = try Bits2048.tree.default(&pool);
    defer pool.unref(default_node);
    try std.testing.expectEqualSlices(u8, &expected_root, default_node.getRoot(&pool));

    const Bits257 = BitListType(257);
    for (Bits257.limit / 2..Bits257.limit) |len| {
        const tree_node = try Bits257.tree.zeros(&pool, len);
        defer pool.unref(tree_node);

        var value = Bits257.default_value;
        defer Bits257.value.deinit(allocator, &value);
        try value.resize(allocator, len);

        var zero_root: [32]u8 = undefined;
        try Bits257.value.hashTreeRoot(&value, &zero_root);
        try std.testing.expectEqualSlices(u8, &zero_root, tree_node.getRoot(&pool));
    }
}

test "BitListType serialized forms should enforce padding and limit" {
    const allocator = std.testing.allocator;

    const TestCase = struct {
        bools: []const bool,
        expected_hex: []const u8,
    };

    const test_cases = [_]TestCase{
        .{ .bools = &[_]bool{}, .expected_hex = &[_]u8{0b1} },
        .{ .bools = &[_]bool{true}, .expected_hex = &[_]u8{0b11} },
        .{ .bools = &[_]bool{false}, .expected_hex = &[_]u8{0b10} },
        .{ .bools = &[_]bool{ true, true, true }, .expected_hex = &[_]u8{0b1111} },
        .{ .bools = &[_]bool{ false, false, false }, .expected_hex = &[_]u8{0b1000} },
        .{ .bools = &[_]bool{ true, true, true, true, true, true, true, true }, .expected_hex = &[_]u8{ 0b11111111, 0b00000001 } },
        .{ .bools = &[_]bool{ false, false, false, false, false, false, false, false }, .expected_hex = &[_]u8{ 0b00000000, 0b00000001 } },
    };

    const Bits = BitListType(8);

    for (test_cases) |tc| {
        var b: Bits.Type = try Bits.Type.fromBoolSlice(allocator, tc.bools);
        defer b.deinit(allocator);

        const serialized = try allocator.alloc(u8, Bits.value.serializedSize(&b));
        defer allocator.free(serialized);
        _ = Bits.value.toBytes(&b, serialized);
        try std.testing.expectEqualSlices(u8, tc.expected_hex, serialized);

        var deserialized: Bits.Type = Bits.default_value;
        defer deserialized.deinit(allocator);
        try Bits.bytes.toValue(allocator, serialized, &deserialized);

        var deserialized_bools = try allocator.alloc(bool, deserialized.bit_len);
        defer allocator.free(deserialized_bools);
        try deserialized.toBoolSlice(&deserialized_bools);
        try std.testing.expectEqualSlices(bool, tc.bools, deserialized_bools);
    }

    const over_limit = [_]u8{ 0x00, 0x02 };
    try std.testing.expectError(error.tooLarge, Bits.bytes.validate(&over_limit));
    try std.testing.expectError(error.tooLarge, Bits.bytes.length(&over_limit));

    var root: [32]u8 = undefined;
    try std.testing.expectError(
        error.tooLarge,
        Bits.bytes.hashTreeRoot(&over_limit, &root),
    );
}

test "BitListType" {
    const test_cases = [_]TypeTestCase{
        .{
            .id = "empty",
            .serializedHex = "0x01",
            .json =
            \\"0x01"
            ,
            .rootHex = "0xe8e527e84f666163a90ef900e013f56b0a4d020148b2224057b719f351b003a6",
        },
        .{
            .id = "zero'ed 1 bytes",
            .serializedHex = "0x0010",
            .json =
            \\"0x10"
            ,
            .rootHex = "0x07eb640282e16eea87300c374c4894ad69b948de924a158d2d1843b3cf01898a",
        },
        .{
            .id = "zero'ed 8 bytes",
            .serializedHex = "0x000000000000000010",
            .json =
            \\"0x000000000000000010"
            ,
            .rootHex = "0x5c597e77f879e249af95fe543cf5f4dd16b686948dc719707445a32a77ff6266",
        },
        .{
            .id = "short value",
            .serializedHex = "0xb55b8592bcac475906631481bbc746bc",
            .json =
            \\"0xb55b8592bcac475906631481bbc746bc"
            ,
            .rootHex = "0x9ab378cfbd6ec502da1f9640fd956bbef1f9fcbc10725397805c948865384e77",
        },
        .{
            .id = "long value",
            .serializedHex = "0xb55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bc",
            .json =
            \\"0xb55b8592bcac475906631481bbc746bca7339d04ab1085e84884a700c03de4b1b55b8592bc"
            ,
            .rootHex = "0x4b71a7de822d00a5ff8e7e18e13712a50424cbc0e18108ab1796e591136396a0",
        },
    };

    const allocator = std.testing.allocator;
    const List = BitListType(2048);
    const TypeTest = test_utils.typeTest(List);

    for (test_cases[0..]) |*tc| {
        try TypeTest.run(allocator, tc);
    }
}

test "memory_safety: BitList JSON rejection frees scratch once" {
    const Bits = BitListType(8);
    const cases = .{
        .{ "\"0xzz\"", error.InvalidCharacter },
        .{ "\"0x00\"", error.noPaddingBit },
        .{ "\"0x8002\"", error.tooLarge },
        .{ "\"0x000001\"", error.invalidLength },
    };
    inline for (cases) |case| {
        var scanner = std.json.Scanner.initCompleteInput(std.testing.allocator, case[0]);
        defer scanner.deinit();
        var out = Bits.default_value;
        defer Bits.value.deinit(std.testing.allocator, &out);
        try std.testing.expectError(case[1], Bits.deserializeFromJson(std.testing.allocator, &scanner, &out));
    }
}

test "memory_safety: BitList JSON allocation failures release scratch" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator) !void {
            const Bits = BitListType(8);
            var scanner = std.json.Scanner.initCompleteInput(std.testing.allocator, "\"0xff01\"");
            defer scanner.deinit();
            var out = Bits.default_value;
            defer Bits.value.deinit(allocator, &out);
            try Bits.deserializeFromJson(allocator, &scanner, &out);
            try std.testing.expectEqual(@as(usize, 8), out.bit_len);
            try std.testing.expectEqualSlices(u8, &.{0xff}, out.data.items);
        }
    }.run, .{});
}

test "BitList hashing streams chunk and batch boundaries" {
    const allocator = std.testing.allocator;
    const Bits = BitListType(65 * 256 + 7);
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    for ([_]usize{
        0,        1,            7,        8,            9,
        247,      248,          249,      255,          256,
        257,      511,          512,      513,          63 * 256 - 1,
        63 * 256, 64 * 256 - 1, 64 * 256, 64 * 256 + 1, 65 * 256 - 1,
        65 * 256, Bits.limit,
    }) |len| {
        var value = try Bits.Type.fromBitLen(allocator, len);
        defer value.deinit(allocator);
        for (0..len) |i| value.setAssumeCapacity(i, i % 3 == 0);
        const node = try Bits.tree.fromValue(&pool, &value);
        defer pool.unref(node);
        const bytes = try allocator.alloc(u8, Bits.value.serializedSize(&value));
        defer allocator.free(bytes);
        _ = Bits.value.toBytes(&value, bytes);
        var root: [32]u8 = undefined;
        try Bits.value.hashTreeRoot(&value, &root);
        try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
        try Bits.bytes.hashTreeRoot(bytes, &root);
        try std.testing.expectEqualSlices(u8, node.getRoot(&pool), &root);
    }
    var root: [32]u8 = undefined;
    try std.testing.expectError(error.InvalidSize, Bits.bytes.hashTreeRoot(&.{}, &root));
    try std.testing.expectError(error.noPaddingBit, Bits.bytes.hashTreeRoot(&.{0}, &root));
    const Small = BitListType(1);
    try std.testing.expectError(error.tooLarge, Small.bytes.hashTreeRoot(&.{4}, &root));
}

test "memory_safety: BitListType tree reads allocate only fresh output" {
    const allocator = std.testing.allocator;
    const List = BitListType(1025);
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    for ([_]usize{ 0, 1, 7, 8, 31, 32, 33, 255, 256, 257, List.limit }) |len| {
        var value = List.default_value;
        defer List.value.deinit(allocator, &value);
        try value.resize(allocator, len);
        for (0..len) |i| value.setAssumeCapacity(i, i % 3 == 0);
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
