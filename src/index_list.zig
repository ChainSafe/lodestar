const std = @import("std");
const assert = std.debug.assert;
pub const none = std.math.maxInt(u32);
pub const Link = struct { previous: u32 = none, next: u32 = none, linked: bool = false };

/// An intrusive list of caller-owned entries of type `T`. Each entry stores its links
/// in the field selected by `link`. Allocate entries at startup, keep their indices
/// stable, and remove each entry from the list before reusing it.
pub fn LinkedList(comptime T: type, comptime link: std.meta.FieldEnum(T)) type {
    const field = @tagName(link);
    comptime assert(@FieldType(T, field) == Link);

    return struct {
        head: u32 = none,
        tail: u32 = none,
        len: usize = 0,

        const Self = @This();

        fn linkOf(entries: []T, index: u32) *Link {
            return &@field(entries[index], field);
        }

        pub fn append(self: *Self, entries: []T, index: u32) void {
            const node = linkOf(entries, index);
            assert(!node.linked);
            node.* = .{ .previous = self.tail, .linked = true };
            if (self.tail != none) linkOf(entries, self.tail).next = index else self.head = index;
            self.tail = index;
            self.len += 1;
        }

        pub fn prepend(self: *Self, entries: []T, index: u32) void {
            const node = linkOf(entries, index);
            assert(!node.linked);
            node.* = .{ .next = self.head, .linked = true };
            if (self.head != none) linkOf(entries, self.head).previous = index else self.tail = index;
            self.head = index;
            self.len += 1;
        }

        /// The entry at `index` must be linked to this list instance.
        pub fn remove(self: *Self, entries: []T, index: u32) void {
            const node = linkOf(entries, index);
            assert(node.linked and self.len > 0);
            if (node.previous != none) linkOf(entries, node.previous).next = node.next else {
                assert(self.head == index);
                self.head = node.next;
            }
            if (node.next != none) linkOf(entries, node.next).previous = node.previous else {
                assert(self.tail == index);
                self.tail = node.previous;
            }
            self.len -= 1;
            node.* = .{};
        }

        /// Appends the entry and returns `true`, or returns `false` if it is already linked.
        pub fn insert(self: *Self, entries: []T, index: u32) bool {
            if (linkOf(entries, index).linked) return false;
            self.append(entries, index);
            return true;
        }

        pub fn pop(self: *Self, entries: []T) ?u32 {
            if (self.head == none) return null;
            const index = self.head;
            self.remove(entries, index);
            return index;
        }
    };
}

test {
    _ = @import("index_list_test.zig");
}
