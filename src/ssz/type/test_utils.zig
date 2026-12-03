const std = @import("std");
const isFixedType = @import("type_kind.zig").isFixedType;
const Node = @import("persistent_merkle_tree").Node;

const hexToBytes = @import("hex").hexToBytes;
const bytesToHex = @import("hex").bytesToHex;

/// Tests that two values of the same type `T` hash to the same root.
pub fn expectEqualRoots(comptime T: type, expected: T.Type, actual: T.Type) !void {
    var expected_buf: [32]u8 = undefined;
    var actual_buf: [32]u8 = undefined;

    try T.hashTreeRoot(&expected, &expected_buf);
    try T.hashTreeRoot(&actual, &actual_buf);

    try std.testing.expectEqualSlices(u8, &expected_buf, &actual_buf);
}

/// Tests that two values of the same type `T` serialize to the same byte array.
pub fn expectEqualSerialized(comptime T: type, expected: T.Type, actual: T.Type) !void {
    var expected_buf: [T.fixed_size]u8 = undefined;
    var actual_buf: [T.fixed_size]u8 = undefined;

    _ = T.serializeIntoBytes(&expected, &expected_buf);
    _ = T.serializeIntoBytes(&actual, &actual_buf);
    try std.testing.expectEqualSlices(u8, &expected_buf, &actual_buf);
}

/// Tests that two values of the same type `T` serialize to the same byte array.
///
/// Same as `expectEqualSerialized`, except with allocation.
pub fn expectEqualSerializedAlloc(comptime T: type, allocator: std.mem.Allocator, expected: T.Type, actual: T.Type) !void {
    const expected_buf = try allocator.alloc(u8, T.serializedSize(&expected));
    defer allocator.free(expected_buf);
    const actual_buf = try allocator.alloc(u8, T.serializedSize(&actual));
    defer allocator.free(actual_buf);

    _ = T.serializeIntoBytes(&expected, expected_buf);
    _ = T.serializeIntoBytes(&actual, actual_buf);
    try std.testing.expectEqualSlices(u8, expected_buf, actual_buf);
}

pub const TypeTestCase = struct {
    id: []const u8,
    serializedHex: []const u8,
    json: []const u8,
    rootHex: []const u8,
};

/// ST: ssz type
pub fn typeTest(comptime ST: type) type {
    const TypeTest = struct {
        pub fn run(allocator: std.mem.Allocator, tc: *const TypeTestCase) !void {
            var serializedMax = @as([1024]u8, @splat(0));
            const serialized = serializedMax[0..((tc.serializedHex.len - 2) / 2)];
            _ = try hexToBytes(serialized, tc.serializedHex);

            if (comptime isFixedType(ST)) {
                // deserialize
                var value: ST.Type = undefined;
                try ST.deserializeFromBytes(serialized, &value);

                // serialize
                var out = @as([ST.fixed_size]u8, @splat(0));
                _ = ST.serializeIntoBytes(&value, &out);
                try std.testing.expectEqualSlices(u8, serialized, &out);

                // hash tree root
                var root = @as([32]u8, @splat(0));
                try ST.hashTreeRoot(&value, root[0..]);
                var root_hex = @as([66]u8, @splat(0));
                _ = try bytesToHex(&root_hex, &root);
                try std.testing.expectEqualSlices(u8, tc.rootHex, &root_hex);

                // deserialize from json
                var json_value: ST.Type = undefined;
                var scanner = std.json.Scanner.initCompleteInput(allocator, tc.json);
                defer scanner.deinit();

                try ST.deserializeFromJson(&scanner, &json_value);

                // serialize to json
                var aw: std.Io.Writer.Allocating = .init(allocator);
                defer aw.deinit();
                var write_stream: std.json.Stringify = .{ .writer = &aw.writer };

                try ST.serializeIntoJson(&write_stream, &json_value);
                const output = try aw.toOwnedSlice();
                defer allocator.free(output);
                try std.testing.expectEqualSlices(u8, tc.json, output);

                // tree roundtrip
                var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
                defer pool.deinit();

                const tree_from_val = try ST.tree.fromValue(&pool, &value);
                defer pool.unref(tree_from_val);
                try std.testing.expectEqualSlices(u8, &root, tree_from_val.getRoot(&pool));

                var tree_out = @as([ST.fixed_size]u8, @splat(0));
                _ = try ST.tree.serializeIntoBytes(tree_from_val, &pool, &tree_out);
                try std.testing.expectEqualSlices(u8, serialized, &tree_out);

                const tree_from_bytes = try ST.tree.deserializeFromBytes(&pool, serialized);
                defer pool.unref(tree_from_bytes);
                try std.testing.expectEqualSlices(u8, &root, tree_from_bytes.getRoot(&pool));

                var value_from_tree: ST.Type = undefined;
                try ST.tree.toValue(tree_from_bytes, &pool, &value_from_tree);
                var from_tree_root = @as([32]u8, @splat(0));
                try ST.hashTreeRoot(&value_from_tree, &from_tree_root);
                try std.testing.expectEqualSlices(u8, &root, &from_tree_root);
            } else {
                // deserialize
                var value = ST.default_value;
                defer ST.deinit(allocator, &value);

                try ST.deserializeFromBytes(allocator, serialized, &value);

                // serialize
                const out = try allocator.alloc(u8, ST.serializedSize(&value));
                defer allocator.free(out);

                _ = ST.serializeIntoBytes(&value, out);
                try std.testing.expectEqualSlices(u8, serialized, out);

                // hash tree root
                var root = @as([32]u8, @splat(0));
                try ST.hashTreeRoot(&value, root[0..]);
                var root_hex = @as([66]u8, @splat(0));
                _ = try bytesToHex(&root_hex, &root);
                try std.testing.expectEqualSlices(u8, tc.rootHex, &root_hex);

                // deserialize from json
                var json_value = ST.default_value;
                defer ST.deinit(allocator, &json_value);

                var scanner = std.json.Scanner.initCompleteInput(allocator, tc.json);
                defer scanner.deinit();

                try ST.deserializeFromJson(allocator, &scanner, &json_value);

                // serialize to json
                var aw2: std.Io.Writer.Allocating = .init(allocator);
                defer aw2.deinit();
                var write_stream2: std.json.Stringify = .{ .writer = &aw2.writer };

                try ST.serializeIntoJson(allocator, &write_stream2, &json_value);
                const output2 = try aw2.toOwnedSlice();
                defer allocator.free(output2);
                // sanity check first
                try std.testing.expectEqual(tc.json.len, output2.len);
                try std.testing.expectEqualSlices(u8, tc.json, output2);

                // tree roundtrip
                var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
                defer pool.deinit();

                const tree_from_val = try ST.tree.fromValue(&pool, &value);
                defer pool.unref(tree_from_val);
                try std.testing.expectEqualSlices(u8, &root, tree_from_val.getRoot(&pool));

                const tree_size = try ST.tree.serializedSize(tree_from_val, &pool);
                try std.testing.expectEqual(serialized.len, tree_size);
                const tree_out = try allocator.alloc(u8, tree_size);
                defer allocator.free(tree_out);
                _ = try ST.tree.serializeIntoBytes(tree_from_val, &pool, tree_out);
                try std.testing.expectEqualSlices(u8, serialized, tree_out);

                const tree_from_bytes = try ST.tree.deserializeFromBytes(&pool, serialized);
                defer pool.unref(tree_from_bytes);
                try std.testing.expectEqualSlices(u8, &root, tree_from_bytes.getRoot(&pool));

                var value_from_tree = ST.default_value;
                defer ST.deinit(allocator, &value_from_tree);
                try ST.tree.toValue(allocator, tree_from_bytes, &pool, &value_from_tree);
                var from_tree_root = @as([32]u8, @splat(0));
                try ST.hashTreeRoot(&value_from_tree, &from_tree_root);
                try std.testing.expectEqualSlices(u8, &root, &from_tree_root);
            }
        }
    };
    return TypeTest;
}
