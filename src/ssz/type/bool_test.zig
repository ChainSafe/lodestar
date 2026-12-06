//! Tests for `bool.zig`.

const std = @import("std");
const expectEqualSerialized = @import("test_utils.zig").expectEqualSerialized;
const expectEqualRoots = @import("test_utils.zig").expectEqualRoots;
const Node = @import("persistent_merkle_tree").Node;
const BoolType = @import("bool.zig").BoolType;

test "BoolType - sanity and default_root" {
    const Bool = BoolType();

    var b: Bool.Type = undefined;
    const input_json = "true";
    const allocator = std.testing.allocator;

    var json = std.json.Scanner.initCompleteInput(allocator, input_json);
    defer json.deinit();
    try Bool.deserializeFromJson(&json, &b);

    var aw: std.Io.Writer.Allocating = .init(allocator);
    defer aw.deinit();
    var write_stream: std.json.Stringify = .{ .writer = &aw.writer };
    try Bool.serializeIntoJson(&write_stream, &b);

    var cloned: Bool.Type = undefined;
    try Bool.clone(&b, &cloned);

    try expectEqualRoots(Bool, b, cloned);
    const output = try aw.toOwnedSlice();
    defer allocator.free(output);
    try std.testing.expectEqualSlices(u8, input_json, output);
    try expectEqualSerialized(Bool, b, cloned);

    var expected_root: [32]u8 = undefined;
    try Bool.hashTreeRoot(&Bool.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &Bool.default_root);
}

test "BoolType - value and tree roundtrip" {
    const allocator = std.testing.allocator;
    const Bool = BoolType();

    const test_cases = [_]struct {
        value: bool,
        serialized: [1]u8,
        expected_root: [32]u8,
    }{
        .{ .value = false, .serialized = [_]u8{0x00}, .expected_root = @as([32]u8, @splat(0x00)) },
        .{ .value = true, .serialized = [_]u8{0x01}, .expected_root = [_]u8{0x01} ++ @as([31]u8, @splat(0x00)) },
    };

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 32 });
    defer pool.deinit();

    for (test_cases) |tc| {
        var serialized: [1]u8 = undefined;
        try std.testing.expectEqual(@as(usize, 1), Bool.serializeIntoBytes(&tc.value, &serialized));
        try std.testing.expectEqualSlices(u8, &tc.serialized, &serialized);

        var hash_root: [32]u8 = undefined;
        try Bool.hashTreeRoot(&tc.value, &hash_root);
        try std.testing.expectEqualSlices(u8, &tc.expected_root, &hash_root);

        const from_val = try Bool.tree.fromValue(&pool, &tc.value);
        try std.testing.expectEqualSlices(u8, &tc.expected_root, from_val.getRoot(&pool));

        const from_bytes = try Bool.tree.deserializeFromBytes(&pool, &tc.serialized);
        try std.testing.expectEqualSlices(u8, &tc.expected_root, from_bytes.getRoot(&pool));

        var value_from_tree: Bool.Type = undefined;
        try Bool.tree.toValue(from_bytes, &pool, &value_from_tree);
        try std.testing.expectEqual(tc.value, value_from_tree);

        var tree_serialized: [1]u8 = undefined;
        _ = try Bool.tree.serializeIntoBytes(from_bytes, &pool, &tree_serialized);
        try std.testing.expectEqualSlices(u8, &tc.serialized, &tree_serialized);
    }

    try std.testing.expectError(error.invalidBoolean, Bool.tree.deserializeFromBytes(&pool, &[_]u8{0x02}));
    try std.testing.expectError(error.InvalidSize, Bool.tree.deserializeFromBytes(&pool, &[_]u8{}));
}
