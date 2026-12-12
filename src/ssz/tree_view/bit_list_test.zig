//! Tests for `bit_list.zig`.

const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const BitListType = @import("../type/bit_list.zig").BitListType;

test "BitListTreeView padding bit roundtrip" {
    const allocator = std.testing.allocator;
    const Bits = BitListType(64);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 4096 });
    defer pool.deinit();

    const test_cases = [_]usize{ 1, 7, 8, 9, 15, 16, 17, 31, 32, 33 };

    for (test_cases) |bit_len| {
        var value = try Bits.Type.fromBitLen(allocator, bit_len);
        defer value.deinit(allocator);

        for (0..bit_len) |i| {
            value.setAssumeCapacity(i, i % 2 == 0);
        }

        const serialized = try allocator.alloc(u8, Bits.value.serializedSize(&value));
        defer allocator.free(serialized);
        _ = Bits.value.toBytes(&value, serialized);

        var deserialized: Bits.Type = Bits.Type.empty;
        defer deserialized.deinit(allocator);
        try Bits.bytes.toValue(allocator, serialized, &deserialized);

        const root = try Bits.tree.fromValue(&pool, &deserialized);
        var view = try Bits.TreeView.init(allocator, &pool, root);
        defer view.deinit();

        const bools = try view.toBoolArray(allocator);
        defer allocator.free(bools);

        try std.testing.expectEqual(bit_len, bools.len);
        for (0..bit_len) |i| {
            try std.testing.expectEqual(i % 2 == 0, bools[i]);
        }
    }
}

test "memory_safety: BitListTreeView.fromBytes releases the decoded tree" {
    const allocator = std.testing.allocator;
    const View = BitListType(64).TreeView;

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 64 });
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    const data = [_]u8{0b101};
    {
        const view = try View.fromBytes(allocator, &pool, &data);
        defer view.deinit();
        try std.testing.expect(try view.get(0));
        try std.testing.expect(!try view.get(1));
    }
    try std.testing.expectEqual(baseline, pool.getNodesInUse());

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });
    try std.testing.expectError(error.OutOfMemory, View.fromBytes(failing.allocator(), &pool, &data));
    try std.testing.expectEqual(baseline, pool.getNodesInUse());

    try std.testing.expectError(error.noPaddingBit, View.fromBytes(allocator, &pool, &.{0}));
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}
