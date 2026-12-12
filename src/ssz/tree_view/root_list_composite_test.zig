//! Shared tests for composite list tree views (`ListCompositeTreeView` and
//! `ProgressiveListCompositeTreeView`).

const std = @import("std");
const DoubleFreeDetectAllocator = @import("testing_allocators").DoubleFreeDetectAllocator;
const Node = @import("persistent_merkle_tree").Node;
const container = @import("../type/container.zig");
const FixedContainerType = container.FixedContainerType;
const VariableContainerType = container.VariableContainerType;
const StructContainerType = container.StructContainerType;
const UintType = @import("../type/uint.zig").UintType;
const ByteVectorType = @import("../type/byte_vector.zig").ByteVectorType;
const ByteListType = @import("../type/byte_list.zig").ByteListType;
const FixedListType = @import("../type/list.zig").FixedListType;
const VariableListType = @import("../type/list.zig").VariableListType;
const FixedProgressiveListType = @import("../type/progressive_list.zig").FixedProgressiveListType;
const VariableProgressiveListType = @import("../type/progressive_list.zig").VariableProgressiveListType;

const Checkpoint = FixedContainerType(struct {
    epoch: UintType(64),
    root: ByteVectorType(32),
});

const StructCheckpoint = StructContainerType(struct {
    epoch: UintType(64),
    root: ByteVectorType(32),
});

const Bytes = ByteListType(32);
const VarPair = VariableContainerType(struct {
    first: Bytes,
    second: Bytes,
});

fn fixedListTypes(comptime Element: type, comptime limit: usize) [2]type {
    return .{
        FixedListType(Element, limit, .{}),
        FixedProgressiveListType(Element, .{}),
    };
}

fn variableListTypes(comptime Element: type, comptime limit: usize) [2]type {
    return .{
        VariableListType(Element, limit),
        VariableProgressiveListType(Element, .{}),
    };
}

test "Composite list views iteratorReadonly walks struct elements" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 512 });
    defer pool.deinit();

    inline for (fixedListTypes(StructCheckpoint, 16)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        for (0..5) |i| try list.append(allocator, .{ .epoch = @intCast(i + 1), .root = @as([32]u8, @splat(@intCast(i))) });

        const root = try ListType.tree.fromValue(&pool, &list);
        var view = try ListType.TreeView.init(allocator, &pool, root);
        defer view.deinit();

        var it = view.iteratorReadonly(0);
        for (0..5) |i| {
            const ptr = try it.nextValuePtr();
            try std.testing.expectEqual(@as(u64, @intCast(i + 1)), ptr.epoch);
            try std.testing.expectEqual(@as(u8, @intCast(i)), ptr.root[0]);
        }

        var it_offset = view.iteratorReadonly(3);
        try std.testing.expectEqual(@as(u64, 4), (try it_offset.nextValuePtr()).epoch);
        try std.testing.expectEqual(@as(u64, 5), (try it_offset.nextValuePtr()).epoch);

        var value_with_root_it = view.iteratorReadonly(0);
        var root_it = view.iteratorReadonly(0);
        for (0..5) |i| {
            const item = try value_with_root_it.nextValueWithRoot();
            try std.testing.expectEqual(@as(u64, @intCast(i + 1)), item.value.epoch);
            try std.testing.expectEqualSlices(u8, try root_it.nextRoot(), &item.root);
        }
    }
}

test "Composite list views getValueWithRoot includes pending element changes" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    inline for (.{ Checkpoint, StructCheckpoint }) |ElementType| {
        inline for (fixedListTypes(ElementType, 16)) |ListType| {
            const view = try ListType.TreeView.fromValue(allocator, &pool, &ListType.default_value);
            defer view.deinit();
            try std.testing.expectError(error.IndexOutOfBounds, view.getValueWithRoot(0));
            const original = view.getRoot();
            for (0..8) |index| {
                try view.pushValue(&.{ .epoch = @intCast(index + 1), .root = @splat(@intCast(index)) });
            }
            for (0..8) |index| {
                const item = try view.getValueWithRoot(index);
                const expected: ElementType.Type = .{ .epoch = @intCast(index + 1), .root = @splat(@intCast(index)) };
                var expected_root: [32]u8 = undefined;
                try ElementType.value.hashTreeRoot(&expected, &expected_root);
                try std.testing.expectEqualDeep(expected, item.value);
                try std.testing.expectEqualSlices(u8, &expected_root, &item.root);
            }
            try std.testing.expectEqual(original, view.getRoot());

            const replacement: ElementType.Type = .{ .epoch = 99, .root = @splat(9) };
            try view.setValue(0, &replacement);
            const child = try view.get(5);
            try child.set("epoch", @as(u64, 100));
            const changed = try view.getValueWithRoot(5);
            try std.testing.expectEqual(@as(u64, 100), changed.value.epoch);
            var changed_root: [32]u8 = undefined;
            try ElementType.value.hashTreeRoot(&changed.value, &changed_root);
            try std.testing.expectEqualSlices(u8, &changed_root, &changed.root);
            try std.testing.expectEqualDeep(replacement, (try view.getValueWithRoot(0)).value);
            try std.testing.expectEqual(original, view.getRoot());

            try view.commit();
            var iterator = view.iteratorReadonly(0);
            for (0..8) |index| {
                const expected = try iterator.nextValueWithRoot();
                const actual = try view.getValueWithRoot(index);
                try std.testing.expectEqualDeep(expected, actual);
            }
            try std.testing.expectError(error.IndexOutOfBounds, view.getValueWithRoot(8));
            try std.testing.expectError(error.IndexOutOfBounds, view.getValueWithRoot(std.math.maxInt(usize)));

            if (ListType.kind == .progressive_list) {
                const committed = view.getRoot();
                try view.growTo(22);
                const default = try view.getValueWithRoot(21);
                try std.testing.expectEqualDeep(ElementType.default_value, default.value);
                try std.testing.expectEqualSlices(u8, &ElementType.default_root, &default.root);
                try std.testing.expectEqual(committed, view.getRoot());
            }
        }
    }
}

// Refer to https://github.com/ChainSafe/ssz/blob/7f5580c2ea69f9307300ddb6010a8bc7ce2fc471/packages/ssz/test/unit/byType/listComposite/tree.test.ts#L209-L229
test "Composite list views sliceFrom matches the value suffix at every start" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    const list_length = 16;
    var values: [list_length]Checkpoint.Type = undefined;
    for (&values, 0..) |*value, idx| {
        value.* = Checkpoint.Type{
            .epoch = @intCast(idx),
            .root = @as([32]u8, @splat(@as(u8, @intCast(idx)))),
        };
    }

    inline for (fixedListTypes(Checkpoint, 1024)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        try list.appendSlice(allocator, values[0..list_length]);

        const root_node = try ListType.tree.fromValue(&pool, &list);
        var view = try ListType.TreeView.init(allocator, &pool, root_node);
        defer view.deinit();

        const min_index: i32 = -@as(i32, list_length) - 1;
        const max_index: i32 = @as(i32, list_length) + 1;
        const signed_len = std.math.cast(i32, list_length) orelse @panic("slice length exceeds i32 range");

        var i = min_index;
        while (i < max_index) : (i += 1) {
            var start_i32 = i;
            if (start_i32 < 0) start_i32 = signed_len + start_i32;
            start_i32 = std.math.clamp(start_i32, 0, signed_len);
            const start_index: usize = @intCast(start_i32);
            const expected_len = list_length - start_index;

            var sliced = try view.sliceFrom(start_index);
            defer sliced.deinit();

            try std.testing.expectEqual(expected_len, try sliced.length());

            var actual: ListType.Type = .empty;
            defer actual.deinit(allocator);
            try ListType.tree.toValue(allocator, sliced.getRoot(), &pool, &actual);

            var expected: ListType.Type = .empty;
            defer expected.deinit(allocator);
            try expected.appendSlice(allocator, values[start_index..list_length]);

            try std.testing.expectEqual(expected_len, actual.items.len);
            for (expected.items, 0..) |item, idx_item| {
                try std.testing.expectEqual(item.epoch, actual.items[idx_item].epoch);
                try std.testing.expectEqualSlices(u8, &item.root, &actual.items[idx_item].root);
            }

            const expected_node = try ListType.tree.fromValue(&pool, &expected);
            defer pool.unref(expected_node);

            var actual_root: [32]u8 = undefined;
            try sliced.hashTreeRootInto(&actual_root);
            try std.testing.expectEqualSlices(u8, expected_node.getRoot(&pool), &actual_root);
        }

        var empty_suffix = try view.sliceFrom(list_length + 10);
        defer empty_suffix.deinit();
        try std.testing.expectEqual(@as(usize, 0), try empty_suffix.length());
    }
}

test "Composite list views push and growTo enforce length bounds" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 512 });
    defer pool.deinit();

    inline for (fixedListTypes(Checkpoint, 8)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        try list.append(allocator, .{ .epoch = 9, .root = @as([32]u8, @splat(9)) });

        const root_node = try ListType.tree.fromValue(&pool, &list);
        var view = try ListType.TreeView.init(allocator, &pool, root_node);
        defer view.deinit();

        const next_checkpoint = Checkpoint.Type{ .epoch = 10, .root = @as([32]u8, @splat(10)) };
        const next_node = try Checkpoint.tree.fromValue(&pool, &next_checkpoint);
        var element_view = try Checkpoint.TreeView.init(allocator, &pool, next_node);
        var transferred = false;
        defer if (!transferred) element_view.deinit();

        try view.push(element_view);
        transferred = true;

        try std.testing.expectError(error.InvalidLength, view.growTo(1));
        try std.testing.expectError(error.LengthOverLimit, view.growTo(ListType.limit + 1));

        if (ListType.kind == .progressive_list) {
            const length_node = try pool.createLeafFromUint(ListType.limit + 1);
            const oversized = try pool.createBranch(@fromBackingInt(0), length_node);
            defer pool.unref(oversized);
            try std.testing.expectError(error.LengthOverLimit, ListType.TreeView.init(allocator, &pool, oversized));
        }

        try std.testing.expectEqual(@as(usize, 2), try view.length());
        try view.commit();

        var roundtrip: ListType.Type = .empty;
        defer roundtrip.deinit(allocator);
        try ListType.tree.toValue(allocator, view.getRoot(), &pool, &roundtrip);

        try std.testing.expectEqual(@as(usize, 2), roundtrip.items.len);
        try std.testing.expectEqual(next_checkpoint.epoch, roundtrip.items[1].epoch);
    }
}

// Refer to https://github.com/ChainSafe/ssz/blob/7f5580c2ea69f9307300ddb6010a8bc7ce2fc471/packages/ssz/test/unit/byType/listComposite/tree.test.ts#L182-L207
test "Composite list views sliceTo matches incremental snapshots" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 2048 });
    defer pool.deinit();

    const total_values: usize = 16;
    var values: [total_values]Checkpoint.Type = undefined;
    for (&values, 0..) |*value, idx| {
        value.* = Checkpoint.Type{
            .epoch = @intCast(idx + 1),
            .root = @as([32]u8, @splat(@as(u8, @intCast(idx + 1)))),
        };
    }

    inline for (fixedListTypes(Checkpoint, 1024)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        try list.appendSlice(allocator, values[0..]);

        const root_node = try ListType.tree.fromValue(&pool, &list);
        var view = try ListType.TreeView.init(allocator, &pool, root_node);
        defer view.deinit();

        try view.commit();

        for (0..total_values) |i| {
            var sliced = try view.sliceTo(i);
            defer sliced.deinit();

            const expected_len = i + 1;
            try std.testing.expectEqual(expected_len, try sliced.length());

            var actual: ListType.Type = .empty;
            defer actual.deinit(allocator);
            try ListType.tree.toValue(allocator, sliced.getRoot(), &pool, &actual);

            var expected: ListType.Type = .empty;
            defer expected.deinit(allocator);
            try expected.appendSlice(allocator, values[0..expected_len]);

            try std.testing.expectEqual(expected_len, actual.items.len);
            for (expected.items, 0..) |item, idx_item| {
                try std.testing.expectEqual(item.epoch, actual.items[idx_item].epoch);
                try std.testing.expectEqualSlices(u8, &item.root, &actual.items[idx_item].root);
            }

            var expected_root: [32]u8 = undefined;
            try ListType.value.hashTreeRoot(&expected, &expected_root);
            var actual_root: [32]u8 = undefined;
            try sliced.hashTreeRootInto(&actual_root);
            try std.testing.expectEqualSlices(u8, &expected_root, &actual_root);

            const serialized_len = ListType.value.serializedSize(&expected);
            const expected_bytes = try allocator.alloc(u8, serialized_len);
            defer allocator.free(expected_bytes);
            const actual_bytes = try allocator.alloc(u8, serialized_len);
            defer allocator.free(actual_bytes);

            _ = ListType.value.toBytes(&expected, expected_bytes);
            _ = ListType.value.toBytes(&actual, actual_bytes);
            try std.testing.expectEqualSlices(u8, expected_bytes, actual_bytes);
        }
    }
}

test "memory_safety: composite list views getAllReadonlyValues should deinit completed prefix and current value on conversion OOM" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 256 });
    defer pool.deinit();

    inline for (variableListTypes(VarPair, 2)) |ListType| {
        var source: ListType.Type = .empty;
        defer ListType.value.deinit(allocator, &source);

        try source.append(allocator, VarPair.default_value);
        try source.append(allocator, VarPair.default_value);
        try source.items[0].first.appendSlice(allocator, &.{1});
        try source.items[0].second.appendSlice(allocator, &.{2});
        try source.items[1].first.appendSlice(allocator, &.{3});
        try source.items[1].second.appendSlice(allocator, &.{4});

        const root = try ListType.tree.fromValue(&pool, &source);
        var view = try ListType.TreeView.init(allocator, &pool, root);
        defer view.deinit();

        var backing = std.testing.FailingAllocator.init(allocator, .{ .resize_fail_index = 0 });
        try std.testing.checkAllAllocationFailures(backing.allocator(), struct {
            fn run(output_allocator: std.mem.Allocator, input: *ListType.TreeView) !void {
                const values = try input.getAllReadonlyValues(output_allocator);
                defer output_allocator.free(values);
                defer for (values) |*value| VarPair.value.deinit(output_allocator, value);
                try std.testing.expectEqual(@as(usize, 2), values.len);
            }
        }.run, .{view});
    }
}

test "memory_safety: composite list views iterator nextValue should deinit current value on conversion OOM" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 256 });
    defer pool.deinit();

    inline for (variableListTypes(VarPair, 1)) |ListType| {
        var source: ListType.Type = .empty;
        defer ListType.value.deinit(allocator, &source);

        try source.append(allocator, VarPair.default_value);
        try source.items[0].first.appendSlice(allocator, &.{1});
        try source.items[0].second.appendSlice(allocator, &.{2});

        const root = try ListType.tree.fromValue(&pool, &source);
        var view = try ListType.TreeView.init(allocator, &pool, root);
        defer view.deinit();

        var backing = std.testing.FailingAllocator.init(allocator, .{ .resize_fail_index = 0 });
        try std.testing.checkAllAllocationFailures(backing.allocator(), struct {
            fn run(output_allocator: std.mem.Allocator, input: *ListType.TreeView) !void {
                var iterator = input.iteratorReadonly(0);
                var value = try iterator.nextValue(output_allocator);
                defer VarPair.value.deinit(output_allocator, &value);
                try std.testing.expectEqualSlices(u8, &.{1}, value.first.items);
                try std.testing.expectEqualSlices(u8, &.{2}, value.second.items);
            }
        }.run, .{view});
    }
}

// std.testing.allocator can't see pool-slot leaks, so check getNodesInUse() against a baseline.
test "memory_safety: composite list views sliceTo should not leak pool nodes" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();

    inline for (fixedListTypes(Checkpoint, 1024)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(allocator);
        for (0..16) |i| try list.append(allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

        const root_node = try ListType.tree.fromValue(&pool, &list);
        var view = try ListType.TreeView.init(allocator, &pool, root_node);
        defer view.deinit();

        const baseline = pool.getNodesInUse();
        for (0..15) |idx| {
            var sliced = try view.sliceTo(idx);
            sliced.deinit();
            try std.testing.expectEqual(baseline, pool.getNodesInUse());
        }

        const before = pool.getNodesInUse();
        for (0..50) |_| {
            var sliced = try view.sliceTo(7);
            sliced.deinit();
        }
        try std.testing.expectEqual(before, pool.getNodesInUse());
    }
}

// set takes ownership only on success; setValue/push errdefer the view for the OOM path.
test "memory_safety: composite list views pushValue should not double-free on OOM" {
    const newval: Checkpoint.Type = .{ .epoch = 99, .root = @as([32]u8, @splat(0xee)) };

    inline for (fixedListTypes(Checkpoint, 16)) |ListType| {
        var list: ListType.Type = .empty;
        defer list.deinit(std.testing.allocator);
        for (0..3) |i| try list.append(std.testing.allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

        var backing = DoubleFreeDetectAllocator.init(std.testing.allocator, std.math.maxInt(usize));
        defer backing.deinit();

        try std.testing.checkAllAllocationFailures(backing.allocator(), struct {
            fn run(allocator: std.mem.Allocator, value: *const ListType.Type) !void {
                var pool = try Node.Pool.init(.{
                    .page_allocator = std.testing.allocator,
                    .allocator = allocator,
                    .pool_size = 256,
                });
                defer pool.deinit();

                var view = try ListType.TreeView.fromValue(allocator, &pool, value);
                defer view.deinit();

                try view.pushValue(&newval);
            }
        }.run, .{&list});
        try std.testing.expect(!backing.double_free);
        try std.testing.expectEqual(@as(usize, 0), backing.live.count());
    }
}

test "memory_safety: composite list views commit should not double-free on OOM" {
    const newval: Checkpoint.Type = .{ .epoch = 99, .root = @as([32]u8, @splat(0xee)) };
    // Five elements in the progressive list fill subtrees 0 and 1, so the push
    // makes commit extend the spine.
    const commit_cases = .{
        .{ FixedListType(Checkpoint, 16, .{}), @as(usize, 3), .set },
        .{ FixedProgressiveListType(Checkpoint, .{}), @as(usize, 5), .push },
    };

    inline for (commit_cases) |case| {
        const ListType = case[0];
        const initial_len = case[1];
        const op = case[2];

        var list: ListType.Type = .empty;
        defer list.deinit(std.testing.allocator);
        for (0..initial_len) |i| try list.append(std.testing.allocator, .{ .epoch = @intCast(i), .root = @as([32]u8, @splat(@intCast(i))) });

        var backing = DoubleFreeDetectAllocator.init(std.testing.allocator, std.math.maxInt(usize));
        defer backing.deinit();

        try std.testing.checkAllAllocationFailures(backing.allocator(), struct {
            fn run(allocator: std.mem.Allocator, value: *const ListType.Type) !void {
                var pool = try Node.Pool.init(.{
                    .page_allocator = std.testing.allocator,
                    .allocator = allocator,
                    .pool_size = 256,
                });
                defer pool.deinit();

                var view = try ListType.TreeView.fromValue(allocator, &pool, value);
                defer view.deinit();

                switch (op) {
                    .set => try view.setValue(0, &newval),
                    .push => try view.pushValue(&newval),
                    else => comptime unreachable,
                }
                try view.commit();
            }
        }.run, .{&list});
        try std.testing.expect(!backing.double_free);
        try std.testing.expectEqual(@as(usize, 0), backing.live.count());
    }
}
