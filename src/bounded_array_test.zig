//! Tests for `bounded_array.zig`.

const std = @import("std");
const testing = std.testing;
const BoundedArray = @import("bounded_array.zig").BoundedArray;

test "BoundedArray push, pop, orderedRemove, clear, and slices" {
    const A = BoundedArray(u32, 4);
    var a: A = .{};
    try testing.expect(a.empty());
    try testing.expect(!a.full());
    try testing.expectEqual(@as(u32, 0), a.count);
    try testing.expectEqual(@as(u32, 4), A.capacity);
    try testing.expectEqual(@as(usize, 0), a.slice().len);
    try testing.expectEqual(@as(?u32, null), a.pop());

    for ([_]u32{ 1, 2, 3, 4 }) |v| a.push(v);
    try testing.expect(a.full());
    try testing.expectEqualSlices(u32, &.{ 1, 2, 3, 4 }, a.slice());

    a.orderedRemove(1);
    try testing.expectEqualSlices(u32, &.{ 1, 3, 4 }, a.slice());
    a.orderedRemove(0);
    try testing.expectEqualSlices(u32, &.{ 3, 4 }, a.slice());
    a.orderedRemove(1);
    try testing.expectEqualSlices(u32, &.{3}, a.slice());

    for (a.slice()) |*x| x.* *= 10;
    const ptr: *const A = &a;
    try testing.expectEqualSlices(u32, &.{30}, ptr.constSlice());

    try testing.expectEqual(@as(?u32, 30), a.pop());
    try testing.expectEqual(@as(?u32, null), a.pop());

    a.push(10);
    a.push(20);
    a.clear();
    try testing.expect(a.empty());
    try testing.expectEqualSlices(u32, &.{}, a.slice());
}

test "BoundedArray struct payload and comptime construction" {
    const Entry = struct { id: u64, value: i32 };
    var a: BoundedArray(Entry, 2) = .{};
    a.push(.{ .id = 1, .value = -5 });
    a.push(.{ .id = 2, .value = 7 });
    try testing.expectEqual(@as(u64, 1), a.slice()[0].id);
    try testing.expectEqual(@as(i32, 7), a.slice()[1].value);

    const ct = comptime blk: {
        var arr: BoundedArray(u32, 3) = .{};
        arr.push(1);
        arr.push(2);
        break :blk arr;
    };
    try testing.expectEqual(@as(u32, 2), ct.count);
    try testing.expectEqualSlices(u32, &.{ 1, 2 }, ct.constSlice());
}
