//! `LeafUsage` combines imported history with local reservations.
//! Imported ranges can leave gaps, so each reservation starts at the
//! first free leaf in the key's range.

const std = @import("std");
const Allocator = std.mem.Allocator;
const LeafRange = @import("lean_xmss").LeafRange;
const LeafUsage = @This();

const max_import_ranges = 1 << 20;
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

fn before(_: void, a: LeafRange, b: LeafRange) bool {
    return a.first < b.first;
}

pub fn merge(self: *LeafUsage, allocator: Allocator, incoming: []const LeafRange) !void {
    if (incoming.len == 0) return;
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
    if (count > max_stored_ranges or (count == max_stored_ranges and self.ranges.items[0].first != 0))
        return error.TooManyRanges;
}

pub fn unreservedCount(self: *const LeafUsage, leaves: LeafRange) u64 {
    std.debug.assert(leaves.isKeyRange());
    var count = @as(u64, leaves.last) + 1;
    for (self.ranges.items) |range| {
        if (range.first > leaves.last) break;
        const last = @min(range.last, leaves.last);
        count -= @as(u64, last) - range.first + 1;
    }
    return count;
}

pub fn nextLeaf(self: *const LeafUsage, leaves: LeafRange) error{KeyExhausted}!u32 {
    std.debug.assert(leaves.isKeyRange());
    const ranges = self.ranges.items;
    if (ranges.len == 0 or ranges[0].first != 0) return 0;
    if (ranges[0].last >= leaves.last) return error.KeyExhausted;
    return ranges[0].last + 1;
}

/// Stop at the subtree boundary or just before the next used leaf.
/// Even when two stored ranges join, return only the newly reserved leaves.
pub fn reserveNext(self: *LeafUsage, leaves: LeafRange) !LeafRange {
    const first = try self.nextLeaf(leaves);
    const ranges = self.ranges.items;
    const has_prefix = first != 0;
    const next: usize = @intFromBool(has_prefix);
    const subtree = leaves.subtreeContaining(first);
    const end = if (next == ranges.len) subtree.last else @min(subtree.last, ranges[next].first - 1);
    const reserved: LeafRange = .{ .first = first, .last = end };
    const joins_next = next < ranges.len and end + 1 == ranges[next].first;
    if (has_prefix) {
        ranges[0].last = if (joins_next) self.ranges.orderedRemove(1).last else end;
    } else if (joins_next) {
        ranges[0].first = 0;
    } else {
        if (ranges.len == max_stored_ranges) return error.TooManyRanges;
        self.ranges.insertAssumeCapacity(0, reserved);
    }
    return reserved;
}

test {
    _ = @import("leaf_usage_test.zig");
}
