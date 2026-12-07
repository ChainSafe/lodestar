const std = @import("std");
const l = @import("index_list.zig");

test "index lists unlink ends and middle and reuse independent memberships" {
    const Row = struct { a: l.Link = .{}, b: l.Link = .{} };
    var rows: [3]Row = @splat(.{});
    var first: l.LinkedList(Row, .a) = .{};
    var second: l.LinkedList(Row, .b) = .{};
    first.append(&rows, 1);
    first.prepend(&rows, 0);
    first.append(&rows, 2);
    second.append(&rows, 1);
    first.remove(&rows, 1);
    try std.testing.expectEqual(@as(u32, 0), first.pop(&rows).?);
    try std.testing.expectEqual(@as(u32, 2), first.pop(&rows).?);
    try std.testing.expect(first.pop(&rows) == null);
    try std.testing.expectEqual(@as(u32, 1), second.pop(&rows).?);
    first.append(&rows, 1);
    try std.testing.expectEqual(@as(u32, 1), first.pop(&rows).?);
}

test "index list inserts are idempotent and report membership" {
    const Row = struct { a: l.Link = .{} };
    var rows: [2]Row = @splat(.{});
    var list: l.LinkedList(Row, .a) = .{};
    try std.testing.expect(!rows[1].a.linked);
    try std.testing.expect(list.insert(&rows, 1));
    try std.testing.expect(!list.insert(&rows, 1));
    try std.testing.expect(rows[1].a.linked);
    try std.testing.expectEqual(@as(usize, 1), list.len);
    try std.testing.expectEqual(@as(u32, 1), list.pop(&rows).?);
    try std.testing.expect(!rows[1].a.linked);
}
