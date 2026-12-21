//! Gloas fork choice transcribed from consensus-specs v1.7.0-beta.6 `specs/gloas/fork-choice.md`
//! and the phase0 functions it inherits, one function per spec function, for differential tests
//! of `Store`. It keeps the spec's full scans and holds no caches, so it is slow and obviously
//! close to the text.
//!
//! Engine verdicts follow `specs/gloas/optimistic-sync.md` and belong to a payload hash. The
//! `full` node of an `INVALIDATED` payload and every node descending from it are not viable for
//! head, and their weight, proposer boost included, does not reach any ancestor. The model leaves
//! these nodes out of `get_node_children` and does not count votes or boost for them.
//!
//! Where the spec leaves a behavior to the client, the model does what `Store` documents: an
//! attestation for a slot that has not ended is held until the tick that ends the slot.

const std = @import("std");
const Allocator = std.mem.Allocator;

pub const Root = [32]u8;

pub const Checkpoint = struct {
    epoch: u64,
    root: Root,
};

pub const PayloadStatus = enum(u8) {
    empty = 0,
    full = 1,
    pending = 2,
};

/// Optimistic sync status of one payload. A worse status has a higher value.
pub const Verdict = enum(u8) {
    valid = 1,
    syncing = 2,
    invalid = 3,
};

/// Effect of an engine verdict on the model.
pub const VerdictEffect = enum {
    applied,
    already_applied,
    contradiction,
    /// The payload is in the justified checkpoint's chain, which a client keeps (optimistic sync
    /// lets it exit instead).
    justified_payload,
};

const BASIS_POINTS = 10000;
const GENESIS_EPOCH = 0;
const ATTESTATION_TIMELINESS_INDEX = 0;
const PTC_TIMELINESS_INDEX = 1;

pub const Config = struct {
    slots_per_epoch: u64,
    slot_duration_ms: u64,
    attestation_due_bps: u64,
    payload_attestation_due_bps: u64,
    proposer_score_boost: u64,
    reorg_head_weight_threshold: u64,
    min_seed_lookahead: u64,
    /// Whether `validator` is in any beacon committee of `slot`.
    in_slot_committee: *const fn (slot: u64, validator: u64) bool,
    validator_count: usize,
    /// Effective balance in Gwei of `validator` in the state of `checkpoint`; every validator is
    /// active and unslashed.
    checkpoint_balance: *const fn (ctx: *const anyopaque, checkpoint: Checkpoint, validator: usize) u64,
    balance_ctx: *const anyopaque,
};

pub fn SpecStore(comptime ptc_size: usize) type {
    return struct {
        const Self = @This();

        pub const Node = struct {
            block: usize,
            payload_status: PayloadStatus,

            pub fn eql(a: Node, b: Node) bool {
                return a.block == b.block and a.payload_status == b.payload_status;
            }
        };

        pub const LatestMessage = struct {
            slot: u64,
            block: usize,
            payload_present: bool,
        };

        pub const Block = struct {
            root: Root,
            parent: ?usize,
            slot: u64,
            proposer_index: u64,
            bid_block_hash: Root,
            bid_parent_block_hash: Root,
            /// Post-state checkpoints.
            justified_checkpoint: Checkpoint,
            finalized_checkpoint: Checkpoint,
            /// `compute_pulled_up_tip` checkpoints; `unrealized_justified_checkpoint` is
            /// `store.unrealized_justifications[root]`.
            unrealized_justified_checkpoint: Checkpoint,
            unrealized_finalized_checkpoint: Checkpoint,
            block_timeliness: [2]bool,
            /// `root in store.payloads`.
            payload_verified: bool,
            payload_timeliness_vote: [ptc_size]?bool,
            payload_data_availability_vote: [ptc_size]?bool,
        };

        pub const NewBlock = struct {
            root: Root,
            parent: usize,
            slot: u64,
            proposer_index: u64,
            bid_block_hash: Root,
            bid_parent_block_hash: Root,
            justified_checkpoint: Checkpoint,
            finalized_checkpoint: Checkpoint,
            unrealized_justified_checkpoint: Checkpoint,
            unrealized_finalized_checkpoint: Checkpoint,
        };

        const HeldVote = struct {
            validator: usize,
            message: LatestMessage,
        };

        const PayloadVerdict = struct {
            hash: Root,
            verdict: Verdict,
        };

        pub const ViableLeaf = struct {
            node: Node,
            weight: u64,
        };

        allocator: Allocator,
        config: Config,
        time_ms: u64,
        genesis_time_ms: u64,
        justified_checkpoint: Checkpoint,
        finalized_checkpoint: Checkpoint,
        unrealized_justified_checkpoint: Checkpoint,
        unrealized_finalized_checkpoint: Checkpoint,
        proposer_boost_root: ?usize,
        equivocating_indices: []bool,
        latest_messages: []?LatestMessage,
        held_votes: std.ArrayList(HeldVote),
        blocks: std.ArrayList(Block),
        verdicts: std.ArrayList(PayloadVerdict),
        /// The payload the anchor's bid builds on, which the store does not hold.
        base_hash: Root,
        base_verdict: Verdict,

        /// `get_forkchoice_store` for an anchor at the start of `anchor_epoch` whose payload has
        /// not arrived.
        pub fn init(
            allocator: Allocator,
            config: Config,
            genesis_time_ms: u64,
            anchor: NewBlock,
        ) !Self {
            const checkpoint: Checkpoint = .{ .epoch = anchor.slot / config.slots_per_epoch, .root = anchor.root };
            var self: Self = .{
                .allocator = allocator,
                .config = config,
                .time_ms = genesis_time_ms + anchor.slot * config.slot_duration_ms,
                .genesis_time_ms = genesis_time_ms,
                .justified_checkpoint = checkpoint,
                .finalized_checkpoint = checkpoint,
                .unrealized_justified_checkpoint = checkpoint,
                .unrealized_finalized_checkpoint = checkpoint,
                .proposer_boost_root = null,
                .equivocating_indices = try allocator.alloc(bool, config.validator_count),
                .latest_messages = undefined,
                .held_votes = .empty,
                .blocks = .empty,
                .verdicts = .empty,
                .base_hash = anchor.bid_parent_block_hash,
                .base_verdict = .syncing,
            };
            errdefer allocator.free(self.equivocating_indices);
            @memset(self.equivocating_indices, false);
            self.latest_messages = try allocator.alloc(?LatestMessage, config.validator_count);
            errdefer allocator.free(self.latest_messages);
            @memset(self.latest_messages, null);
            try self.blocks.append(allocator, .{
                .root = anchor.root,
                .parent = null,
                .slot = anchor.slot,
                .proposer_index = anchor.proposer_index,
                .bid_block_hash = anchor.bid_block_hash,
                .bid_parent_block_hash = anchor.bid_parent_block_hash,
                .justified_checkpoint = checkpoint,
                .finalized_checkpoint = checkpoint,
                .unrealized_justified_checkpoint = checkpoint,
                .unrealized_finalized_checkpoint = checkpoint,
                .block_timeliness = .{ true, true },
                .payload_verified = false,
                .payload_timeliness_vote = @splat(null),
                .payload_data_availability_vote = @splat(null),
            });
            return self;
        }

        pub fn deinit(self: *Self) void {
            self.allocator.free(self.equivocating_indices);
            self.allocator.free(self.latest_messages);
            self.held_votes.deinit(self.allocator);
            self.blocks.deinit(self.allocator);
            self.verdicts.deinit(self.allocator);
            self.* = undefined;
        }

        // --- time -------------------------------------------------------------------------

        pub fn getCurrentSlot(self: *const Self) u64 {
            return (self.time_ms - self.genesis_time_ms) / self.config.slot_duration_ms;
        }

        pub fn getCurrentStoreEpoch(self: *const Self) u64 {
            return self.getCurrentSlot() / self.config.slots_per_epoch;
        }

        fn getTimeIntoSlotMs(self: *const Self) u64 {
            return (self.time_ms - self.genesis_time_ms) % self.config.slot_duration_ms;
        }

        fn getSlotComponentDurationMs(self: *const Self, basis_points: u64) u64 {
            return basis_points * self.config.slot_duration_ms / BASIS_POINTS;
        }

        pub fn computeStartSlotAtEpoch(self: *const Self, epoch: u64) u64 {
            return epoch * self.config.slots_per_epoch;
        }

        fn computeEpochAtSlot(self: *const Self, slot: u64) u64 {
            return slot / self.config.slots_per_epoch;
        }

        fn computeShufflingDependentSlot(self: *const Self, epoch: u64) u64 {
            const lookahead_epoch = epoch -| self.config.min_seed_lookahead;
            return self.computeStartSlotAtEpoch(lookahead_epoch) -| 1;
        }

        // --- helpers ----------------------------------------------------------------------

        pub fn blockIndex(self: *const Self, root: Root) ?usize {
            for (self.blocks.items, 0..) |*block, i| {
                if (std.mem.eql(u8, &block.root, &root)) return i;
            }
            return null;
        }

        pub fn isPayloadVerified(self: *const Self, block: usize) bool {
            return self.blocks.items[block].payload_verified;
        }

        pub fn payloadTimeliness(self: *const Self, block: usize, timely: bool) bool {
            if (!self.isPayloadVerified(block)) return !timely;
            var matching: u64 = 0;
            for (self.blocks.items[block].payload_timeliness_vote) |vote| {
                if (vote) |v| {
                    if (v == timely) matching += 1;
                }
            }
            return matching > ptc_size / 2;
        }

        pub fn payloadDataAvailability(self: *const Self, block: usize, available: bool) bool {
            if (!self.isPayloadVerified(block)) return !available;
            var matching: u64 = 0;
            for (self.blocks.items[block].payload_data_availability_vote) |vote| {
                if (vote) |v| {
                    if (v == available) matching += 1;
                }
            }
            return matching > ptc_size / 2;
        }

        pub fn getParentPayloadStatus(self: *const Self, block: usize) PayloadStatus {
            const b = &self.blocks.items[block];
            const parent = &self.blocks.items[b.parent.?];
            return if (std.mem.eql(u8, &b.bid_parent_block_hash, &parent.bid_block_hash)) .full else .empty;
        }

        fn isParentNodeFull(self: *const Self, block: usize) bool {
            return self.getParentPayloadStatus(block) == .full;
        }

        /// Null where the spec's lookup would leave the store.
        pub fn getAncestor(self: *const Self, node: Node, slot: u64) ?Node {
            const block = &self.blocks.items[node.block];
            if (block.slot > slot) {
                const parent_index = block.parent orelse return null;
                const parent: Node = .{ .block = parent_index, .payload_status = self.getParentPayloadStatus(node.block) };
                return self.getAncestor(parent, slot);
            }
            return node;
        }

        pub fn isAncestor(self: *const Self, node: Node, ancestor: Node) bool {
            const node_ancestor = self.getAncestor(node, self.blocks.items[ancestor.block].slot) orelse return false;
            if (node_ancestor.block != ancestor.block) return false;
            return node_ancestor.payload_status == ancestor.payload_status or ancestor.payload_status == .pending;
        }

        pub fn getCheckpointBlock(self: *const Self, block: usize, epoch: u64) ?usize {
            const epoch_first_slot = self.computeStartSlotAtEpoch(epoch);
            const node: Node = .{ .block = block, .payload_status = .pending };
            const ancestor = self.getAncestor(node, epoch_first_slot) orelse return null;
            return ancestor.block;
        }

        fn getSupportedNode(self: *const Self, message: LatestMessage) Node {
            const block = &self.blocks.items[message.block];
            const payload_status: PayloadStatus = if (block.slot < message.slot)
                (if (message.payload_present) .full else .empty)
            else
                .pending;
            return .{ .block = message.block, .payload_status = payload_status };
        }

        fn verdictIndex(self: *const Self, hash: Root) ?usize {
            for (self.verdicts.items, 0..) |entry, i| {
                if (std.mem.eql(u8, &entry.hash, &hash)) return i;
            }
            return null;
        }

        pub fn payloadVerdict(self: *const Self, hash: Root) ?Verdict {
            const i = self.verdictIndex(hash) orelse return null;
            return self.verdicts.items[i].verdict;
        }

        /// Optimistic sync: the worst verdict over the payloads `node` builds on, its own payload
        /// included for a `full` node.
        pub fn executionVerdict(self: *const Self, node: Node) Verdict {
            var worst = self.base_verdict;
            var current: ?Node = node;
            while (current) |n| {
                const block = &self.blocks.items[n.block];
                if (n.payload_status == .full) {
                    const own = self.payloadVerdict(block.bid_block_hash).?;
                    if (@backingInt(own) > @backingInt(worst)) worst = own;
                }
                current = if (block.parent) |parent| .{ .block = parent, .payload_status = self.getParentPayloadStatus(n.block) } else null;
            }
            return worst;
        }

        pub fn isRemoved(self: *const Self, node: Node) bool {
            return self.executionVerdict(node) == .invalid;
        }

        /// `store.checkpoint_states[store.justified_checkpoint].validators[validator].effective_balance`.
        fn justifiedBalance(self: *const Self, validator: usize) u64 {
            return self.config.checkpoint_balance(self.config.balance_ctx, self.justified_checkpoint, validator);
        }

        fn calculateCommitteeFraction(self: *const Self, committee_percent: u64) u64 {
            var total_balance: u64 = 0;
            for (0..self.config.validator_count) |index| total_balance += self.justifiedBalance(index);
            const committee_weight = total_balance / self.config.slots_per_epoch;
            return (committee_weight * committee_percent) / 100;
        }

        pub fn getAttestationScore(self: *const Self, node: Node) u64 {
            var score: u64 = 0;
            for (0..self.config.validator_count) |index| {
                const message = self.latest_messages[index] orelse continue;
                if (self.equivocating_indices[index]) continue;
                const supported = self.getSupportedNode(message);
                if (self.isRemoved(supported)) continue;
                if (self.isAncestor(supported, node)) score += self.justifiedBalance(index);
            }
            return score;
        }

        fn getProposerScore(self: *const Self) u64 {
            return self.calculateCommitteeFraction(self.config.proposer_score_boost);
        }

        pub fn isHeadWeak(self: *const Self, head: usize) bool {
            const reorg_threshold = self.calculateCommitteeFraction(self.config.reorg_head_weight_threshold);
            const head_block = &self.blocks.items[head];
            const head_node: Node = .{ .block = head, .payload_status = .pending };
            var head_weight = self.getAttestationScore(head_node);
            for (0..self.config.validator_count) |index| {
                if (self.config.in_slot_committee(head_block.slot, index) and self.equivocating_indices[index]) {
                    head_weight += self.justifiedBalance(index);
                }
            }
            return head_weight < reorg_threshold;
        }

        pub fn shouldApplyProposerBoost(self: *const Self) bool {
            const boost = self.proposer_boost_root orelse return false;
            if (self.isRemoved(.{ .block = boost, .payload_status = .pending })) return false;
            const block = &self.blocks.items[boost];
            const parent_root = block.parent.?;
            const parent = &self.blocks.items[parent_root];
            const slot = block.slot;

            if (parent.slot + 1 < slot) return true;
            if (!self.isHeadWeak(parent_root)) return true;

            for (self.blocks.items, 0..) |*other, root| {
                if (other.block_timeliness[PTC_TIMELINESS_INDEX] and
                    other.proposer_index == parent.proposer_index and
                    other.slot + 1 == slot and
                    root != parent_root) return false;
            }
            return true;
        }

        pub fn isPreviousSlotPayloadDecision(self: *const Self, node: Node) bool {
            const is_previous_slot = self.blocks.items[node.block].slot + 1 == self.getCurrentSlot();
            const is_payload_decision = node.payload_status == .empty or node.payload_status == .full;
            return is_previous_slot and is_payload_decision;
        }

        pub fn shouldExtendPayload(self: *const Self, block: usize) bool {
            std.debug.assert(self.blocks.items[block].slot + 1 == self.getCurrentSlot());
            if (!self.isPayloadVerified(block)) return false;
            const payload_is_timely = self.payloadTimeliness(block, true);
            const payload_data_is_available = self.payloadDataAvailability(block, true);
            if (payload_is_timely and payload_data_is_available) return true;
            const proposer_root = self.proposer_boost_root orelse return true;
            if (self.blocks.items[proposer_root].parent.? != block) return true;
            return self.isParentNodeFull(proposer_root);
        }

        pub fn shouldBuildOnFull(self: *const Self, head: Node, slot: u64) bool {
            std.debug.assert(head.payload_status != .pending);
            if (self.blocks.items[head.block].slot + 1 != slot) return head.payload_status == .full;
            if (head.payload_status == .empty) return false;
            if (self.payloadTimeliness(head.block, false)) return false;
            if (self.payloadDataAvailability(head.block, false)) return false;
            return true;
        }

        fn getPayloadStatusTiebreaker(self: *const Self, node: Node) u8 {
            if (self.isPreviousSlotPayloadDecision(node)) {
                if (node.payload_status == .empty) return 1;
                if (self.shouldExtendPayload(node.block)) return 2;
                return 0;
            }
            return @backingInt(node.payload_status);
        }

        pub fn getWeight(self: *const Self, node: Node) u64 {
            if (self.isPreviousSlotPayloadDecision(node)) return 0;
            const attestation_score = self.getAttestationScore(node);
            if (!self.shouldApplyProposerBoost()) return attestation_score;
            var proposer_score: u64 = 0;
            const proposer_boost_node: Node = .{ .block = self.proposer_boost_root.?, .payload_status = .pending };
            if (self.isAncestor(proposer_boost_node, node)) proposer_score = self.getProposerScore();
            return attestation_score + proposer_score;
        }

        fn getVotingSource(self: *const Self, block_index: usize) Checkpoint {
            const block = &self.blocks.items[block_index];
            const current_epoch = self.getCurrentStoreEpoch();
            const block_epoch = self.computeEpochAtSlot(block.slot);
            if (current_epoch > block_epoch) return block.unrealized_justified_checkpoint;
            return block.justified_checkpoint;
        }

        /// Caller frees the result.
        pub fn getNodeChildren(self: *const Self, node: Node) ![]Node {
            var children: std.ArrayList(Node) = .empty;
            errdefer children.deinit(self.allocator);
            if (node.payload_status == .pending) {
                try children.append(self.allocator, .{ .block = node.block, .payload_status = .empty });
                const full: Node = .{ .block = node.block, .payload_status = .full };
                if (self.isPayloadVerified(node.block) and !self.isRemoved(full)) try children.append(self.allocator, full);
            } else {
                for (self.blocks.items, 0..) |*block, root| {
                    const parent = block.parent orelse continue;
                    if (parent == node.block and node.payload_status == self.getParentPayloadStatus(root)) {
                        try children.append(self.allocator, .{ .block = root, .payload_status = .pending });
                    }
                }
            }
            return children.toOwnedSlice(self.allocator);
        }

        fn filterNodeTree(self: *const Self, node: Node, out: *std.ArrayList(Node)) !bool {
            const children = try self.getNodeChildren(node);
            defer self.allocator.free(children);

            if (children.len > 0) {
                var any_viable = false;
                for (children) |child| {
                    if (try self.filterNodeTree(child, out)) any_viable = true;
                }
                if (any_viable) try out.append(self.allocator, node);
                return any_viable;
            }

            const current_epoch = self.getCurrentStoreEpoch();
            const voting_source = self.getVotingSource(node.block);
            const correct_justified = self.justified_checkpoint.epoch == GENESIS_EPOCH or
                voting_source.epoch == self.justified_checkpoint.epoch or
                voting_source.epoch + 2 >= current_epoch;

            const finalized_checkpoint_block = self.getCheckpointBlock(node.block, self.finalized_checkpoint.epoch);
            const correct_finalized = self.finalized_checkpoint.epoch == GENESIS_EPOCH or
                (finalized_checkpoint_block != null and
                    std.mem.eql(u8, &self.finalized_checkpoint.root, &self.blocks.items[finalized_checkpoint_block.?].root));

            if (correct_justified and correct_finalized) {
                try out.append(self.allocator, node);
                return true;
            }
            return false;
        }

        /// Caller frees the result.
        pub fn getFilteredNodeTree(self: *const Self) ![]Node {
            var out: std.ArrayList(Node) = .empty;
            errdefer out.deinit(self.allocator);
            const base: Node = .{ .block = self.blockIndex(self.justified_checkpoint.root).?, .payload_status = .pending };
            _ = try self.filterNodeTree(base, &out);
            return out.toOwnedSlice(self.allocator);
        }

        fn contains(nodes: []const Node, node: Node) bool {
            for (nodes) |n| {
                if (n.eql(node)) return true;
            }
            return false;
        }

        pub fn getHead(self: *const Self) !Node {
            const nodes = try self.getFilteredNodeTree();
            defer self.allocator.free(nodes);
            const justified = self.blockIndex(self.justified_checkpoint.root).?;
            if (nodes.len == 0) return .{ .block = justified, .payload_status = .empty };

            var head: Node = .{ .block = justified, .payload_status = .pending };
            while (true) {
                const children = try self.getNodeChildren(head);
                defer self.allocator.free(children);
                var best: ?Node = null;
                for (children) |child| {
                    if (!contains(nodes, child)) continue;
                    if (best == null or self.headKeyGreater(child, best.?)) best = child;
                }
                head = best orelse return head;
            }
        }

        /// `max` key `(get_weight, root, get_payload_status_tiebreaker)`.
        fn headKeyGreater(self: *const Self, a: Node, b: Node) bool {
            const weight_a = self.getWeight(a);
            const weight_b = self.getWeight(b);
            if (weight_a != weight_b) return weight_a > weight_b;
            switch (std.mem.order(u8, &self.blocks.items[a.block].root, &self.blocks.items[b.block].root)) {
                .gt => return true,
                .lt => return false,
                .eq => {},
            }
            return self.getPayloadStatusTiebreaker(a) > self.getPayloadStatusTiebreaker(b);
        }

        /// Spec test helper `get_viable_for_head_checks`: leaves reached from the justified
        /// `pending` node through children in the filtered node tree, with their weights. The
        /// justified node is a leaf when none of its children is in the tree. Caller frees the
        /// result.
        pub fn viableLeaves(self: *const Self) ![]ViableLeaf {
            const nodes = try self.getFilteredNodeTree();
            defer self.allocator.free(nodes);
            var leaves: std.ArrayList(ViableLeaf) = .empty;
            errdefer leaves.deinit(self.allocator);
            var pending_nodes: std.ArrayList(Node) = .empty;
            defer pending_nodes.deinit(self.allocator);
            try pending_nodes.append(self.allocator, .{ .block = self.blockIndex(self.justified_checkpoint.root).?, .payload_status = .pending });
            while (pending_nodes.pop()) |node| {
                const children = try self.getNodeChildren(node);
                defer self.allocator.free(children);
                var any_child = false;
                for (children) |child| {
                    if (!contains(nodes, child)) continue;
                    any_child = true;
                    try pending_nodes.append(self.allocator, child);
                }
                if (!any_child) try leaves.append(self.allocator, .{ .node = node, .weight = self.getWeight(node) });
            }
            return leaves.toOwnedSlice(self.allocator);
        }

        // --- handlers ---------------------------------------------------------------------

        fn updateCheckpoints(self: *Self, justified: Checkpoint, finalized: Checkpoint) void {
            if (justified.epoch > self.justified_checkpoint.epoch) self.justified_checkpoint = justified;
            if (finalized.epoch > self.finalized_checkpoint.epoch) self.finalized_checkpoint = finalized;
        }

        fn updateUnrealizedCheckpoints(self: *Self, justified: Checkpoint, finalized: Checkpoint) void {
            if (justified.epoch > self.unrealized_justified_checkpoint.epoch) self.unrealized_justified_checkpoint = justified;
            if (finalized.epoch > self.unrealized_finalized_checkpoint.epoch) self.unrealized_finalized_checkpoint = finalized;
        }

        pub fn onTick(self: *Self, time_ms: u64) void {
            const tick_slot = (time_ms - self.genesis_time_ms) / self.config.slot_duration_ms;
            while (self.getCurrentSlot() < tick_slot) {
                const next_slot = self.getCurrentSlot() + 1;
                self.onTickPerSlot(self.genesis_time_ms + next_slot * self.config.slot_duration_ms);
            }
            self.onTickPerSlot(time_ms);
        }

        fn onTickPerSlot(self: *Self, time_ms: u64) void {
            const previous_slot = self.getCurrentSlot();
            self.time_ms = time_ms;
            const current_slot = self.getCurrentSlot();
            if (current_slot > previous_slot) self.proposer_boost_root = null;
            if (current_slot > previous_slot and current_slot % self.config.slots_per_epoch == 0) {
                self.updateCheckpoints(self.unrealized_justified_checkpoint, self.unrealized_finalized_checkpoint);
            }
            if (current_slot > previous_slot) self.applyHeldVotes();
        }

        fn applyHeldVotes(self: *Self) void {
            const current_slot = self.getCurrentSlot();
            var kept: usize = 0;
            for (self.held_votes.items) |held| {
                if (current_slot >= held.message.slot + 1) {
                    self.updateLatestMessage(held.validator, held.message);
                } else {
                    self.held_votes.items[kept] = held;
                    kept += 1;
                }
            }
            self.held_votes.shrinkRetainingCapacity(kept);
        }

        /// `on_block` after its assertions and `state_transition`, which the caller has checked.
        pub fn onBlock(self: *Self, new: NewBlock) !void {
            const head = try self.getHead();
            try self.blocks.append(self.allocator, .{
                .root = new.root,
                .parent = new.parent,
                .slot = new.slot,
                .proposer_index = new.proposer_index,
                .bid_block_hash = new.bid_block_hash,
                .bid_parent_block_hash = new.bid_parent_block_hash,
                .justified_checkpoint = new.justified_checkpoint,
                .finalized_checkpoint = new.finalized_checkpoint,
                .unrealized_justified_checkpoint = new.unrealized_justified_checkpoint,
                .unrealized_finalized_checkpoint = new.unrealized_finalized_checkpoint,
                .block_timeliness = .{ false, false },
                .payload_verified = false,
                .payload_timeliness_vote = @splat(null),
                .payload_data_availability_vote = @splat(null),
            });
            const index = self.blocks.items.len - 1;
            self.recordBlockTimeliness(index);
            self.updateProposerBoostRoot(head.block, index);
            self.updateCheckpoints(new.justified_checkpoint, new.finalized_checkpoint);
            self.updateUnrealizedCheckpoints(new.unrealized_justified_checkpoint, new.unrealized_finalized_checkpoint);
            if (self.computeEpochAtSlot(new.slot) < self.getCurrentStoreEpoch()) {
                self.updateCheckpoints(new.unrealized_justified_checkpoint, new.unrealized_finalized_checkpoint);
            }
        }

        fn recordBlockTimeliness(self: *Self, index: usize) void {
            const block = &self.blocks.items[index];
            const time_into_slot_ms = self.getTimeIntoSlotMs();
            const is_current_slot = self.getCurrentSlot() == block.slot;
            block.block_timeliness = .{
                is_current_slot and time_into_slot_ms < self.getSlotComponentDurationMs(self.config.attestation_due_bps),
                is_current_slot and time_into_slot_ms < self.getSlotComponentDurationMs(self.config.payload_attestation_due_bps),
            };
        }

        fn getShufflingDependentRoot(self: *const Self, block: usize, epoch: u64) Root {
            const node: Node = .{ .block = block, .payload_status = .pending };
            const dependent_slot = self.computeShufflingDependentSlot(epoch);
            return self.blocks.items[self.getAncestor(node, dependent_slot).?.block].root;
        }

        fn updateProposerBoostRoot(self: *Self, head: usize, root: usize) void {
            const is_first_block = self.proposer_boost_root == null;
            const is_timely = self.blocks.items[root].block_timeliness[ATTESTATION_TIMELINESS_INDEX];
            const epoch = self.getCurrentStoreEpoch();
            const head_dependent_root = self.getShufflingDependentRoot(head, epoch);
            const block_dependent_root = self.getShufflingDependentRoot(root, epoch);
            const is_same_dependent_root = std.mem.eql(u8, &head_dependent_root, &block_dependent_root);
            if (is_timely and is_first_block and is_same_dependent_root) self.proposer_boost_root = root;
        }

        /// `on_attestation` after `validate_on_attestation`, which the caller has checked except
        /// for the slot having ended.
        pub fn onAttestation(self: *Self, slot: u64, block: usize, payload_present: bool, attesting_indices: []const usize) !void {
            const message: LatestMessage = .{ .slot = slot, .block = block, .payload_present = payload_present };
            for (attesting_indices) |validator| {
                if (self.getCurrentSlot() >= slot + 1) {
                    self.updateLatestMessage(validator, message);
                } else {
                    try self.held_votes.append(self.allocator, .{ .validator = validator, .message = message });
                }
            }
        }

        fn updateLatestMessage(self: *Self, validator: usize, message: LatestMessage) void {
            if (self.equivocating_indices[validator]) return;
            const latest = &self.latest_messages[validator];
            if (latest.* == null or message.slot > latest.*.?.slot) latest.* = message;
        }

        /// `on_attester_slashing` for the validators in both attestations.
        pub fn onAttesterSlashing(self: *Self, indices: []const usize) void {
            for (indices) |index| self.equivocating_indices[index] = true;
        }

        /// `on_payload_attestation_message` for each position, after the PTC and signature checks.
        pub fn onPayloadAttestation(self: *Self, block: usize, slot: u64, positions: []const u16, payload_present: bool, blob_data_available: bool) void {
            const b = &self.blocks.items[block];
            if (slot != b.slot) return;
            for (positions) |position| {
                b.payload_timeliness_vote[position] = payload_present;
                b.payload_data_availability_vote[position] = blob_data_available;
            }
        }

        /// `on_execution_payload_envelope`. The engine rejects a payload it already judged invalid.
        pub fn onExecutionPayloadEnvelope(self: *Self, block: usize, valid: bool) !void {
            const hash = self.blocks.items[block].bid_block_hash;
            if (self.payloadVerdict(hash)) |verdict| {
                if (verdict == .invalid) return error.PayloadInvalidToValid;
            } else {
                try self.verdicts.append(self.allocator, .{ .hash = hash, .verdict = .syncing });
            }
            self.blocks.items[block].payload_verified = true;
            if (valid) std.debug.assert(self.markValid(.{ .block = block, .payload_status = .full }) != .contradiction);
        }

        /// Optimistic sync `VALID` for `node`'s payload chain: every payload below a valid one is
        /// valid.
        fn markValid(self: *Self, node: Node) VerdictEffect {
            if (self.executionVerdict(node) == .invalid) return .contradiction;
            var changed = false;
            var current: ?Node = node;
            while (current) |n| {
                const block = &self.blocks.items[n.block];
                if (n.payload_status == .full) {
                    const i = self.verdictIndex(block.bid_block_hash).?;
                    if (self.verdicts.items[i].verdict == .syncing) changed = true;
                    self.verdicts.items[i].verdict = .valid;
                }
                current = if (block.parent) |parent| .{ .block = parent, .payload_status = self.getParentPayloadStatus(n.block) } else null;
            }
            if (self.base_verdict == .syncing) changed = true;
            self.base_verdict = .valid;
            return if (changed) .applied else .already_applied;
        }

        /// `VALID` for the payload with `hash`, delivered by some block in the model or the base.
        pub fn onPayloadValid(self: *Self, hash: Root) VerdictEffect {
            for (self.blocks.items, 0..) |*block, i| {
                if (block.payload_verified and std.mem.eql(u8, &block.bid_block_hash, &hash)) {
                    return self.markValid(.{ .block = i, .payload_status = .full });
                }
            }
            std.debug.assert(std.mem.eql(u8, &hash, &self.base_hash));
            return switch (self.base_verdict) {
                .invalid => .contradiction,
                .valid => .already_applied,
                .syncing => blk: {
                    self.base_verdict = .valid;
                    break :blk .applied;
                },
            };
        }

        /// `INVALID` for `block`'s own payload with the payload it builds on as the latest valid
        /// hash.
        pub fn onPayloadInvalid(self: *Self, block: usize) VerdictEffect {
            const node: Node = .{ .block = block, .payload_status = .full };
            switch (self.executionVerdict(node)) {
                .invalid => return .already_applied,
                .valid => return .contradiction,
                .syncing => {},
            }
            const hash = self.blocks.items[block].bid_block_hash;
            if (self.isCheckpointPayload(self.justified_checkpoint, hash)) return .justified_payload;
            const i = self.verdictIndex(hash).?;
            self.verdicts.items[i].verdict = .invalid;
            return .applied;
        }

        /// Whether a payload with `hash` is in the payload chain of `checkpoint`'s `pending` node.
        pub fn isCheckpointPayload(self: *const Self, checkpoint: Checkpoint, hash: Root) bool {
            var current: ?Node = .{ .block = self.blockIndex(checkpoint.root).?, .payload_status = .pending };
            while (current) |n| {
                const block = &self.blocks.items[n.block];
                if (n.payload_status == .full and std.mem.eql(u8, &block.bid_block_hash, &hash)) return true;
                current = if (block.parent) |parent| .{ .block = parent, .payload_status = self.getParentPayloadStatus(n.block) } else null;
            }
            return false;
        }
    };
}
