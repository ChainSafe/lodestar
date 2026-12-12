const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const container = @import("../type/container.zig");
const FixedContainerType = container.FixedContainerType;
const VariableContainerType = container.VariableContainerType;
const UintType = @import("../type/uint.zig").UintType;
const ByteVectorType = @import("../type/byte_vector.zig").ByteVectorType;
const FixedProgressiveListType = @import("../type/progressive_list.zig").FixedProgressiveListType;
const VariableProgressiveListType = @import("../type/progressive_list.zig").VariableProgressiveListType;

const Checkpoint = FixedContainerType(struct {
    epoch: UintType(64),
    root: ByteVectorType(32),
});

test "ProgressiveListCompositeTreeView should read grown defaults without publishing them" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    const baseline = pool.getNodesInUse();
    {
        const List = FixedProgressiveListType(Checkpoint, .{});
        const view = try List.TreeView.fromValue(allocator, &pool, &List.default_value);
        defer view.deinit();
        const original = view.getRoot();
        try view.growTo(22);
        var value: Checkpoint.Type = undefined;
        try view.getValue(allocator, 2, &value);
        try std.testing.expect(Checkpoint.value.equals(&Checkpoint.default_value, &value));
        try std.testing.expectEqual(0, try (try view.getReadonly(20)).get("epoch"));
        try std.testing.expectEqualSlices(u8, &Checkpoint.default_root, try view.getFieldRoot(21));
        try std.testing.expectEqual(original, view.getRoot());
        // Clones snapshot committed data, and clearCache discards the growth and its defaults.
        const clone = try view.clone(.{});
        defer clone.deinit();
        try std.testing.expectEqual(0, try clone.length());
        view.clearCache();
        try std.testing.expectEqual(0, try view.length());
        try std.testing.expectEqual(original, view.getRoot());

        try view.growTo(22);
        _ = try view.getReadonly(20);
        try view.commit();
        var defaults: List.Type = .empty;
        defer defaults.deinit(allocator);
        try defaults.appendNTimes(allocator, Checkpoint.default_value, 22);
        var expected: [32]u8 = undefined;
        try List.value.hashTreeRoot(&defaults, &expected);
        try std.testing.expectEqualSlices(u8, &expected, try view.hashTreeRoot());
    }
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}

test "ProgressiveListCompositeTreeView should commit nested list length updates" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    const Numbers = FixedProgressiveListType(UintType(32), .{});
    const Element = VariableContainerType(struct {
        id: UintType(32),
        numbers: Numbers,
    });
    const Inner = VariableProgressiveListType(Element, .{});
    const Outer = VariableProgressiveListType(Inner, .{});

    const outer = try Outer.TreeView.fromValue(allocator, &pool, &Outer.default_value);
    defer outer.deinit();

    var inner: ?*Inner.TreeView = try Inner.TreeView.fromValue(allocator, &pool, &Inner.default_value);
    defer if (inner) |view| view.deinit();

    var first: ?*Element.TreeView = try Element.TreeView.fromValue(allocator, &pool, &Element.default_value);
    defer if (first) |view| view.deinit();
    try first.?.set("id", @as(u32, 11));
    const numbers = try first.?.get("numbers");
    try numbers.push(1);
    try numbers.push(2);
    try numbers.set(0, 3);
    try inner.?.push(first.?);
    first = null;

    try inner.?.pushValue(&.{ .id = 22, .numbers = .empty });
    try outer.push(inner.?);
    inner = null;
    try outer.commit();

    var actual: Outer.Type = .empty;
    defer Outer.value.deinit(allocator, &actual);
    try outer.toValue(allocator, &actual);
    try std.testing.expectEqual(@as(usize, 1), actual.items.len);
    try std.testing.expectEqual(@as(usize, 2), actual.items[0].items.len);
    try std.testing.expectEqual(@as(u32, 11), actual.items[0].items[0].id);
    try std.testing.expectEqualSlices(u32, &.{ 3, 2 }, actual.items[0].items[0].numbers.items);
    try std.testing.expectEqual(@as(u32, 22), actual.items[0].items[1].id);

    var expected: [32]u8 = undefined;
    try Outer.value.hashTreeRoot(&actual, &expected);
    try std.testing.expectEqualSlices(u8, &expected, try outer.hashTreeRoot());
}

test "memory_safety: ProgressiveListCompositeTreeView sliceFrom should restore borrowed nodes on pool exhaustion" {
    const allocator = std.testing.allocator;
    const ListType = FixedProgressiveListType(Checkpoint, .{});
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    const baseline = pool.getNodesInUse();
    {
        // 87 elements reach subtree 4, so the 86-element suffix spans five subtrees.
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        for (0..87) |i| try list.append(allocator, .{ .epoch = i, .root = @splat(@truncate(i)) });

        var suffix: ListType.Type = .empty;
        defer suffix.deinit(allocator);
        try suffix.appendSlice(allocator, list.items[1..]);
        var expected_root: [32]u8 = undefined;
        try ListType.value.hashTreeRoot(&suffix, &expected_root);

        const view = try ListType.TreeView.fromValue(allocator, &pool, &list);
        defer view.deinit();
        const source_root = (try view.hashTreeRoot()).*;
        const source_count = pool.getNodesInUse();

        var saw_failure = false;
        for (0..256) |available| {
            var held: std.ArrayList(Node.Id) = .empty;
            defer held.deinit(allocator);
            while (pool.nodes.len - pool.getNodesInUse() > available) {
                try held.append(allocator, try pool.createLeafFromUint(0));
            }

            const sliced = view.sliceFrom(1) catch |err| {
                try std.testing.expectEqual(error.PoolExhausted, err);
                pool.free(held.items);
                try std.testing.expectEqual(source_count, pool.getNodesInUse());
                try std.testing.expectEqualSlices(u8, &source_root, try view.hashTreeRoot());
                saw_failure = true;
                continue;
            };
            pool.free(held.items);
            try std.testing.expectEqualSlices(u8, &expected_root, try sliced.hashTreeRoot());
            sliced.deinit();
            try std.testing.expectEqual(source_count, pool.getNodesInUse());
            try std.testing.expect(saw_failure);
            break;
        } else return error.TestUnexpectedResult;
    }
    try std.testing.expectEqual(baseline, pool.getNodesInUse());
}
