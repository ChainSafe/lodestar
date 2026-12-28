//! Tests for `bounded_array.zig`.

const std = @import("std");
const testing = std.testing;
const BoundedArray = @import("bounded_array.zig").BoundedArray;

test "count uses the smallest standard width that fits capacity" {
    try testing.expect(@FieldType(BoundedArray(u8, 0), "count") == u8);
    try testing.expect(@FieldType(BoundedArray(u8, 255), "count") == u8);
    try testing.expect(@FieldType(BoundedArray(u8, 256), "count") == u16);
    try testing.expect(@FieldType(BoundedArray(u8, 65535), "count") == u16);
    try testing.expect(@FieldType(BoundedArray(u8, 65536), "count") == u32);
}

test "appendSlice fills capacity across the u8 boundary" {
    inline for (.{ 0, 255, 256 }) |capacity| {
        var a: BoundedArray(u8, capacity) = .{};
        const items: [capacity]u8 = @splat(42);
        try a.appendSlice(&items);
        try a.appendSlice(&.{});
        try testing.expectError(error.Overflow, a.append(1));
        try testing.expectError(error.Overflow, a.appendSlice(&.{1}));
        try testing.expect(a.full());
        try testing.expectEqualSlices(u8, &items, a.constSlice());
    }
}

test "default-constructed is empty" {
    const A = BoundedArray(u32, 4);
    var a: A = .{};
    try testing.expect(a.empty());
    try testing.expect(!a.full());
    try testing.expectEqual(@as(u32, 0), a.count);
    try testing.expectEqual(@as(u32, 4), A.capacity);
    try testing.expectEqual(@as(usize, 0), a.slice().len);
}

test "resize exposes in-place writes and preserves the array on overflow" {
    var a: BoundedArray(u8, 3) = .{};
    try a.append('a');
    @memcpy(a.unusedCapacitySlice(), "bc");
    try testing.expectEqualStrings("a", a.constSlice());
    try a.resize(3);
    try testing.expectEqualStrings("abc", a.constSlice());
    try testing.expectEqual(0, a.unusedCapacitySlice().len);
    try testing.expectError(error.Overflow, a.resize(4));
    try testing.expectError(error.Overflow, a.resize(256));
    try testing.expectEqualStrings("abc", a.constSlice());
    try a.resize(1);
    try testing.expectEqualStrings("a", a.constSlice());
}

test "append rejects an item at capacity without changing the array" {
    var a: BoundedArray(u32, 3) = .{};
    try a.append(10);
    try a.append(20);
    try a.append(30);
    try testing.expect(a.full());
    try testing.expectError(error.Overflow, a.append(40));
    try testing.expectEqualSlices(u32, &.{ 10, 20, 30 }, a.slice());
}

test "appendSlice preserves the prefix and accepts an empty slice at capacity" {
    var a: BoundedArray(u32, 3) = .{};
    a.appendAssumeCapacity(10);
    try testing.expectError(error.Overflow, a.appendSlice(&.{ 20, 30, 40 }));
    try testing.expectEqualSlices(u32, &.{10}, a.constSlice());
    try a.appendSlice(&.{ 20, 30 });
    a.appendSliceAssumeCapacity(&.{});
    try testing.expect(a.full());
    try testing.expectEqualSlices(u32, &.{ 10, 20, 30 }, a.constSlice());
}

test "pop returns null at zero capacity" {
    var a: BoundedArray(u8, 0) = .{};
    try testing.expect(a.pop() == null);
}

test "pop returns elements in LIFO order" {
    var a: BoundedArray(u32, 3) = .{};
    try a.append(10);
    try a.append(20);
    try testing.expectEqual(@as(?u32, 20), a.pop());
    try testing.expectEqual(@as(?u32, 10), a.pop());
    try testing.expectEqual(@as(?u32, null), a.pop());
}

test "orderedRemove shifts trailing elements down" {
    var a: BoundedArray(u32, 4) = .{};
    try a.append(1);
    try a.append(2);
    try a.append(3);
    try a.append(4);
    a.orderedRemove(1);
    try testing.expectEqualSlices(u32, &.{ 1, 3, 4 }, a.slice());
    a.orderedRemove(0);
    try testing.expectEqualSlices(u32, &.{ 3, 4 }, a.slice());
    a.orderedRemove(1);
    try testing.expectEqualSlices(u32, &.{3}, a.slice());
}

test "clear resets count without touching buffer" {
    var a: BoundedArray(u32, 3) = .{};
    try a.append(1);
    try a.append(2);
    a.clear();
    try testing.expect(a.empty());
    try testing.expectEqualSlices(u32, &.{}, a.slice());
}

test "slice allows in-place mutation" {
    var a: BoundedArray(u32, 3) = .{};
    try a.append(1);
    try a.append(2);
    try a.append(3);
    for (a.slice()) |*x| x.* *= 10;
    try testing.expectEqualSlices(u32, &.{ 10, 20, 30 }, a.constSlice());
}

test "constSlice from const receiver returns read-only view" {
    var a: BoundedArray(u32, 3) = .{};
    try a.append(1);
    try a.append(2);
    const ptr: *const BoundedArray(u32, 3) = &a;
    const view = ptr.constSlice();
    try testing.expectEqual(@as(usize, 2), view.len);
    try testing.expectEqualSlices(u32, &.{ 1, 2 }, view);
}

test "struct payload" {
    const Entry = struct { id: u64, value: i32 };
    var a: BoundedArray(Entry, 2) = .{};
    try a.append(.{ .id = 1, .value = -5 });
    try a.append(.{ .id = 2, .value = 7 });
    try testing.expectEqual(@as(u64, 1), a.slice()[0].id);
    try testing.expectEqual(@as(i32, 7), a.slice()[1].value);
}

test "comptime construction" {
    const a = comptime blk: {
        var arr: BoundedArray(u32, 3) = .{};
        try arr.append(1);
        try arr.append(2);
        break :blk arr;
    };
    try testing.expectEqual(@as(u32, 2), a.count);
    try testing.expectEqualSlices(u32, &.{ 1, 2 }, a.constSlice());
}
