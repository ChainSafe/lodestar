//! Head computation: the spec `get_head`, `get_weight` and `filter_node_tree`.
//!
//! Computes every node's weight, viability and execution status in a few passes over the store's
//! arrays, then walks from the justified block to the head. The result is cached in `Cache` and
//! recomputed only after the store changes.
//!
//! Rationale
//!
//! The spec computes `get_weight` for each node by scanning every latest message, and
//! `filter_node_tree` recurses through the tree. Here each vote adds its weight to the one node it
//! supports, and one pass from the newest block to the oldest adds each node's total to its parent
//! node. A vote counts toward every node on the path from its node up to the justified root, so
//! this sum is the spec's weight.
//!
//! Recounting every vote on each run is still costly: on one mainnet node, TypeScript
//! `computeDeltas` scanned 2.4 million validator entries to find about 25,400 changed votes per
//! call (https://github.com/ChainSafe/lodestar/pull/10564). The per-node vote weights therefore
//! persist between runs, and a run moves only the votes of validators whose vote or balance
//! changed. When more than half changed, a full recount is cheaper and runs instead. New
//! justified balances adjust only the validators whose balance changed, and `prune` renumbers
//! nodes in place, so neither recounts every vote either.
//!
//! Layout
//!
//! `Cache` keeps one entry per node id (vote weight, total weight, flags, execution status, best
//! child) and one per validator (the vote currently counted for it).
//!
//! Example: pre-Gloas blocks with A justified. Validators 0 and 1 vote for C, validator 2 for D,
//! 32 ETH each.
//!
//! ```text
//! Block:                  A      B      C      D
//! Parent:                 -      A      B      B
//! Vote weight (ETH):      0      0      64     32
//! Weight after the pass:  96     96     64     32
//! Best child:             B      C      -      -
//! ```
//!
//! Operations
//!
//! `compute` runs these steps:
//!
//! 1. Update the vote weights from the validators that changed.
//! 2. Oldest to newest block: derive each node's execution status and which nodes exist. A node
//!    whose payload chain is invalid does not exist: its weight does not reach its parent and it
//!    is never viable.
//! 3. Newest to oldest block: decide viability (`filter_node_tree`) and add each node's weight
//!    to its parent node.
//! 4. Mark the proposer boost path when the boost applies. The boost stays apart from the
//!    weights, so plain `get_attestation_score` remains available for the reorg helpers.
//! 5. Pick each node's best viable child by weight, then root, then payload tiebreaker, and
//!    follow best children from the justified block to the head.
//!
//! Continuing the example, validator 0 then moves its vote from C to D:
//!
//! ```text
//! Run       Validators recounted   Vote weight of C, D   Head
//! first     0, 1, 2                64, 32                C
//! second    0                      32, 64                D
//! ```

const std = @import("std");
const Allocator = std.mem.Allocator;
const preset = @import("preset").preset;
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const store_mod = @import("store.zig");
const Store = store_mod.Store;
const ForkChoiceNode = store_mod.ForkChoiceNode;
const PayloadStatus = store_mod.PayloadStatus;
const ExecutionStatus = store_mod.ExecutionStatus;
const BlockIndex = store_mod.BlockIndex;
const NO_BLOCK = store_mod.NO_BLOCK;
const NodeId = store_mod.NodeId;
const NO_NODE = store_mod.NO_NODE;
const NODES_PER_BLOCK = store_mod.NODES_PER_BLOCK;
const nodeId = store_mod.nodeId;
const nodeAt = store_mod.nodeAt;
const LatestMessage = store_mod.LatestMessage;
const Root = store_mod.Root;
const Epoch = store_mod.Epoch;
const computeEpochAtSlot = store_mod.computeEpochAtSlot;
const computeStartSlotAtEpoch = store_mod.computeStartSlotAtEpoch;
const distinct_votes = @import("distinct_votes.zig");
const VoteId = distinct_votes.VoteId;
const NO_VOTE = distinct_votes.NO_VOTE;

const NodeFlags = packed struct(u8) {
    exists: bool = false,
    viable: bool = false,
    has_children: bool = false,
    any_viable_child: bool = false,
    /// Set only when the boost applies, so `weight` can add it without checking again.
    on_boost_chain: bool = false,
    /// Set on `pending` nodes whose checkpoint block at the finalized epoch is the finalized block.
    finalized_descendant: bool = false,
    _: u2 = 0,
};

pub const ViableHead = struct {
    root: Root,
    payload_status: PayloadStatus,
    weight: u64,
};

pub const Cache = struct {
    dirty: bool = true,
    /// Spec `get_attestation_score` per node, in Gwei.
    weight: std.ArrayList(u64) = .empty,
    flags: std.ArrayList(NodeFlags) = .empty,
    /// Per node: the worst engine verdict in its payload chain.
    execution: std.ArrayList(ExecutionStatus) = .empty,
    best_child: std.ArrayList(u32) = .empty,
    /// Per node: the weight of latest messages that support it directly, kept across runs.
    vote_weight: std.ArrayList(u64) = .empty,
    /// Per validator: the distinct vote counted in `vote_weight`, `NO_VOTE` if none.
    applied_votes: std.ArrayList(VoteId) = .empty,
    /// Validators below `applied_votes.items.len` whose message or weight changed since the last run.
    changed_votes: std.bit_set.Dynamic = .{},
    /// Number of set bits in `changed_votes`, so a run with no changes skips the scan.
    changed_count: usize = 0,
    /// Summed over all runs: validators whose message or weight was re-checked, plus those
    /// counted for the first time. A full recount adds only the pending changes.
    vote_changes_total: u64 = 0,
    rescan_votes: bool = true,
    head: ForkChoiceNode = .{ .block = 0, .payload_status = .pending },

    pub const empty: Cache = .{};

    pub fn deinit(self: *Cache, allocator: Allocator) void {
        self.weight.deinit(allocator);
        self.flags.deinit(allocator);
        self.execution.deinit(allocator);
        self.best_child.deinit(allocator);
        self.vote_weight.deinit(allocator);
        self.applied_votes.deinit(allocator);
        self.changed_votes.deinit(allocator);
        self.* = .empty;
    }

    /// Moves the counted votes from the `old` to the `new` per-validator balance increments.
    /// - Marks each validator whose balance changed, so the next run re-checks whether its vote counts.
    /// - `vote_nodes` is `DistinctVotes.nodes`.
    pub fn applyBalanceChange(self: *Cache, vote_nodes: []const NodeId, old: []const u16, new: []const u16) void {
        if (self.rescan_votes) return;
        const validator_count = self.applied_votes.items.len;
        const shared = @min(validator_count, old.len, new.len);
        // Few balances change per epoch, so unchanged chunks are skipped whole.
        const chunk = 64;
        var start: usize = 0;
        while (start < shared) : (start += chunk) {
            const end = @min(start + chunk, shared);
            if (std.mem.eql(u16, old[start..end], new[start..end])) continue;
            for (start..end) |validator_index| self.moveVoteWeight(vote_nodes, validator_index, old[validator_index], new[validator_index]);
        }
        for (shared..validator_count) |validator_index| {
            const old_increment = if (validator_index < old.len) old[validator_index] else 0;
            const new_increment = if (validator_index < new.len) new[validator_index] else 0;
            self.moveVoteWeight(vote_nodes, validator_index, old_increment, new_increment);
        }
    }

    fn moveVoteWeight(self: *Cache, vote_nodes: []const NodeId, validator_index: usize, old_increment: u64, new_increment: u64) void {
        if (old_increment == new_increment) return;
        const node = vote_nodes[self.applied_votes.items[validator_index]];
        if (node != NO_NODE) {
            self.vote_weight.items[node] -= old_increment * preset.EFFECTIVE_BALANCE_INCREMENT;
            self.vote_weight.items[node] += new_increment * preset.EFFECTIVE_BALANCE_INCREMENT;
        }
        self.markVoteChanged(validator_index);
    }

    /// Carries the per-node vote totals over a `prune` that moved block `b` to `remap[b]`.
    /// - Weight on dropped blocks (`NO_BLOCK`) is discarded.
    /// - The cache must be up to date.
    pub fn remapVoteWeight(self: *Cache, remap: []const BlockIndex, kept: usize) void {
        std.debug.assert(!self.rescan_votes and self.vote_weight.items.len == remap.len * NODES_PER_BLOCK);
        const vote_weight = self.vote_weight.items;
        for (remap, 0..) |target, block| {
            if (target == NO_BLOCK) continue;
            @memmove(vote_weight[target * NODES_PER_BLOCK ..][0..NODES_PER_BLOCK], vote_weight[block * NODES_PER_BLOCK ..][0..NODES_PER_BLOCK]);
        }
        self.vote_weight.shrinkRetainingCapacity(kept * NODES_PER_BLOCK);
    }

    /// Validators past the end of `applied_votes` are counted as new on the next run.
    pub fn markVoteChanged(self: *Cache, validator_index: usize) void {
        if (validator_index < self.changed_votes.bit_length and !self.changed_votes.isSet(validator_index)) {
            self.changed_votes.set(validator_index);
            self.changed_count += 1;
        }
        self.dirty = true;
    }
};

pub fn ensureComputed(store: *Store) !void {
    if (!store.head_cache.dirty) return;
    try compute(store);
}

/// Recomputes weights, viability, execution status and the head; the steps are in the module doc.
fn compute(store: *Store) !void {
    const allocator = store.allocator;
    const cache = &store.head_cache;
    const n: usize = store.blocks.len;
    const node_count = n * NODES_PER_BLOCK;
    try cache.weight.resize(allocator, node_count);
    try cache.flags.resize(allocator, node_count);
    try cache.execution.resize(allocator, node_count);
    try cache.best_child.resize(allocator, node_count);
    try updateVoteWeights(store, node_count);
    @memcpy(cache.weight.items, cache.vote_weight.items);
    @memset(cache.flags.items, .{});
    @memset(cache.best_child.items, NO_NODE);

    const slots = store.blocks.items(.slot);
    const parents = store.blocks.items(.parent);
    const forks = store.blocks.items(.fork);
    const parent_statuses = store.blocks.items(.parent_payload_status);
    const own_payloads = store.blocks.items(.own_payload);
    const weight_col = cache.weight.items;
    const flags = cache.flags.items;
    const exec = cache.execution.items;
    const current_epoch = store.currentEpoch();

    const finalized_slot = computeStartSlotAtEpoch(store.finalized_checkpoint.epoch);
    const finalized_index = store.blockIndex(store.finalized_checkpoint.root) orelse NO_BLOCK;
    const finalized_at_genesis = store.finalized_checkpoint.epoch == GENESIS_EPOCH;
    // Each block needs only its own row and its parent's results, so one pass is enough.
    for (0..n) |i| {
        const index: BlockIndex = @intCast(i);
        const parent = parents[i];
        const gloas = forks[i].gte(.gloas);
        const pending = nodeId(Store.pendingNode(index));
        const empty = nodeId(.{ .block = index, .payload_status = .empty });
        const full = nodeId(.{ .block = index, .payload_status = .full });

        // A node's status is the worst of its parent node's status and, before Gloas or for `.full`
        // nodes, the block's own payload.
        const base: ExecutionStatus = if (parent == NO_BLOCK) store.root_base_status else exec[nodeId(.{ .block = parent, .payload_status = parent_statuses[i] })];
        const with_own = base.worst(store.ownPayloadStatus(index));
        exec[pending] = if (gloas) base else with_own;
        exec[empty] = if (gloas) base else with_own;
        exec[full] = with_own;

        // A block after the finalized slot has the same checkpoint block as its parent.
        flags[pending].finalized_descendant = if (slots[i] <= finalized_slot or parent == NO_BLOCK)
            index == finalized_index
        else
            flags[nodeId(Store.pendingNode(parent))].finalized_descendant;

        if (exec[pending] == .invalid) continue;
        flags[pending].exists = true;
        if (gloas) {
            flags[empty].exists = true;
            if (own_payloads[i] != store_mod.NO_PAYLOAD and exec[full] != .invalid) flags[full].exists = true;
        }
    }

    // Spec `filter_node_tree` plus weight accumulation, children before parents.
    var b: usize = n;
    while (b > 0) {
        b -= 1;
        const index: BlockIndex = @intCast(b);
        const pending = nodeId(Store.pendingNode(index));
        if (!flags[pending].exists) continue;
        const finalized_ok = finalized_at_genesis or flags[pending].finalized_descendant;
        const leaf_viable = leafViable(store, index, current_epoch, finalized_ok);
        if (forks[b].gte(.gloas)) {
            var any_viable = false;
            for ([_]PayloadStatus{ .empty, .full }) |status| {
                const id = nodeId(.{ .block = index, .payload_status = status });
                if (!flags[id].exists) continue;
                const viable = if (flags[id].has_children) flags[id].any_viable_child else leaf_viable;
                if (viable) flags[id].viable = true;
                any_viable = any_viable or viable;
                weight_col[pending] += weight_col[id];
            }
            flags[pending].has_children = true;
            if (any_viable) {
                flags[pending].viable = true;
                flags[pending].any_viable_child = true;
            }
        } else {
            const viable = if (flags[pending].has_children) flags[pending].any_viable_child else leaf_viable;
            if (viable) flags[pending].viable = true;
        }
        const parent = parents[b];
        if (parent == NO_BLOCK) continue;
        const parent_node = nodeId(.{ .block = parent, .payload_status = parent_statuses[b] });
        weight_col[parent_node] += weight_col[pending];
        flags[parent_node].has_children = true;
        if (flags[pending].viable) flags[parent_node].any_viable_child = true;
    }

    // Spec `get_weight` proposer boost: `is_ancestor(proposer_boost_node, node)` holds
    // exactly on the path from the boosted block's `pending` node to the root.
    var apply_proposer_boost = try shouldApplyProposerBoost(store);
    if (apply_proposer_boost and exec[nodeId(Store.pendingNode(store.blockIndex(store.proposer_boost_root).?))] == .invalid) {
        apply_proposer_boost = false;
    }
    if (apply_proposer_boost) {
        var node = Store.pendingNode(store.blockIndex(store.proposer_boost_root).?);
        while (true) {
            flags[nodeId(node)].on_boost_chain = true;
            const parent = parents[node.block];
            if (parent == NO_BLOCK) break;
            flags[nodeId(.{ .block = parent, .payload_status = parent_statuses[node.block] })].on_boost_chain = true;
            node = Store.pendingNode(parent);
        }
    }

    // Spec `get_head` child selection: `max(children, key=(get_weight, root, tiebreaker))`.
    for (0..n) |i| {
        const index: BlockIndex = @intCast(i);
        const pending: ForkChoiceNode = Store.pendingNode(index);
        if (parents[i] != NO_BLOCK and flags[nodeId(pending)].viable) {
            try offerChild(store, nodeId(.{ .block = parents[i], .payload_status = parent_statuses[i] }), pending);
        }
        if (forks[i].gte(.gloas)) {
            for ([_]PayloadStatus{ .empty, .full }) |status| {
                const child: ForkChoiceNode = .{ .block = index, .payload_status = status };
                const id = nodeId(child);
                if (flags[id].exists and flags[id].viable) try offerChild(store, nodeId(pending), child);
            }
        }
    }

    const justified = store.blockIndex(store.justified_checkpoint.root) orelse return error.UnknownBlock;
    var head = Store.pendingNode(justified);
    // `execution` is complete here, so callers can still read it after this error.
    if (exec[nodeId(head)] == .invalid) return error.InvalidJustifiedPayload;
    if (forks[justified].gte(.gloas) and !flags[nodeId(head)].viable) {
        head = .{ .block = justified, .payload_status = .empty };
    } else {
        while (cache.best_child.items[nodeId(head)] != NO_NODE) {
            head = nodeAt(cache.best_child.items[nodeId(head)]);
        }
    }
    cache.head = head;
    cache.dirty = false;
}

/// Brings `vote_weight` in line with the latest messages. Allocates first, so a failure leaves
/// the counts consistent.
fn updateVoteWeights(store: *Store, node_count: usize) !void {
    const allocator = store.allocator;
    const cache = &store.head_cache;
    const validator_count = store.latest_votes.items.len;
    const vote_nodes = store.distinct_votes.nodes.items;
    std.debug.assert(cache.rescan_votes or (node_count >= cache.vote_weight.items.len and validator_count >= cache.applied_votes.items.len));
    try cache.vote_weight.ensureTotalCapacity(allocator, node_count);
    try cache.applied_votes.ensureTotalCapacity(allocator, validator_count);
    try cache.changed_votes.resize(allocator, validator_count, false);
    cache.vote_changes_total += cache.changed_count + (validator_count -| cache.applied_votes.items.len);
    // Moving a vote costs about twice counting one, so past half the validators a recount is cheaper.
    if (cache.changed_count * 2 > cache.applied_votes.items.len) cache.rescan_votes = true;
    if (cache.rescan_votes) {
        cache.vote_weight.clearRetainingCapacity();
        cache.applied_votes.clearRetainingCapacity();
        if (cache.changed_count > 0) cache.changed_votes.unsetAll();
        cache.changed_count = 0;
        cache.rescan_votes = false;
    }
    cache.vote_weight.appendNTimesAssumeCapacity(0, node_count - cache.vote_weight.items.len);
    const vote_weight = cache.vote_weight.items;

    const applied_count = cache.applied_votes.items.len;
    var changed = cache.changed_votes.iterator(.{});
    // Stops at the last changed validator instead of scanning the rest of the bit set.
    for (0..cache.changed_count) |_| {
        const validator_index = changed.next().?;
        const applied = &cache.applied_votes.items[validator_index];
        const counted = countedVote(store, validator_index);
        if (counted == applied.*) continue;
        // `applyBalanceChange` already moved the applied weight to the current balance.
        const message_weight = voteWeight(store, validator_index);
        const from = vote_nodes[applied.*];
        const to = vote_nodes[counted];
        if (from != NO_NODE) vote_weight[from] -= message_weight;
        if (to != NO_NODE) vote_weight[to] += message_weight;
        applied.* = counted;
    }
    if (cache.changed_count > 0) cache.changed_votes.unsetAll();
    cache.changed_count = 0;

    const applied = cache.applied_votes.addManyAsSliceAssumeCapacity(validator_count - applied_count);
    for (store.latest_votes.items[applied_count..], applied, applied_count..) |id, *counted, validator_index| {
        const message_weight = voteWeight(store, validator_index);
        const node = vote_nodes[id];
        const counts = message_weight != 0 and node != NO_NODE and !store.isEquivocating(validator_index);
        counted.* = if (counts) id else NO_VOTE;
        if (counts) vote_weight[node] += message_weight;
    }
}

/// The vote id counted for this validator, or `NO_VOTE` (spec `get_attestation_score`).
/// - Only active, unslashed, non-equivocating validators count.
/// - The vote counts toward its `get_supported_node`, which `DistinctVotes` resolved once per distinct vote.
fn countedVote(store: *const Store, validator_index: usize) VoteId {
    const id = store.latest_votes.items[validator_index];
    if (store.distinct_votes.nodes.items[id] == NO_NODE) return NO_VOTE;
    if (voteWeight(store, validator_index) == 0) return NO_VOTE;
    if (store.isEquivocating(validator_index)) return NO_VOTE;
    return id;
}

fn voteWeight(store: *const Store, validator_index: usize) u64 {
    const increments = store.justified_vote_increments;
    if (validator_index >= increments.len) return 0;
    return @as(u64, increments[validator_index]) * preset.EFFECTIVE_BALANCE_INCREMENT;
}

/// Spec `get_supported_node`.
pub fn supportedNode(store: *const Store, message: LatestMessage) ForkChoiceNode {
    const block = message.block;
    if (store.blocks.items(.fork)[block].gte(.gloas) and store.blocks.items(.slot)[block] < message.slot) {
        return .{ .block = block, .payload_status = if (message.payload_present) .full else .empty };
    }
    return Store.pendingNode(block);
}

/// The leaf case of spec `filter_node_tree`: the voting source and finalized checkpoint checks.
fn leafViable(store: *const Store, block: BlockIndex, current_epoch: Epoch, finalized_ok: bool) bool {
    const block_epoch = computeEpochAtSlot(store.blocks.items(.slot)[block]);
    // Spec `get_voting_source`
    const voting_source = if (current_epoch > block_epoch)
        store.blocks.items(.unrealized_justified_checkpoint)[block]
    else
        store.blocks.items(.justified_checkpoint)[block];
    const justified_epoch = store.justified_checkpoint.epoch;
    const correct_justified = justified_epoch == GENESIS_EPOCH or
        voting_source.epoch == justified_epoch or
        voting_source.epoch + 2 >= current_epoch;
    return correct_justified and finalized_ok;
}

fn offerChild(store: *Store, parent_id: NodeId, child: ForkChoiceNode) !void {
    const cache = &store.head_cache;
    const current = cache.best_child.items[parent_id];
    if (current == NO_NODE or try childGreater(store, child, nodeAt(current))) {
        cache.best_child.items[parent_id] = nodeId(child);
    }
}

fn childGreater(store: *Store, a: ForkChoiceNode, b: ForkChoiceNode) !bool {
    const weight_a = weight(store, a);
    const weight_b = weight(store, b);
    if (weight_a != weight_b) return weight_a > weight_b;
    const roots = store.blocks.items(.root);
    switch (std.mem.order(u8, &roots[a.block], &roots[b.block])) {
        .gt => return true,
        .lt => return false,
        .eq => {},
    }
    return try payloadStatusTiebreaker(store, a) > try payloadStatusTiebreaker(store, b);
}

/// Spec `get_weight`, valid after `ensureComputed`.
pub fn weight(store: *const Store, node: ForkChoiceNode) u64 {
    if (store.isPreviousSlotPayloadDecision(node)) return 0;
    const cache = &store.head_cache;
    const id = nodeId(node);
    var total = cache.weight.items[id];
    if (cache.flags.items[id].on_boost_chain) total += store.proposerScore();
    return total;
}

/// Spec `get_attestation_score`, valid after `ensureComputed`.
pub fn attestationScore(store: *const Store, node: ForkChoiceNode) u64 {
    return store.head_cache.weight.items[nodeId(node)];
}

/// The worst engine verdict in `node`'s payload chain, valid after `ensureComputed`.
pub fn execution(store: *const Store, node: ForkChoiceNode) ExecutionStatus {
    return store.head_cache.execution.items[nodeId(node)];
}

/// Spec `get_payload_status_tiebreaker`.
fn payloadStatusTiebreaker(store: *const Store, node: ForkChoiceNode) !u8 {
    if (store.isPreviousSlotPayloadDecision(node)) {
        if (node.payload_status == .empty) return 1;
        return if (try store.shouldExtendPayload(node.block)) 2 else 0;
    }
    return switch (node.payload_status) {
        .empty => 1,
        .full => 2,
        .pending => 3,
    };
}

/// Spec `should_apply_proposer_boost`. Before Gloas the boost applies whenever it is set.
fn shouldApplyProposerBoost(store: *Store) !bool {
    const boosted = store.blockIndex(store.proposer_boost_root) orelse return false;
    if (!store.isGloas()) return true;
    const parents = store.blocks.items(.parent);
    const slots = store.blocks.items(.slot);
    const parent = parents[boosted];
    if (parent == NO_BLOCK) return true;
    const slot = slots[boosted];
    if (slots[parent] + 1 < slot) return true;
    if (!try isHeadWeak(store, parent)) return true;
    const proposers = store.blocks.items(.proposer_index);
    const timely = store.blocks.items(.timely);
    for (0..store.blocks.len) |i| {
        if (i == parent) continue;
        if (timely[i][store_mod.PTC_TIMELINESS_INDEX] and proposers[i] == proposers[parent] and slots[i] + 1 == slot) return false;
    }
    return true;
}

/// Spec `is_head_weak`. Needs the attestation scores from `compute`.
pub fn isHeadWeak(store: *Store, block: BlockIndex) !bool {
    const reorg_threshold = store.committeeFraction(store.config.chain.REORG_HEAD_WEIGHT_THRESHOLD);
    var head_weight = attestationScore(store, Store.pendingNode(block));
    if (store.equivocating_indices.count() > 0) {
        var members: std.ArrayList(store_mod.ValidatorIndex) = .empty;
        defer members.deinit(store.allocator);
        try store.provider.slotCommitteeMembers(store.allocator, store.blockRoot(block), store.blockSlot(block), &members);
        const increments = store.justified_balances.effective_balance_increments;
        var unknown: std.ArrayList(store_mod.ValidatorIndex) = .empty;
        defer unknown.deinit(store.allocator);
        for (members.items) |member| {
            if (!store.isEquivocating(member)) continue;
            const increment = if (member < increments.len) increments[member] else 0;
            if (increment == 0) {
                try unknown.append(store.allocator, member);
            } else {
                head_weight += @as(u64, increment) * preset.EFFECTIVE_BALANCE_INCREMENT;
            }
        }
        if (unknown.items.len > 0) {
            const state_increments = try store.allocator.alloc(u16, unknown.items.len);
            defer store.allocator.free(state_increments);
            if (try store.provider.stateBalanceIncrements(store.allocator, store.blockRoot(block), unknown.items, state_increments)) {
                for (state_increments) |increment| head_weight += @as(u64, increment) * preset.EFFECTIVE_BALANCE_INCREMENT;
            }
        }
    }
    return head_weight < reorg_threshold;
}

/// Spec `is_parent_strong`.
pub fn isParentStrong(store: *Store, block: BlockIndex) bool {
    const parent_threshold = store.committeeFraction(store.config.chain.REORG_PARENT_WEIGHT_THRESHOLD);
    const parent = store.blocks.items(.parent)[block];
    const parent_weight = attestationScore(store, Store.pendingNode(parent));
    return parent_weight > parent_threshold;
}

/// Leaves of the filtered node tree below the justified root. The justified root counts as a
/// leaf when none of its children is viable, even if it fails the filter.
pub fn viableHeads(store: *Store, allocator: Allocator) ![]ViableHead {
    var out: std.ArrayList(ViableHead) = .empty;
    errdefer out.deinit(allocator);
    const n = store.blocks.len;
    const justified = store.blockIndex(store.justified_checkpoint.root) orelse return error.UnknownBlock;
    const parents = store.blocks.items(.parent);
    const in_subtree = try allocator.alloc(bool, n);
    defer allocator.free(in_subtree);
    for (0..n) |i| {
        in_subtree[i] = i == justified or (parents[i] != NO_BLOCK and in_subtree[parents[i]]);
    }
    const flags = store.head_cache.flags.items;
    const roots = store.blocks.items(.root);
    for (flags, 0..) |flag, id| {
        const node = nodeAt(@intCast(id));
        if (!in_subtree[node.block]) continue;
        if (!flag.exists or flag.any_viable_child) continue;
        const is_root = node.block == justified and node.payload_status == .pending;
        if (!is_root and !flag.viable) continue;
        try out.append(allocator, .{ .root = roots[node.block], .payload_status = node.payload_status, .weight = weight(store, node) });
    }
    return out.toOwnedSlice(allocator);
}
