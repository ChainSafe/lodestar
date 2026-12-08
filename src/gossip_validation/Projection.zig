//! Immutable snapshot of the fork choice block tree, built on the thread that owns fork choice
//! and read by gossip validation threads. A root appears once, with the default payload variant
//! of its block and the state of its FULL variant.

const std = @import("std");
const preset = @import("preset").preset;

const Projection = @This();

allocator: std.mem.Allocator,
roots: []const [32]u8,
parent_roots: []const [32]u8,
target_roots: []const [32]u8,
slots: []const u64,
full_payloads: []const FullPayload,
/// Slot of the finalized block. Dependent root walks stop below it, as fork choice does.
finalized_slot: u64,
index: std.AutoHashMapUnmanaged([32]u8, u32),

pub const Block = struct {
    root: [32]u8,
    parent_root: [32]u8,
    target_root: [32]u8,
    slot: u64,
    full_payload: FullPayload = .absent,
};

/// The FULL payload variant of a block in fork choice, which gloas attestations voting for the
/// payload depend on: absent until the payload is imported, then by its execution status.
pub const FullPayload = enum(u8) { absent = 0, valid = 1, syncing = 2, invalid = 3 };

pub const EpochDifference = enum(u1) { current = 0, previous = 1 };

pub fn init(allocator: std.mem.Allocator, blocks: []const Block, finalized_slot: u64) !Projection {
    if (blocks.len > std.math.maxInt(u32)) return error.TooManyBlocks;

    const roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(roots);

    const parent_roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(parent_roots);

    const target_roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(target_roots);

    const slots = try allocator.alloc(u64, blocks.len);
    errdefer allocator.free(slots);

    const full_payloads = try allocator.alloc(FullPayload, blocks.len);
    errdefer allocator.free(full_payloads);

    var index: std.AutoHashMapUnmanaged([32]u8, u32) = .empty;
    errdefer index.deinit(allocator);
    try index.ensureTotalCapacity(allocator, @intCast(blocks.len));

    for (blocks, 0..) |block, i| {
        roots[i] = block.root;
        parent_roots[i] = block.parent_root;
        target_roots[i] = block.target_root;
        slots[i] = block.slot;
        full_payloads[i] = block.full_payload;
        const entry = index.getOrPutAssumeCapacity(block.root);
        if (entry.found_existing) return error.DuplicateRoot;
        entry.value_ptr.* = @intCast(i);
    }

    return .{
        .allocator = allocator,
        .roots = roots,
        .parent_roots = parent_roots,
        .target_roots = target_roots,
        .slots = slots,
        .full_payloads = full_payloads,
        .finalized_slot = finalized_slot,
        .index = index,
    };
}

pub fn deinit(self: *Projection) void {
    self.index.deinit(self.allocator);
    self.allocator.free(self.roots);
    self.allocator.free(self.parent_roots);
    self.allocator.free(self.target_roots);
    self.allocator.free(self.slots);
    self.allocator.free(self.full_payloads);
    self.* = undefined;
}

pub fn find(self: *const Projection, root: *const [32]u8) ?u32 {
    return self.index.get(root.*);
}

/// fork choice `getDependentRoot`: the last block before the start of the epoch
/// `epoch_difference` epochs before the block's epoch. Null where fork choice would need a block
/// outside the projection, the genesis special case included.
pub fn dependentRoot(self: *const Projection, start: u32, epoch_difference: EpochDifference) ?[32]u8 {
    const slot = self.slots[start];
    const epoch_start = slot - slot % preset.SLOTS_PER_EPOCH;
    const back = @as(u64, @backingInt(epoch_difference)) * preset.SLOTS_PER_EPOCH;
    if (epoch_start <= back) return null;
    const before_slot = epoch_start - back;

    var i = start;
    while (self.slots[i] >= self.finalized_slot) {
        if (self.slots[i] < before_slot) return self.roots[i];
        if (self.slots[i] == before_slot) return self.parent_roots[i];
        const own_target = std.mem.eql(u8, &self.roots[i], &self.target_roots[i]);
        const next = if (own_target) &self.parent_roots[i] else &self.target_roots[i];
        const next_index = self.find(next) orelse return null;
        // Blocks come from JavaScript: a tree that does not move to lower slots is not trusted.
        if (self.slots[next_index] >= self.slots[i]) return null;
        i = next_index;
    }
    return null;
}

/// Shuffling dependent root of a message in `message_epoch` voting for the block at `head`, as
/// `getShufflingDependentRoot` computes it. Null when it cannot be resolved from the projection.
pub fn shufflingDependentRoot(self: *const Projection, head: u32, message_epoch: u64) ?[32]u8 {
    const block_epoch = self.slots[head] / preset.SLOTS_PER_EPOCH;
    if (block_epoch == message_epoch) return self.dependentRoot(head, .previous);
    if (block_epoch + 1 == message_epoch) return self.dependentRoot(head, .current);
    if (block_epoch + 1 < message_epoch) return self.roots[head];
    return null;
}

test {
    _ = @import("projection_test.zig");
}
