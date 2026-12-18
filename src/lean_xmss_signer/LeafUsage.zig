//! `LeafUsage` combines imported history with local reservations.
//! Imported ranges can leave gaps, so each reservation starts at the
//! first free leaf in the key's range.

const std = @import("std");
const Allocator = std.mem.Allocator;
const LeafRange = @import("lean_xmss").LeafRange;
const LeafUsage = @This();

pub const max_import_ranges = 1 << 20;
// Sequential signing needs at most one extra range. Once a range covers
// the key's first leaf, each new reservation extends that range.
pub const max_stored_ranges = max_import_ranges + 1;

// Ranges are sorted and inclusive. Overlapping or adjacent ranges share one entry.
ranges: std.ArrayList(LeafRange) = .empty,

pub fn init(allocator: Allocator, count: usize) !LeafUsage {
    std.debug.assert(count <= max_stored_ranges);
    return .{ .ranges = try .initCapacity(allocator, @min(count + 1, max_stored_ranges)) };
}

pub fn deinit(self: *LeafUsage, allocator: Allocator) void {
    self.ranges.deinit(allocator);
}

pub fn appendStored(self: *LeafUsage, range: LeafRange) !void {
    if (range.first > range.last) return error.InvalidSignerState;
    if (self.ranges.last()) |prev| {
        if (range.first <= prev.last +| 1) return error.InvalidSignerState;
    }
    self.ranges.appendAssumeCapacity(range);
}

pub fn checkPrefix(self: *const LeafUsage, first: u32) !void {
    if (self.ranges.items.len <= max_import_ranges) return;
    for (self.ranges.items) |range| {
        if (range.first > first) break;
        if (range.last >= first) return;
    }
    return error.TooManyRanges;
}

fn before(_: void, a: LeafRange, b: LeafRange) bool {
    return a.first < b.first;
}

pub fn merge(self: *LeafUsage, allocator: Allocator, incoming: []const LeafRange) !void {
    if (incoming.len > max_stored_ranges) return error.TooManyRanges;
    for (incoming) |range| {
        if (range.first > range.last) return error.InvalidRange;
    }
    try self.ranges.ensureTotalCapacityPrecise(allocator, self.ranges.items.len + incoming.len + 1);
    self.ranges.appendSliceAssumeCapacity(incoming);
    std.sort.heap(LeafRange, self.ranges.items, {}, before);
    var count: usize = 0;
    for (self.ranges.items) |range| {
        if (count != 0) {
            const prev = &self.ranges.items[count - 1];
            if (range.first <= prev.last +| 1) {
                prev.last = @max(prev.last, range.last);
                continue;
            }
        }
        self.ranges.items[count] = range;
        count += 1;
    }
    self.ranges.shrinkRetainingCapacity(count);
    if (count > max_stored_ranges) return error.TooManyRanges;
}

pub fn unreservedCount(self: *const LeafUsage, leaves: LeafRange) u64 {
    var count = @as(u64, leaves.last) - leaves.first + 1;
    for (self.ranges.items) |range| {
        if (range.first > leaves.last) break;
        if (range.last < leaves.first) continue;
        const first = @max(range.first, leaves.first);
        const last = @min(range.last, leaves.last);
        count -= @as(u64, last) - first + 1;
    }
    return count;
}

pub fn nextGap(self: *const LeafUsage, leaves: LeafRange) error{KeyExhausted}!struct { first: u32, position: usize } {
    const ranges = self.ranges.items;
    var first = leaves.first;
    var i: usize = 0;
    while (i < ranges.len and ranges[i].first <= first) : (i += 1) {
        if (ranges[i].last >= leaves.last) return error.KeyExhausted;
        first = @max(first, ranges[i].last + 1);
    }

    return .{ .first = first, .position = i };
}

/// Stop at the subtree boundary or just before the next used leaf.
/// Even when two stored ranges join, return only the newly reserved leaves.
pub fn reserveNext(self: *LeafUsage, leaves: LeafRange) !LeafRange {
    const gap = try self.nextGap(leaves);
    const first = gap.first;
    const i = gap.position;
    const ranges = self.ranges.items;
    const subtree = leaves.subtreeContaining(first);
    const end = if (i == ranges.len) subtree.last else @min(subtree.last, ranges[i].first - 1);
    const reserved: LeafRange = .{ .first = first, .last = end };
    const joins_left = i > 0 and ranges[i - 1].last + 1 == first;
    const joins_right = i < ranges.len and end + 1 == ranges[i].first;
    if (joins_left) {
        ranges[i - 1].last = if (joins_right) self.ranges.orderedRemove(i).last else end;
    } else if (joins_right) {
        ranges[i].first = first;
    } else {
        if (ranges.len == max_stored_ranges) return error.TooManyRanges;
        self.ranges.insertAssumeCapacity(i, reserved);
    }
    return reserved;
}

test {
    _ = @import("LeafUsage_test.zig");
}
