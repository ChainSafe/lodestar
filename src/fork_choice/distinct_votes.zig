//! Interned votes: validators that vote the same way share one entry.
//! - Each validator's vote is a 4-byte id into this table.
//! - An epoch adds only a few hundred entries.
//! - So `prune` only has to renumber the entries.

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

    /// Updates entries after `prune` moved block `b` to `remap[b]` (`NO_BLOCK` if dropped).
    /// - An entry on a dropped block keeps its slot, so the replacement rule still sees it.
    /// - That entry no longer counts toward any node.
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

    /// Drops entries that no id in `id_lists` refers to and renumbers the rest.
    /// - Allocates before changing anything, so a failure leaves the table and ids unchanged.
    /// - Marks every referenced id, then numbers the marked entries in table order.
    /// - Rewrites every id in `id_lists` to its new number.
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
