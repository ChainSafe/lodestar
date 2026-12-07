//! Immutable block tree snapshot that gossip workers query in place of fork choice: the blocks
//! within the gossip window, each linked to its parent when the parent is also in the window.

const std = @import("std");

const Projection = @This();

roots: [][32]u8,
slots: []u64,
parents: []u32,

pub const none = std.math.maxInt(u32);

pub const Block = struct {
    root: [32]u8,
    slot: u64,
    parent_root: [32]u8,
};

/// Copies `blocks`; a block whose parent is not among them becomes a root of the projection.
pub fn init(allocator: std.mem.Allocator, blocks: []const Block) !Projection {
    std.debug.assert(blocks.len < none);

    const roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(roots);

    const slots = try allocator.alloc(u64, blocks.len);
    errdefer allocator.free(slots);

    const parents = try allocator.alloc(u32, blocks.len);
    errdefer allocator.free(parents);

    for (blocks, roots, slots) |block, *root, *slot| {
        root.* = block.root;
        slot.* = block.slot;
    }
    const self: Projection = .{ .roots = roots, .slots = slots, .parents = parents };
    for (blocks, parents) |block, *parent| parent.* = self.find(&block.parent_root) orelse none;
    return self;
}

pub fn deinit(self: *Projection, allocator: std.mem.Allocator) void {
    allocator.free(self.roots);
    allocator.free(self.slots);
    allocator.free(self.parents);
    self.* = undefined;
}

pub fn find(self: *const Projection, root: *const [32]u8) ?u32 {
    var i = self.roots.len;
    while (i > 0) {
        i -= 1;
        if (std.mem.eql(u8, &self.roots[i], root)) return @intCast(i);
    }
    return null;
}

/// Root of the latest block at or before `slot` on the chain of `index`, or null when that block
/// is outside the projection.
pub fn ancestorAt(self: *const Projection, index: u32, slot: u64) ?[32]u8 {
    var i = index;
    while (self.slots[i] > slot) {
        const parent = self.parents[i];
        if (parent == none) return null;
        std.debug.assert(self.slots[parent] < self.slots[i]);
        i = parent;
    }
    return self.roots[i];
}

test {
    _ = @import("projection_test.zig");
}
