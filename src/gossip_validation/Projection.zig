//! Immutable copy of the fork choice block tree, built on the thread that owns fork choice and
//! read by gossip validation threads. A root appears once, with the state of its FULL payload
//! variant. Blocks fork choice no longer treats as known stay as ancestors for the walks.

const std = @import("std");
const constants = @import("constants");
const preset = @import("preset").preset;
const fork_choice = @import("fork_choice");
const Store = fork_choice.Store;
const ExecutionStatus = fork_choice.ExecutionStatus;
const NO_BLOCK = fork_choice.store.NO_BLOCK;

const Projection = @This();

const no_parent = std.math.maxInt(u32);

allocator: std.mem.Allocator,
roots: []const [32]u8,
/// Zero when unknown.
parent_roots: []const [32]u8,
/// Index of the parent block, `no_parent` when it is not in the projection.
parents: []const u32,
slots: []const u64,
known: []const bool,
full_payloads: []const FullPayload,
index: std.AutoHashMapUnmanaged([32]u8, u32),

pub const Block = struct {
    root: [32]u8,
    parent_root: [32]u8,
    slot: u64,
    /// The finalized block or a descendant of it, the blocks fork choice knows.
    known: bool = true,
    full_payload: FullPayload = .absent,
};

/// The FULL payload variant of a block in fork choice, which gloas attestations voting for the
/// payload depend on: absent until the payload is imported, then by its execution status.
pub const FullPayload = enum(u8) { absent = 0, valid = 1, syncing = 2, invalid = 3 };

/// A parent must sit at a lower slot than its child, so every walk down the tree ends.
pub fn init(allocator: std.mem.Allocator, blocks: []const Block) !Projection {
    if (blocks.len >= no_parent) return error.TooManyBlocks;

    const roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(roots);

    const parent_roots = try allocator.alloc([32]u8, blocks.len);
    errdefer allocator.free(parent_roots);

    const parents = try allocator.alloc(u32, blocks.len);
    errdefer allocator.free(parents);

    const slots = try allocator.alloc(u64, blocks.len);
    errdefer allocator.free(slots);

    const known = try allocator.alloc(bool, blocks.len);
    errdefer allocator.free(known);

    const full_payloads = try allocator.alloc(FullPayload, blocks.len);
    errdefer allocator.free(full_payloads);

    var index: std.AutoHashMapUnmanaged([32]u8, u32) = .empty;
    errdefer index.deinit(allocator);
    try index.ensureTotalCapacity(allocator, @intCast(blocks.len));

    for (blocks, 0..) |block, i| {
        roots[i] = block.root;
        parent_roots[i] = block.parent_root;
        slots[i] = block.slot;
        known[i] = block.known;
        full_payloads[i] = block.full_payload;
        const entry = index.getOrPutAssumeCapacity(block.root);
        if (entry.found_existing) return error.DuplicateRoot;
        entry.value_ptr.* = @intCast(i);
    }
    for (blocks, parents) |block, *parent| {
        parent.* = index.get(block.parent_root) orelse no_parent;
        if (parent.* != no_parent and slots[parent.*] >= block.slot) return error.ParentNotBeforeChild;
    }

    return .{
        .allocator = allocator,
        .roots = roots,
        .parent_roots = parent_roots,
        .parents = parents,
        .slots = slots,
        .known = known,
        .full_payloads = full_payloads,
        .index = index,
    };
}

/// Copies every block of `store`. Reads only its block and payload tables: no provider runs and
/// the head cache is left alone.
pub fn fromStore(allocator: std.mem.Allocator, store: *const Store) !Projection {
    const n = store.blockCount();
    const blocks = try allocator.alloc(Block, n);
    defer allocator.free(blocks);

    // Per block, the execution status of its `.pending` and `.empty` nodes, then of its `.full` node.
    const exec = try allocator.alloc([2]ExecutionStatus, n);
    defer allocator.free(exec);

    const roots = store.blocks.items(.root);
    const parents = store.blocks.items(.parent);
    const parent_statuses = store.blocks.items(.parent_payload_status);
    const slots = store.blocks.items(.slot);
    const forks = store.blocks.items(.fork);
    const own_payloads = store.blocks.items(.own_payload);
    const finalized_slot = store.finalized_checkpoint.epoch * preset.SLOTS_PER_EPOCH;
    const finalized = store.blockIndex(store.finalized_checkpoint.root) orelse NO_BLOCK;
    for (blocks, exec, 0..) |*block, *status, i| {
        const parent = parents[i];
        std.debug.assert(parent == NO_BLOCK or parent < i);
        const gloas = forks[i].gte(.gloas);
        // As `head.zig` derives it: a node stands on the node it hangs from plus, before Gloas
        // and for `.full` nodes, the block's own payload.
        const base = if (parent == NO_BLOCK) store.root_base_status else exec[parent][@intFromBool(parent_statuses[i] == .full)];
        const with_own = base.worst(store.ownPayloadStatus(@intCast(i)));
        status.* = .{ if (gloas) base else with_own, with_own };
        block.* = .{
            .root = roots[i],
            .parent_root = if (parent == NO_BLOCK) store.root_parent_root else roots[parent],
            .slot = slots[i],
            // As `head.zig` derives `finalized_descendant`: at or below the finalized epoch start
            // only the finalized block counts, above it a block takes its parent's answer.
            .known = if (slots[i] <= finalized_slot or parent == NO_BLOCK) i == finalized else blocks[parent].known,
            .full_payload = if (gloas and own_payloads[i] == fork_choice.store.NO_PAYLOAD) .absent else switch (with_own) {
                .pre_merge, .valid => .valid,
                .syncing => .syncing,
                .invalid => .invalid,
            },
        };
    }
    return init(allocator, blocks);
}

pub fn deinit(self: *Projection) void {
    self.index.deinit(self.allocator);
    self.allocator.free(self.roots);
    self.allocator.free(self.parent_roots);
    self.allocator.free(self.parents);
    self.allocator.free(self.slots);
    self.allocator.free(self.known);
    self.allocator.free(self.full_payloads);
    self.* = undefined;
}

/// A block fork choice knows.
pub fn find(self: *const Projection, root: *const [32]u8) ?u32 {
    const i = self.index.get(root.*) orelse return null;
    return if (self.known[i]) i else null;
}

/// Spec `get_ancestor`: the root of the latest block at or below `slot` on the chain of `start`.
/// Null when that block is older than the projection and not the parent of its first block.
fn ancestorRoot(self: *const Projection, start: u32, slot: u64) ?[32]u8 {
    var i = start;
    while (self.slots[i] > slot) {
        const parent = self.parents[i];
        if (parent == no_parent) {
            // A parent sits below its child, so the child right after `slot` names the answer.
            const named = self.slots[i] == slot + 1 and !std.mem.eql(u8, &self.parent_roots[i], &constants.ZERO_HASH);
            return if (named) self.parent_roots[i] else null;
        }
        i = parent;
    }
    return self.roots[i];
}

/// The target root of the block's own epoch: its checkpoint block for that epoch.
pub fn targetRoot(self: *const Projection, block: u32) ?[32]u8 {
    const slot = self.slots[block];
    return self.ancestorRoot(block, slot - slot % preset.SLOTS_PER_EPOCH);
}

/// Spec `get_shuffling_dependent_root` of a message in `message_epoch` voting for `block`.
pub fn shufflingDependentRoot(self: *const Projection, block: u32, message_epoch: u64) ?[32]u8 {
    return self.ancestorRoot(block, fork_choice.store.computeShufflingDependentSlot(message_epoch));
}

test {
    _ = @import("projection_test.zig");
}
