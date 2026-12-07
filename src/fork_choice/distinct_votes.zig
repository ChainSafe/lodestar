//! Interned votes: validators that vote the same way share one table entry.
//!
//! A vote is a `LatestMessage`: slot, block and whether the payload was present. Each
//! validator's latest vote is a 4-byte id into this table, and each entry also stores the node
//! the vote supports.
//!
//! Rationale
//!
//! Hundreds of thousands of validators vote alike, so an epoch adds only a few hundred
//! entries. `prune` then updates those entries instead of every validator's vote, and the
//! supported node is resolved once per entry instead of once per validator.
//!
//! Layout
//!
//! `messages[id]` is the vote, `nodes[id]` the node it supports, and `ids` maps a vote back to
//! its id. Id 0 is `NO_VOTE`.
//!
//! Example: validators 0 and 1 vote for C at slot 5, validator 2 for D at slot 5, and
//! validator 3 has not voted.
//!
//! ```text
//! Id:          0        1           2
//! Vote:        none     C, slot 5   D, slot 5
//! Node:        -        C pending   D pending
//!
//! Validator:   0   1   2   3
//! Vote id:     1   1   2   0
//! ```
//!
//! Operations
//!
//! `getOrInsert` returns the id of a known vote or appends a new entry. `remap` follows a
//! `prune`: entries keep their ids, and an entry whose block was dropped keeps its slot but no
//! longer supports any node. `compact` drops entries no id list refers to and renumbers the
//! rest. Starting from the example:
//!
//! ```text
//! Operation                         Entries                   Validator ids
//! validator 2 votes C at slot 40    none, C@5, D@5, C@40      1, 1, 3, 0
//! compact (nothing refers to D@5)   none, C@5, C@40           1, 1, 2, 0
//! ```
//!
//! `compact` runs once the table reaches twice the entries kept by the last compaction, and
//! never below `MIN_COMPACT_AT`. This keeps the table small even when finality stalls and
//! `prune` stops running.

const std = @import("std");
const Allocator = std.mem.Allocator;
const store_mod = @import("store.zig");
const LatestMessage = store_mod.LatestMessage;
const BlockIndex = store_mod.BlockIndex;
const NO_BLOCK = store_mod.NO_BLOCK;
const NodeId = store_mod.NodeId;
const NO_NODE = store_mod.NO_NODE;
const nodeId = store_mod.nodeId;
const nodeAt = store_mod.nodeAt;

pub const VoteId = u32;
/// Id 0 means "no vote"; its entry is `LatestMessage.none`.
pub const NO_VOTE: VoteId = 0;
/// The table is never compacted while smaller than this.
pub const MIN_COMPACT_AT: usize = 4096;

pub const DistinctVotes = struct {
    messages: std.ArrayList(LatestMessage) = .empty,
    /// Per entry: the node the vote supports (spec `get_supported_node`), or `NO_NODE` once `prune` dropped its block.
    nodes: std.ArrayList(NodeId) = .empty,
    ids: std.AutoHashMapUnmanaged(LatestMessage, VoteId) = .empty,
    /// Compact when the table reaches this size, so it stays small even when finality stalls
    /// and `prune` stops running.
    compact_at: usize = MIN_COMPACT_AT,

    pub fn init(allocator: Allocator) !DistinctVotes {
        var self: DistinctVotes = .{};
        errdefer self.deinit(allocator);
        try self.messages.append(allocator, .none);
        try self.nodes.append(allocator, NO_NODE);
        return self;
    }

    pub fn deinit(self: *DistinctVotes, allocator: Allocator) void {
        self.messages.deinit(allocator);
        self.nodes.deinit(allocator);
        self.ids.deinit(allocator);
        self.* = undefined;
    }

    pub fn len(self: *const DistinctVotes) usize {
        return self.messages.items.len;
    }

    pub fn needsCompaction(self: *const DistinctVotes) bool {
        return self.messages.items.len >= self.compact_at;
    }

    /// `node` is the node `message` supports; only used when the entry is new.
    pub fn getOrInsert(self: *DistinctVotes, allocator: Allocator, message: LatestMessage, node: NodeId) !VoteId {
        if (self.ids.get(message)) |id| return id;
        try self.messages.ensureUnusedCapacity(allocator, 1);
        try self.nodes.ensureUnusedCapacity(allocator, 1);
        const id: VoteId = @intCast(self.messages.items.len);
        try self.ids.putNoClobber(allocator, message, id);
        self.messages.appendAssumeCapacity(message);
        self.nodes.appendAssumeCapacity(node);
        return id;
    }

    /// Follows a `prune` that moved block `b` to `remap[b]` (`NO_BLOCK` if dropped). An entry on
    /// a dropped block keeps its slot, so the replacement rule still sees it.
    pub fn remap(self: *DistinctVotes, block_remap: []const BlockIndex) void {
        self.ids.clearRetainingCapacity();
        for (self.messages.items[1..], self.nodes.items[1..], 1..) |*message, *node, id| {
            if (message.block != NO_BLOCK) {
                const target = block_remap[message.block];
                message.block = target;
                node.* = if (target == NO_BLOCK) NO_NODE else nodeId(.{ .block = target, .payload_status = nodeAt(node.*).payload_status });
            }
            // Entries that now have the same key keep their own ids; new votes map to the first one.
            const entry = self.ids.getOrPutAssumeCapacity(message.*);
            if (!entry.found_existing) entry.value_ptr.* = @intCast(id);
        }
    }

    /// Drops entries no id in `id_lists` refers to and renumbers the rest. Allocates before
    /// changing anything, so a failure leaves the table and ids unchanged.
    pub fn compact(self: *DistinctVotes, allocator: Allocator, id_lists: []const []VoteId) !void {
        const old_len = self.messages.items.len;
        const id_remap = try allocator.alloc(VoteId, old_len);
        defer allocator.free(id_remap);
        // Both passes over the votes are branch-free.
        @memset(id_remap, 0);
        for (id_lists) |ids| {
            for (ids) |id| id_remap[id] = 1;
        }
        id_remap[NO_VOTE] = NO_VOTE;
        var kept: VoteId = 1;
        for (id_remap[1..]) |*new_id| {
            if (new_id.* == 0) continue;
            new_id.* = kept;
            kept += 1;
        }
        var messages = try std.ArrayList(LatestMessage).initCapacity(allocator, kept);
        errdefer messages.deinit(allocator);
        var nodes = try std.ArrayList(NodeId).initCapacity(allocator, kept);
        errdefer nodes.deinit(allocator);
        var map: std.AutoHashMapUnmanaged(LatestMessage, VoteId) = .empty;
        errdefer map.deinit(allocator);
        try map.ensureTotalCapacity(allocator, kept);

        messages.items.len = kept;
        nodes.items.len = kept;
        messages.items[0] = .none;
        nodes.items[0] = NO_NODE;
        for (id_remap, 0..) |new_id, old_id| {
            if (new_id == NO_VOTE) continue;
            messages.items[new_id] = self.messages.items[old_id];
            nodes.items[new_id] = self.nodes.items[old_id];
        }
        for (messages.items[1..], 1..) |message, id| {
            const entry = map.getOrPutAssumeCapacity(message);
            if (!entry.found_existing) entry.value_ptr.* = @intCast(id);
        }
        for (id_lists) |ids| {
            for (ids) |*id| id.* = id_remap[id.*];
        }
        self.messages.deinit(allocator);
        self.nodes.deinit(allocator);
        self.ids.deinit(allocator);
        self.messages = messages;
        self.nodes = nodes;
        self.ids = map;
        self.compact_at = @max(2 * @as(usize, kept), MIN_COMPACT_AT);
    }
};
