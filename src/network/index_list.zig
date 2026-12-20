const std = @import("std");
const assert = std.debug.assert;
pub const none = std.math.maxInt(u32);
pub const Link = struct { previous: u32 = none, next: u32 = none, linked: bool = false };

/// A list over caller-owned rows of `T`, threaded through each row's `link` field.
/// Links belong to stable, startup-allocated rows. Remove a row before reusing it.
pub fn LinkedList(comptime T: type, comptime link: std.meta.FieldEnum(T)) type {
    const field = @tagName(link);
    comptime assert(@FieldType(T, field) == Link);

    return struct {
        head: u32 = none,
        tail: u32 = none,
        len: usize = 0,

        const Self = @This();

        fn linkOf(rows: []T, index: u32) *Link {
            return &@field(rows[index], field);
        }

        pub fn append(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(!node.linked);
            node.* = .{ .previous = self.tail, .linked = true };
            if (self.tail != none) linkOf(rows, self.tail).next = index else self.head = index;
            self.tail = index;
            self.len += 1;
        }

        pub fn prepend(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(!node.linked);
            node.* = .{ .next = self.head, .linked = true };
            if (self.head != none) linkOf(rows, self.head).previous = index else self.tail = index;
            self.head = index;
            self.len += 1;
        }

        pub fn remove(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(node.linked and self.len > 0);
            if (node.previous != none) linkOf(rows, node.previous).next = node.next else {
                assert(self.head == index);
                self.head = node.next;
            }
            if (node.next != none) linkOf(rows, node.next).previous = node.previous else {
                assert(self.tail == index);
                self.tail = node.previous;
            }
            self.len -= 1;
            node.* = .{};
        }

        /// Appends when the row is not linked. Returns whether it appended. Ready-list marks are idempotent.
        pub fn insert(self: *Self, rows: []T, index: u32) bool {
            if (linkOf(rows, index).linked) return false;
            self.append(rows, index);
            return true;
        }

        pub fn pop(self: *Self, rows: []T) ?u32 {
            if (self.head == none) return null;
            const index = self.head;
            self.remove(rows, index);
            return index;
        }
    };
}

test {
    _ = @import("index_list_test.zig");
}
