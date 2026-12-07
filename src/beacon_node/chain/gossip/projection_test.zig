const std = @import("std");
const Projection = @import("Projection.zig");

fn root(byte: u8) [32]u8 {
    return @splat(byte);
}

test "ancestorAt follows parents and stops at the window edge" {
    // 1 <- 2 <- 4 on the main chain, 2 <- 3 on a fork; 1's parent is outside.
    const blocks = [_]Projection.Block{
        .{ .root = root(1), .slot = 10, .parent_root = root(0) },
        .{ .root = root(2), .slot = 11, .parent_root = root(1) },
        .{ .root = root(3), .slot = 13, .parent_root = root(2) },
        .{ .root = root(4), .slot = 14, .parent_root = root(2) },
    };
    var projection = try Projection.init(std.testing.allocator, &blocks);
    defer projection.deinit(std.testing.allocator);

    const head = projection.find(&root(4)).?;
    try std.testing.expectEqual(root(4), projection.ancestorAt(head, 14).?);
    try std.testing.expectEqual(root(2), projection.ancestorAt(head, 13).?);
    try std.testing.expectEqual(root(1), projection.ancestorAt(head, 10).?);
    try std.testing.expectEqual(null, projection.ancestorAt(head, 9));
    try std.testing.expectEqual(root(3), projection.ancestorAt(projection.find(&root(3)).?, 13).?);
    try std.testing.expectEqual(null, projection.find(&root(0)));
}
