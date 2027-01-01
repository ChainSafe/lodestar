const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const LeafRange = @import("lean_xmss").LeafRange;
const LeafUsage = @import("LeafUsage.zig");

test "unreserved count covers the full index space and clips history to a pruned key" {
    var usage = try LeafUsage.init(allocator, 0);
    defer usage.deinit(allocator);
    try testing.expectEqual(@as(u64, 1) << 32, usage.unreservedCount(.all));
    try usage.merge(allocator, &.{
        .{ .first = 0, .last = 10 },
        .{ .first = 15, .last = 16 },
        .{ .first = 19, .last = std.math.maxInt(u32) },
    });
    try testing.expectEqual(6, usage.unreservedCount(.all));
    try testing.expectEqual(4, usage.unreservedCount(try LeafRange.forKey(4)));
    try testing.expectEqual(6, usage.unreservedCount(try LeafRange.forKey(5)));
    try testing.expectEqual(0, usage.unreservedCount(try LeafRange.forKey(3)));
}

test "an oversized import is rejected before allocating or merging duplicates" {
    const incoming = try allocator.alloc(LeafRange, LeafUsage.max_stored_ranges + 1);
    defer allocator.free(incoming);
    @memset(incoming, .{ .first = 0, .last = 0 });
    var usage: LeafUsage = .{};
    try testing.expectError(error.TooManyRanges, usage.merge(testing.failing_allocator, incoming));
    try testing.expectEqual(0, usage.ranges.items.len);
}

test "a full stored history without a prefix cannot insert another range" {
    var usage = try LeafUsage.init(allocator, LeafUsage.max_stored_ranges);
    defer usage.deinit(allocator);
    for (0..LeafUsage.max_stored_ranges) |i| {
        const index: u32 = @intCast(2048 + 2 * i);
        try usage.appendStored(.{ .first = index, .last = index });
    }
    try testing.expectError(error.TooManyRanges, usage.reserveNext(.all));
    try testing.expectEqual(0, try usage.nextLeaf(.all));
}

test "reservations end at imported ranges, subtree boundaries and the end of the key" {
    var usage = try LeafUsage.init(allocator, 0);
    defer usage.deinit(allocator);
    try usage.merge(allocator, &.{
        .{ .first = 37, .last = 45 },
        .{ .first = 60, .last = 62 },
    });
    const leaves = try LeafRange.forKey(11);
    for ([_]LeafRange{
        .{ .first = 0, .last = 36 },
        .{ .first = 46, .last = 59 },
        .{ .first = 63, .last = 1023 },
        .{ .first = 1024, .last = 2047 },
    }) |expected| {
        errdefer std.debug.print("reservation starting at {d}\n", .{expected.first});
        try testing.expectEqual(expected, try usage.reserveNext(leaves));
    }
    try testing.expectError(error.KeyExhausted, usage.reserveNext(leaves));
    try testing.expectEqualSlices(LeafRange, &.{leaves}, usage.ranges.items);
}

test "reservations for a pruned key preserve imported history outside its bounds" {
    var usage = try LeafUsage.init(allocator, 0);
    defer usage.deinit(allocator);
    try usage.merge(allocator, &.{
        .{ .first = 0, .last = 3 },
        .{ .first = 9, .last = 11 },
        .{ .first = 20, .last = 25 },
    });
    const leaves = try LeafRange.forKey(4);
    try testing.expectEqual(LeafRange{ .first = 4, .last = 8 }, try usage.reserveNext(leaves));
    try testing.expectEqual(LeafRange{ .first = 12, .last = 15 }, try usage.reserveNext(leaves));
    try testing.expectError(error.KeyExhausted, usage.reserveNext(leaves));
    try testing.expectEqualSlices(LeafRange, &.{
        leaves,
        .{ .first = 20, .last = 25 },
    }, usage.ranges.items);
}

test "reservations cover exactly the unused leaves for all subsets of the final eight leaves" {
    const last = std.math.maxInt(u32);
    const first = last - 7;
    for (0..256) |mask| {
        errdefer std.debug.print("used leaf mask {x}\n", .{mask});
        var usage = try LeafUsage.init(allocator, 0);
        defer usage.deinit(allocator);
        try usage.merge(allocator, &.{.{ .first = 0, .last = first - 1 }});
        var used: [8]bool = undefined;
        for (&used, 0..) |*bit, i| {
            bit.* = mask >> @intCast(i) & 1 != 0;
            const index = first + @as(u32, @intCast(i));
            if (bit.*) try usage.merge(allocator, &.{.{ .first = index, .last = index }});
        }
        for (0..8) |_| {
            const free = std.mem.findScalar(bool, &used, false) orelse break;
            const batch = try usage.reserveNext(.all);
            try testing.expectEqual(free, batch.first - first);
            const stop = std.mem.findScalarPos(bool, &used, free, true) orelse used.len;
            try testing.expectEqual(stop - 1, batch.last - first);
            @memset(used[free..stop], true);
        }
        try testing.expectError(error.KeyExhausted, usage.reserveNext(.all));
        try testing.expectEqualSlices(LeafRange, &.{.all}, usage.ranges.items);
    }
}
