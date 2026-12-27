//! Shared setup for the Gloas fork choice properties: a `Store` on a small block tree, and the
//! tree's own record of parents, which properties walk to check a rule without asking the store.
//! Block roots, payload hashes and vote targets are concrete, so the store's hash maps see
//! concrete keys.

const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
pub const config = @import("config").mainnet.config;
pub const preset = @import("preset").preset;

pub const Store = fc.Store;
pub const Root = fc.store.Root;
pub const Node = fc.ForkChoiceNode;
pub const Checkpoint = fc.Checkpoint;
pub const ExecutionStatus = fc.ExecutionStatus;

pub const SPE = preset.SLOTS_PER_EPOCH;
pub const unit = preset.EFFECTIVE_BALANCE_INCREMENT;
pub const slot_ms = config.chain.SLOT_DURATION_MS;
pub const anchor_slot = config.chain.GLOAS_FORK_EPOCH * SPE;
/// Two epochs after the anchor, so every shuffling dependent root is in the store.
pub const t = anchor_slot + 2 * SPE;
/// Hash of the payload the anchor builds on, which has no block in the store.
pub const base_hash: Root = @splat(0xee);

pub const validator_count = 4;
pub const max_blocks = 8;

/// Justified balance of each validator in increments. Set before `Tree.init`.
pub var increments: [validator_count]u16 = @splat(32);
var buffer: [1 << 20]u8 align(64) = undefined;
var fba: std.heap.FixedBufferAllocator = undefined;

pub fn inSlotCommittee(slot: u64, validator: u64) bool {
    return validator % 2 == slot % 2;
}

fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!fc.JustifiedBalances {
    const values = try allocator.dupe(u16, &increments);
    errdefer allocator.free(values);
    return .{ .effective_balance_increments = values, .active_unslashed = try std.bit_set.Dynamic.initFull(allocator, values.len) };
}

fn slotCommitteeMembers(_: *anyopaque, allocator: std.mem.Allocator, _: Root, slot: u64, out: *std.ArrayList(u64)) anyerror!void {
    for (0..validator_count) |v| {
        if (inSlotCommittee(slot, v)) try out.append(allocator, v);
    }
}

const vtable: fc.StateProvider.VTable = .{ .justifiedBalances = justifiedBalances, .slotCommitteeMembers = slotCommitteeMembers };

pub fn rootOf(block: u8) Root {
    return @splat(block + 1);
}

pub fn hashOf(block: u8) Root {
    return @splat(block + 0x41);
}

/// A symbolic choice below `count`, concrete on each path, so loops and the store's hash maps
/// see concrete data. The volatile reads keep the compiler from folding the paths back into the
/// symbol. Every path repeats what follows, so build the shared part of a scenario first.
pub fn choose(comptime name: []const u8, comptime count: u32) u32 {
    const value = p.symbol(name, u32);
    p.assume(value < count);
    var counter: u32 = 0;
    const current: *volatile u32 = &counter;
    for (1..count) |_| {
        if (current.* == value) break;
        current.* += 1;
    }
    return current.*;
}

pub const NewBlock = struct {
    parent: u8,
    slot: u64,
    /// Builds on the parent's `full` node, else on its `empty` node.
    full: bool,
    /// Defaults to the block's index, so no two blocks share a proposer.
    proposer: ?u64 = null,
    /// Checkpoints of the block's post-state. Each defaults to the anchor.
    justified: ?Checkpoint = null,
    finalized: ?Checkpoint = null,
    unrealized_justified: ?Checkpoint = null,
    unrealized_finalized: ?Checkpoint = null,
};

pub const Tree = struct {
    store: Store,
    anchor: Checkpoint,
    count: u8,
    parents: [max_blocks]u8,
    on_full: [max_blocks]bool,
    slots: [max_blocks]u64,

    /// Block 0 is the anchor at `anchor_slot`, justified and finalized, payload not delivered.
    pub fn init() Tree {
        fba = .init(&buffer);
        const root = rootOf(0);
        const anchor: Checkpoint = .{ .epoch = anchor_slot / SPE, .root = root };
        const store = Store.initFromSummary(fba.allocator(), &config, 0, .{
            .root = root,
            .parent_root = @splat(0),
            .slot = anchor_slot,
            .proposer_index = 0,
            .state_root = root,
            .fork = config.forkSeq(anchor_slot),
            .justified_checkpoint = anchor,
            .finalized_checkpoint = anchor,
            .unrealized_justified_checkpoint = anchor,
            .unrealized_finalized_checkpoint = anchor,
            .payload_block_hash = hashOf(0),
            .bid_parent_block_hash = base_hash,
            .execution_status = .syncing,
        }, anchor_slot, .{ .ctx = &increments, .vtable = &vtable }) catch unreachable;
        var tree: Tree = .{ .store = store, .anchor = anchor, .count = 1, .parents = undefined, .on_full = undefined, .slots = undefined };
        tree.parents[0] = 0;
        tree.on_full[0] = false;
        tree.slots[0] = anchor_slot;
        return tree;
    }

    pub fn tick(self: *Tree, time_ms: u64) void {
        self.store.onTick(time_ms) catch unreachable;
    }

    /// Adds block `self.count`, which the caller names by that index from then on.
    pub fn add(self: *Tree, new: NewBlock) u8 {
        self.tryAdd(new) catch unreachable;
        return self.count - 1;
    }

    pub fn tryAdd(self: *Tree, new: NewBlock) !void {
        const index = self.count;
        std.debug.assert(index < max_blocks and new.parent < index);
        const justified = new.justified orelse self.anchor;
        const finalized = new.finalized orelse self.anchor;
        try self.store.onBlockSummary(.{
            .root = rootOf(index),
            .parent_root = rootOf(new.parent),
            .slot = new.slot,
            .proposer_index = new.proposer orelse index,
            .state_root = rootOf(index),
            .fork = config.forkSeq(new.slot),
            .justified_checkpoint = justified,
            .finalized_checkpoint = finalized,
            .unrealized_justified_checkpoint = new.unrealized_justified orelse justified,
            .unrealized_finalized_checkpoint = new.unrealized_finalized orelse finalized,
            .payload_block_hash = hashOf(index),
            .bid_parent_block_hash = if (new.full) hashOf(new.parent) else self.bidParentHash(new.parent),
            .execution_status = .syncing,
        });
        self.parents[index] = new.parent;
        self.on_full[index] = new.full;
        self.slots[index] = new.slot;
        self.count += 1;
    }

    /// Hash of the payload `block`'s `empty` node carries: the nearest payload below the block.
    pub fn bidParentHash(self: *const Tree, block: u8) Root {
        var current = block;
        while (current != 0) : (current = self.parents[current]) {
            if (self.on_full[current]) return hashOf(self.parents[current]);
        }
        return base_hash;
    }

    /// Delivers `block`'s payload envelope with the engine still syncing.
    pub fn deliver(self: *Tree, block: u8) void {
        self.store.onExecutionPayloadEnvelope(rootOf(block), .syncing) catch unreachable;
    }

    /// PTC positions `[first, first + count)` vote on `block`'s payload at the block's slot.
    pub fn ptcVotes(self: *Tree, block: u8, first: u16, count: u16, present: bool, available: bool) void {
        var positions: [preset.PTC_SIZE]u16 = undefined;
        for (0..count) |i| positions[i] = first + @as(u16, @intCast(i));
        self.store.onPtcVotes(rootOf(block), self.slots[block], positions[0..count], present, available) catch unreachable;
    }

    pub fn attestationData(self: *const Tree, block: u8, slot: u64, payload_present: bool) fc.store.AttestationData {
        const epoch = slot / SPE;
        return .{
            .slot = slot,
            .index = @intFromBool(payload_present),
            .beacon_block_root = rootOf(block),
            .source = self.anchor,
            .target = .{ .epoch = epoch, .root = rootOf(self.checkpointBlock(block, epoch)) },
        };
    }

    pub fn vote(self: *Tree, validator: u64, block: u8, slot: u64, payload_present: bool) void {
        const data = self.attestationData(block, slot, payload_present);
        self.store.onAttestationData(&data, &.{validator}, false) catch unreachable;
    }

    /// Marks `validator` as equivocating with a double vote in the previous slot.
    pub fn slash(self: *Tree, validator: u64) void {
        const slot = self.store.currentSlot() - 1;
        const target: Checkpoint = .{ .epoch = slot / SPE, .root = @splat(0xa1) };
        const data_1: fc.store.AttestationData = .{ .slot = slot, .index = 0, .beacon_block_root = @splat(0xa2), .source = self.anchor, .target = target };
        var data_2 = data_1;
        data_2.beacon_block_root = @splat(0xa3);
        self.store.onAttesterSlashingData(&data_1, &.{validator}, &data_2, &.{validator}) catch unreachable;
    }

    pub fn node(block: u8, payload_status: fc.store.PayloadStatus) Node {
        return .{ .block = block, .payload_status = payload_status };
    }

    /// The node `block` builds on.
    pub fn parentNode(self: *const Tree, block: u8) Node {
        std.debug.assert(block != 0);
        return node(self.parents[block], if (self.on_full[block]) .full else .empty);
    }

    /// Spec `is_ancestor(node, ancestor)` from the tree's own record: whether `descendant` is
    /// `ancestor` or builds on it. A `pending` ancestor matches every node of its block.
    pub fn descends(self: *const Tree, descendant: Node, ancestor: Node) bool {
        var current = descendant;
        while (true) {
            if (current.block == ancestor.block) {
                return ancestor.payload_status == .pending or current.payload_status == ancestor.payload_status;
            }
            if (current.block == 0) return false;
            current = self.parentNode(@intCast(current.block));
        }
    }

    /// Spec `get_checkpoint_block`: the newest block of `block`'s chain at or before `epoch`'s start.
    pub fn checkpointBlock(self: *const Tree, block: u8, epoch: u64) u8 {
        var current = block;
        while (current != 0 and self.slots[current] > epoch * SPE) current = self.parents[current];
        return current;
    }

    pub fn head(self: *Tree) Node {
        return self.store.getHead() catch unreachable;
    }

    pub fn weight(self: *Tree, of: Node) u64 {
        return self.store.getWeight(of) catch unreachable;
    }

    pub fn execution(self: *Tree, of: Node) ExecutionStatus {
        return self.store.executionStatus(of) catch unreachable;
    }
};
