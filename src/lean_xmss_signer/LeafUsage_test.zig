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
    try testing.expectEqual(4, usage.unreservedCount(.{ .first = 12, .last = 17 }));
    try testing.expectEqual(6, usage.unreservedCount(.{ .first = 8, .last = 20 }));
    try testing.expectEqual(0, usage.unreservedCount(.{ .first = 4, .last = 8 }));
}

test "reservations end at imported ranges, subtree boundaries and the end of the key" {
    var usage = try LeafUsage.init(allocator, 0);
    defer usage.deinit(allocator);
    try usage.merge(allocator, &.{
        .{ .first = 37, .last = 45 },
        .{ .first = 60, .last = 62 },
    });
    const leaves: LeafRange = .{ .first = 3, .last = 1100 };
    for ([_]LeafRange{
        .{ .first = 3, .last = 36 },
        .{ .first = 46, .last = 59 },
        .{ .first = 63, .last = 1023 },
        .{ .first = 1024, .last = 1100 },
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
    const leaves: LeafRange = .{ .first = 8, .last = 19 };
    try testing.expectEqual(LeafRange{ .first = 8, .last = 8 }, try usage.reserveNext(leaves));
    try testing.expectEqual(LeafRange{ .first = 12, .last = 19 }, try usage.reserveNext(leaves));
    try testing.expectError(error.KeyExhausted, usage.reserveNext(leaves));
    try testing.expectEqualSlices(LeafRange, &.{
        .{ .first = 0, .last = 3 },
        .{ .first = 8, .last = 25 },
    }, usage.ranges.items);
}

test "reservations cover exactly the unused leaves for all subsets of the final eight leaves" {
    const last = std.math.maxInt(u32);
    const leaves: LeafRange = .{ .first = last - 7, .last = last };
    for (0..256) |mask| {
        errdefer std.debug.print("used leaf mask {x}\n", .{mask});
        var usage = try LeafUsage.init(allocator, 0);
        defer usage.deinit(allocator);
        var used: [8]bool = undefined;
        for (&used, 0..) |*bit, i| {
            bit.* = mask >> @intCast(i) & 1 != 0;
            const index = leaves.first + @as(u32, @intCast(i));
            if (bit.*) try usage.merge(allocator, &.{.{ .first = index, .last = index }});
        }
        for (0..8) |_| {
            const free = std.mem.findScalar(bool, &used, false) orelse break;
            const batch = try usage.reserveNext(leaves);
            try testing.expectEqual(free, batch.first - leaves.first);
            const stop = std.mem.findScalarPos(bool, &used, free, true) orelse used.len;
            try testing.expectEqual(stop - 1, batch.last - leaves.first);
            @memset(used[free..stop], true);
        }
        try testing.expectError(error.KeyExhausted, usage.reserveNext(leaves));
        try testing.expectEqualSlices(LeafRange, &.{leaves}, usage.ranges.items);
    }
}
