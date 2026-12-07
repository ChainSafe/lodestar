const std = @import("std");
const assert = std.debug.assert;
pub const none = std.math.maxInt(u32);
pub const Link = struct { previous_index: u32 = none, next_index: u32 = none, linked: bool = false };

/// A list over caller-owned rows of `T`, threaded through each row's `link` field.
/// Links belong to stable, startup-allocated rows. Remove a row before reusing it.
pub fn LinkedList(comptime T: type, comptime link: std.meta.FieldEnum(T)) type {
    const field = @tagName(link);
    comptime assert(@FieldType(T, field) == Link);

    return struct {
        head_index: u32 = none,
        tail_index: u32 = none,
        len: usize = 0,

        const Self = @This();

        fn linkOf(rows: []T, index: u32) *Link {
            return &@field(rows[index], field);
        }

        pub fn append(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(!node.linked);
            node.* = .{ .previous_index = self.tail_index, .linked = true };
            if (self.tail_index != none) linkOf(rows, self.tail_index).next_index = index else self.head_index = index;
            self.tail_index = index;
            self.len += 1;
        }

        pub fn prepend(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(!node.linked);
            node.* = .{ .next_index = self.head_index, .linked = true };
            if (self.head_index != none) linkOf(rows, self.head_index).previous_index = index else self.tail_index = index;
            self.head_index = index;
            self.len += 1;
        }

        pub fn remove(self: *Self, rows: []T, index: u32) void {
            const node = linkOf(rows, index);
            assert(node.linked and self.len > 0);
            if (node.previous_index != none) linkOf(rows, node.previous_index).next_index = node.next_index else {
                assert(self.head_index == index);
                self.head_index = node.next_index;
            }
            if (node.next_index != none) linkOf(rows, node.next_index).previous_index = node.previous_index else {
                assert(self.tail_index == index);
                self.tail_index = node.previous_index;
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
            if (self.head_index == none) return null;
            const index = self.head_index;
            self.remove(rows, index);
            return index;
        }
    };
}

test {
    _ = @import("index_list_test.zig");
}
