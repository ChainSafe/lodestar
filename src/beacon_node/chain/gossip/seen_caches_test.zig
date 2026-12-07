const std = @import("std");
const SeenCaches = @import("SeenCaches.zig");

test "markAttester reports the first mark only" {
    const seen = try SeenCaches.create(std.testing.allocator, 3, 130);
    defer seen.unref();

    try std.testing.expect(try seen.markAttester(129));
    try std.testing.expect(!try seen.markAttester(129));
    try std.testing.expect(seen.isAttesterSeen(129));
    try std.testing.expect(!seen.isAttesterSeen(128));
    try std.testing.expectError(error.ValidatorIndexOutOfRange, seen.markAttester(192));
}

test "acceptAggregate ignores aggregates covered by an accepted one" {
    const io = std.testing.io;
    const seen = try SeenCaches.create(std.testing.allocator, 3, 64);
    defer seen.unref();
    const key: SeenCaches.AggregateKey = .{ .data_root = @splat(7), .committees = 1 };
    const other: SeenCaches.AggregateKey = .{ .data_root = @splat(7), .committees = 2 };

    try std.testing.expectEqual(0, try seen.acceptAggregate(io, key, &.{0b0011}));
    try std.testing.expectEqual(null, try seen.acceptAggregate(io, key, &.{0b0001}));
    try std.testing.expectEqual(1, try seen.acceptAggregate(io, key, &.{0b0110}));
    try std.testing.expectEqual(null, try seen.acceptAggregate(io, key, &.{0b0010}));
    try std.testing.expectEqual(2, try seen.acceptAggregate(io, other, &.{0b0001}));
}
