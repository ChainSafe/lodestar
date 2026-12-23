const std = @import("std");
const l = @import("index_list.zig");

test "index lists unlink ends and middle and reuse independent memberships" {
    const Entry = struct { a: l.Link = .{}, b: l.Link = .{} };
    var entries: [3]Entry = @splat(.{});
    var first: l.LinkedList(Entry, .a) = .{};
    var second: l.LinkedList(Entry, .b) = .{};
    first.append(&entries, 1);
    first.prepend(&entries, 0);
    first.append(&entries, 2);
    second.append(&entries, 1);
    first.remove(&entries, 2);
    try std.testing.expectEqual(@as(u32, 1), first.tail);
    try std.testing.expectEqual(l.none, entries[1].a.next);
    first.append(&entries, 2);
    first.remove(&entries, 1);
    try std.testing.expectEqual(@as(u32, 0), first.pop(&entries).?);
    try std.testing.expectEqual(@as(u32, 2), first.pop(&entries).?);
    try std.testing.expect(first.pop(&entries) == null);
    try std.testing.expectEqual(@as(u32, 1), second.pop(&entries).?);
    first.append(&entries, 1);
    try std.testing.expectEqual(@as(u32, 1), first.pop(&entries).?);
}

test "index list inserts are idempotent and report membership" {
    const Entry = struct { a: l.Link = .{} };
    var entries: [2]Entry = @splat(.{});
    var list: l.LinkedList(Entry, .a) = .{};
    try std.testing.expect(!entries[1].a.linked);
    try std.testing.expect(list.insert(&entries, 1));
    try std.testing.expect(!list.insert(&entries, 1));
    try std.testing.expect(entries[1].a.linked);
    try std.testing.expectEqual(@as(usize, 1), list.len);
    try std.testing.expectEqual(@as(u32, 1), list.pop(&entries).?);
    try std.testing.expect(!entries[1].a.linked);
}
