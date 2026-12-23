//! An array whose length can change at runtime and whose capacity is known
//! at comptime. It stores elements inline and requires no allocator.
//!
//! If the items do not fit, `append` and `appendSlice` return `error.Overflow`
//! without modifying the array.

const std = @import("std");

pub fn BoundedArray(comptime T: type, comptime capacity_: u32) type {
    const Count = if (capacity_ <= std.math.maxInt(u8))
        u8
    else if (capacity_ <= std.math.maxInt(u16))
        u16
    else
        u32;

    return struct {
        buffer: [capacity_]T = undefined,
        count: Count = 0,

        const Self = @This();
        pub const capacity: u32 = capacity_;

        pub fn slice(self: *Self) []T {
            return self.buffer[0..self.count];
        }

        pub fn constSlice(self: *const Self) []const T {
            return self.buffer[0..self.count];
        }

        /// Writable space after the current items. Call resize with the new total length
        /// after writing to include the new items in the array.
        pub fn unusedCapacitySlice(self: *Self) []T {
            return self.buffer[self.count..];
        }

        /// Growing does not initialize new items. Initialize them before reading them.
        /// On overflow the array is unchanged.
        pub fn resize(self: *Self, new_len: usize) error{Overflow}!void {
            if (new_len > capacity) return error.Overflow;
            self.count = @intCast(new_len);
        }

        pub fn full(self: *const Self) bool {
            return self.count == capacity;
        }

        pub fn empty(self: *const Self) bool {
            return self.count == 0;
        }

        pub fn append(self: *Self, item: T) error{Overflow}!void {
            if (self.count >= capacity) return error.Overflow;
            self.appendAssumeCapacity(item);
        }

        /// The array must have room for one more item.
        pub fn appendAssumeCapacity(self: *Self, item: T) void {
            std.debug.assert(!self.full());
            self.buffer[self.count] = item;
            self.count += 1;
        }

        /// Items must not overlap the destination.
        pub fn appendSlice(self: *Self, items: []const T) error{Overflow}!void {
            if (items.len > capacity - self.count) return error.Overflow;
            self.appendSliceAssumeCapacity(items);
        }

        /// Items must fit in the remaining capacity and not overlap the destination.
        pub fn appendSliceAssumeCapacity(self: *Self, items: []const T) void {
            std.debug.assert(items.len <= capacity - self.count);
            @memcpy(self.buffer[self.count..][0..items.len], items);
            self.count += @intCast(items.len);
        }

        pub fn pop(self: *Self) ?T {
            if (capacity == 0 or self.empty()) return null;
            self.count -= 1;
            return self.buffer[self.count];
        }

        pub fn orderedRemove(self: *Self, i: u32) void {
            std.debug.assert(i < self.count);
            var j: u32 = i;
            while (j + 1 < self.count) : (j += 1) {
                self.buffer[j] = self.buffer[j + 1];
            }
            self.count -= 1;
        }

        pub fn clear(self: *Self) void {
            self.count = 0;
        }
    };
}

test {
    _ = @import("bounded_array_test.zig");
}
