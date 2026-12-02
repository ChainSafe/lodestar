//! What the SEACAST payload type asks of the chain (`seacast.eth.payload`
//! `assertChain`), answered from tables the network thread owns: a ring of the
//! blocks the host installed, the groups admitted, the slot clock and the node
//! id of each core peer id.
//!
//! Every root, key and slot a method is asked of may be a peer's. Slots are
//! compared with the wall slot before any arithmetic on them.
//!
//! `mode`. `committed`: a block's bid commits its group's descriptor, and the
//! host installs it with the block. `devnet_first_seen`: no bid commits one,
//! every installed block is reported as unknown so that `Codec.check` refuses
//! none for it, and `DevnetFirstSeenDomain` admits groups instead.

const std = @import("std");
const clock = @import("clock");
const seacast = @import("seacast");
const time = @import("../../time.zig");
const SlotClock = @import("../../slot_clock.zig").SlotClock;

const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Bytes32 = seacast.Bytes32;
const NodeId = seacast.NodeId;
const PeerId = seacast.PeerId;
const Timestamp = seacast.Timestamp;
const payload = seacast.eth.payload;

pub const Mode = @import("config.zig").Domain;

pub const Config = struct {
    clock: clock.ClockConfig,
    mode: Mode = .committed,
    peers: u32,
    blocks: u16 = 64,
    groups: u16 = 256,
    /// A group's slot is live for this many slots from its own start.
    live_slots: u8 = 2,
    /// `devnet_first_seen`: the groups admitted for one slot.
    groups_per_slot: u8 = 2,

    pub fn validate(self: *const Config) error{InvalidLimits}!void {
        self.clock.validate() catch return error.InvalidLimits;
        if (self.peers == 0 or self.blocks == 0 or self.live_slots == 0 or self.groups_per_slot == 0) return error.InvalidLimits;
        if (self.groups < 2 * @as(usize, self.groups_per_slot) * self.trackedSlots()) return error.InvalidLimits;
    }

    /// The slots a group may be kept for at one time: the live ones and
    /// those ahead of the wall slot.
    pub fn trackedSlots(self: *const Config) usize {
        return @as(usize, self.live_slots) + future_slots;
    }
};

/// A slot this far ahead of the wall slot is taken: a peer's clock may run
/// ahead of ours within the gossip disparity.
pub const future_slots: u8 = 1;

const resync_ns: u64 = 500 * std.time.ns_per_ms;
const unset_slot: u64 = std.math.maxInt(u64);

const Block = struct {
    root: Bytes32 = @splat(0),
    slot: u64 = unset_slot,
    group_id: ?Bytes32 = null,
    key: Bytes32 = @splat(0),
};

const Group = struct {
    key: Bytes32 = @splat(0),
    slot: u64 = unset_slot,
    /// The node whose chunk admitted the group. Null: a group this node published.
    admitter: ?NodeId = null,
    /// A chunk of the group passed its proof.
    proven: bool = false,
};

pub const Admission = enum { admitted, known, full };

pub const ChainMirror = struct {
    config: Config,
    blocks: []Block,
    next_block: usize = 0,
    groups: []Group,
    next_group: usize = 0,
    node_ids: []NodeId,
    /// `devnet_first_seen`: the node whose chunk the domain is being asked of.
    sender: ?NodeId = null,
    wall_slot: ?u64 = null,
    unix_ms: u64 = 0,
    anchor: ?struct { mono_ns: u64, unix_ms: u64 } = null,
    resyncs: u64 = 0,

    pub fn init(allocator: Allocator, config: Config) (Allocator.Error || error{InvalidLimits})!ChainMirror {
        try config.validate();
        const blocks = try allocator.alloc(Block, config.blocks);
        errdefer allocator.free(blocks);
        const groups = try allocator.alloc(Group, config.groups);
        errdefer allocator.free(groups);
        const node_ids = try allocator.alloc(NodeId, config.peers);
        @memset(blocks, .{});
        @memset(groups, .{});
        @memset(node_ids, @splat(0));
        return .{ .config = config, .blocks = blocks, .groups = groups, .node_ids = node_ids };
    }

    pub fn deinit(self: *ChainMirror, allocator: Allocator) void {
        allocator.free(self.node_ids);
        allocator.free(self.groups);
        allocator.free(self.blocks);
        self.* = undefined;
    }

    pub fn allocatedBytes(config: *const Config) usize {
        return @as(usize, config.blocks) * @sizeOf(Block) + @as(usize, config.groups) * @sizeOf(Group) + @as(usize, config.peers) * @sizeOf(NodeId);
    }

    /// Reads both clocks of one sample. The monotonic time of a wall time is
    /// fixed when first read, and again only when the clocks part by more
    /// than the gossip disparity, so a slot's deadline is one value.
    pub fn setNow(self: *ChainMirror, now: time.Now) void {
        const unix_ms = SlotClock.unixMilliseconds(now) catch return;
        const mono_ns = now.nanos();
        self.unix_ms = unix_ms;
        if (clock.slot_math.slotAtMs(self.config.clock, unix_ms)) |slot| {
            self.wall_slot = @max(self.wall_slot orelse slot, slot);
        }
        if (self.anchor) |anchor| {
            const expected = monoAt(anchor.mono_ns, anchor.unix_ms, unix_ms);
            const apart = if (expected > mono_ns) expected - mono_ns else mono_ns - expected;
            if (apart <= resync_ns) return;
            self.resyncs +|= 1;
        }
        self.anchor = .{ .mono_ns = mono_ns, .unix_ms = unix_ms };
    }

    fn monoAt(anchor_mono_ns: u64, anchor_unix_ms: u64, unix_ms: u64) u64 {
        const delta_ms = @as(i128, unix_ms) - @as(i128, anchor_unix_ms);
        const at = @as(i128, anchor_mono_ns) + delta_ms * std.time.ns_per_ms;
        return std.math.cast(u64, @max(0, at)) orelse std.math.maxInt(u64);
    }

    pub fn setNodeId(self: *ChainMirror, peer: PeerId, id: NodeId) void {
        assert(peer < self.node_ids.len);
        self.node_ids[@intCast(peer)] = id;
    }

    fn findBlock(self: *const ChainMirror, root: *const Bytes32) ?*Block {
        for (self.blocks) |*block| {
            if (block.slot != unset_slot and std.mem.eql(u8, &block.root, root)) return block;
        }
        return null;
    }

    /// A block the host validated and applied, with the group id its bid
    /// commits, if any. The oldest installed gives way.
    pub fn installBlock(self: *ChainMirror, root: Bytes32, slot: u64, group_id: ?Bytes32) void {
        assert(slot != unset_slot);
        const block = self.findBlock(&root) orelse next: {
            const block = &self.blocks[self.next_block];
            self.next_block = (self.next_block + 1) % self.blocks.len;
            break :next block;
        };
        block.* = .{ .root = root, .slot = slot, .group_id = group_id };
        if (group_id) |id| block.key = payload.groupKey(&id, slot);
    }

    /// The block left the chain.
    pub fn removeBlock(self: *ChainMirror, root: *const Bytes32) void {
        if (self.findBlock(root)) |block| block.* = .{};
    }

    pub fn blockSlot(self: *const ChainMirror, root: *const Bytes32) ?u64 {
        return if (self.findBlock(root)) |block| block.slot else null;
    }

    pub fn commitment(self: *const ChainMirror, root: *const Bytes32) payload.Commitment {
        if (self.config.mode == .devnet_first_seen) return .unknown;
        const block = self.findBlock(root) orelse return .unknown;
        const group_id = block.group_id orelse return .none;
        return .{ .committed = .{ .slot = block.slot, .group_id = group_id } };
    }

    pub fn commits(self: *const ChainMirror, key: *const Bytes32) bool {
        if (self.config.mode == .devnet_first_seen) return self.admitted(key);
        for (self.blocks) |*block| {
            if (block.slot != unset_slot and block.group_id != null and std.mem.eql(u8, &block.key, key)) return true;
        }
        return false;
    }

    /// When `slot` leaves the live window, on the monotonic clock. Null: it
    /// is outside it, behind or more than `future_slots` ahead, or no clock
    /// was read yet.
    pub fn deadline(self: *const ChainMirror, slot: u64) ?Timestamp {
        const wall = self.wall_slot orelse return null;
        const anchor = self.anchor orelse return null;
        if (slot > wall and slot - wall > future_slots) return null;
        if (slot < wall and wall - slot >= self.config.live_slots) return null;
        const end_slot = std.math.add(u64, slot, self.config.live_slots) catch return null;
        const end_ms = clock.slot_math.slotStartMs(self.config.clock, end_slot);
        if (end_ms <= self.unix_ms) return null;
        return monoAt(anchor.mono_ns, anchor.unix_ms, end_ms);
    }

    pub fn nodeId(self: *const ChainMirror, peer: PeerId) NodeId {
        if (peer >= self.node_ids.len) return @splat(0);
        return self.node_ids[@intCast(peer)];
    }

    pub fn admitted(self: *const ChainMirror, key: *const Bytes32) bool {
        for (self.groups) |*group| {
            if (group.slot != unset_slot and std.mem.eql(u8, &group.key, key)) return true;
        }
        return false;
    }

    /// Admits the group of `key` at `slot`, first told of by `sender`, unless the slot has
    /// its `groups_per_slot` already or the sender has had its share of them. One node
    /// has one group of a slot admitted with no chunk proven, and never the slot's last
    /// place where it admitted another of the slot: so one identity does not spend a
    /// slot's admissions on groups that carry nothing, nor take them all.
    /// `slot` is inside the live window: the slots admitted to while a group is live
    /// are fewer than twice the tracked ones, so the ring overwrites no live group.
    pub fn admit(self: *ChainMirror, key: Bytes32, slot: u64, sender: ?NodeId) Admission {
        assert(slot != unset_slot);
        var of_slot: usize = 0;
        var of_sender: usize = 0;
        var unproven: usize = 0;
        for (self.groups) |*group| {
            if (group.slot == unset_slot) continue;
            if (std.mem.eql(u8, &group.key, &key)) return .known;
            if (group.slot != slot) continue;
            of_slot += 1;
            const theirs = if (sender) |*id| (if (group.admitter) |*other| std.mem.eql(u8, other, id) else false) else false;
            of_sender += @intFromBool(theirs);
            unproven += @intFromBool(theirs and !group.proven);
        }
        if (of_slot >= self.config.groups_per_slot) return .full;
        if (unproven > 0) return .full;
        if (of_sender > 0 and of_slot + 1 == self.config.groups_per_slot) return .full;
        self.groups[self.next_group] = .{ .key = key, .slot = slot, .admitter = sender };
        self.next_group = (self.next_group + 1) % self.groups.len;
        return .admitted;
    }

    /// A chunk of the group of `key` passed its proof.
    pub fn markProven(self: *ChainMirror, key: *const Bytes32) void {
        for (self.groups) |*group| {
            if (group.slot != unset_slot and std.mem.eql(u8, &group.key, key)) group.proven = true;
        }
    }

    /// Admits the group of a body this node publishes, whatever its slot holds.
    pub fn admitOwn(self: *ChainMirror, key: Bytes32, slot: u64) void {
        assert(slot != unset_slot);
        if (self.admitted(&key)) return;
        self.groups[self.next_group] = .{ .key = key, .slot = slot, .proven = true };
        self.next_group = (self.next_group + 1) % self.groups.len;
    }
};

comptime {
    payload.assertChain(ChainMirror);
}

test {
    _ = @import("chain_mirror_test.zig");
}
