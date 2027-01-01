const std = @import("std");
const testing = std.testing;
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const ssz = @import("ssz");
const state_transition = @import("state_transition");
const CachedBeaconState = state_transition.CachedBeaconState;
const TestCachedBeaconState = state_transition.test_utils.TestCachedBeaconState;
const AnyBeaconBlock = @import("fork_types").AnyBeaconBlock;
const AnySignedBeaconBlock = @import("fork_types").AnySignedBeaconBlock;
const preset = @import("preset").preset;
const store_mod = @import("store.zig");
const Store = store_mod.Store;
const Checkpoint = store_mod.Checkpoint;
const JustifiedBalances = store_mod.JustifiedBalances;
const StateProvider = store_mod.StateProvider;
const NO_BLOCK = store_mod.NO_BLOCK;
const VerdictResult = store_mod.VerdictResult;
const distinct_votes_mod = @import("distinct_votes.zig");
const head_mod = @import("head.zig");
const FastConfirmation = @import("fast_confirmation.zig").FastConfirmation;

const validator_count = 64;

const Provider = struct {
    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!JustifiedBalances {
        const increments = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(increments);
        @memset(increments, 32);
        var active = try std.bit_set.Dynamic.initFull(allocator, validator_count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    fn slotCommitteeMembers(_: *anyopaque, _: std.mem.Allocator, _: store_mod.Root, _: store_mod.Slot, _: *std.ArrayList(store_mod.ValidatorIndex)) anyerror!void {}

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
    };

    var instance: u8 = 0;

    fn stateProvider() StateProvider {
        return .{ .ctx = &instance, .vtable = &vtable };
    }
};

const Chain = struct {
    allocator: std.mem.Allocator,
    pool: Node.Pool,
    test_state: TestCachedBeaconState,
    anchor_block: ct.electra.BeaconBlock.Type,
    anchor_root: [32]u8,
    store: Store,
    states: std.ArrayList(*CachedBeaconState),
    blocks: std.ArrayList(*ct.electra.SignedBeaconBlock.Type),

    fn init(self: *Chain, allocator: std.mem.Allocator) !void {
        self.allocator = allocator;
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
        errdefer self.pool.deinit();
        self.test_state = try TestCachedBeaconState.init(allocator, &self.pool, validator_count);
        errdefer self.test_state.deinit();
        const cached_state = self.test_state.cached_state;
        // The generated state ends an epoch. `get_forkchoice_store` takes the anchor as the
        // checkpoint block of its epoch, so start it at the next epoch's first slot.
        try state_transition.processSlots(allocator, testing.io, cached_state, try cached_state.state.slot() + 1, null, null);
        // Make the state's latest block header describe the synthetic anchor block, so
        // children of the anchor pass `process_block_header`.
        self.anchor_block = ct.electra.BeaconBlock.default_value;
        self.anchor_block.slot = try cached_state.state.slot();
        var header = ct.phase0.BeaconBlockHeader.default_value;
        header.slot = self.anchor_block.slot;
        try ct.electra.BeaconBlockBody.value.hashTreeRoot(&self.anchor_block.body, &header.body_root);
        try cached_state.state.setLatestBlockHeader(&header);
        self.anchor_block.state_root = (try cached_state.state.hashTreeRoot()).*;
        const block: AnyBeaconBlock = .{ .full_electra = &self.anchor_block };
        try block.hashTreeRoot(&self.anchor_root);
        self.states = .empty;
        self.blocks = .empty;
        self.store = try Store.init(allocator, testing.io, cached_state.config, cached_state, block, .valid, Provider.stateProvider());
    }

    fn deinit(self: *Chain) void {
        self.store.deinit();
        for (self.states.items) |state| {
            state.deinit();
            self.allocator.destroy(state);
        }
        self.states.deinit(self.allocator);
        for (self.blocks.items) |block| {
            ct.electra.SignedBeaconBlock.value.deinit(self.allocator, block);
            self.allocator.destroy(block);
        }
        self.blocks.deinit(self.allocator);
        self.test_state.deinit();
        self.pool.deinit();
    }

    fn anchorState(self: *Chain) *CachedBeaconState {
        return self.test_state.cached_state;
    }

    /// A valid empty block on `parent_state`; `graffiti` tells siblings apart.
    fn addBlock(self: *Chain, parent_state: *CachedBeaconState, parent_root: [32]u8, graffiti: u8) !struct { root: [32]u8, state: *CachedBeaconState } {
        const allocator = self.allocator;
        const signed = try allocator.create(ct.electra.SignedBeaconBlock.Type);
        errdefer allocator.destroy(signed);
        signed.* = ct.electra.SignedBeaconBlock.default_value;
        const slot = try parent_state.state.slot() + 1;
        signed.message.slot = slot;
        signed.message.proposer_index = try parent_state.epoch_cache.getBeaconProposer(slot, null);
        signed.message.parent_root = parent_root;
        signed.message.body.graffiti[0] = graffiti;
        signed.message.body.execution_payload.timestamp = (try parent_state.state.genesisTime()) + slot * parent_state.config.chain.SECONDS_PER_SLOT;
        const epoch = state_transition.computeEpochAtSlot(slot);
        signed.message.body.execution_payload.prev_randao = (try state_transition.getRandaoMix(.electra, parent_state.state.castToFork(.electra), epoch)).*;

        const post_state = try state_transition.stateTransition(allocator, testing.io, parent_state, .{ .full_electra = signed }, .{
            .verify_signatures = false,
            .verify_proposer = false,
            .verify_state_root = false,
            .transfer_cache = false,
        }, null);
        errdefer {
            post_state.deinit();
            allocator.destroy(post_state);
        }
        // `process_block_header` zeroes the header's state root, so the block's own state
        // root can be filled in after the transition and still match the next slot's header.
        signed.message.state_root = (try post_state.state.hashTreeRoot()).*;
        const block: AnyBeaconBlock = .{ .full_electra = &signed.message };
        var root: [32]u8 = undefined;
        try block.hashTreeRoot(&root);
        try self.store.onBlock(testing.io, block, root, post_state, .valid);
        try self.states.append(allocator, post_state);
        try self.blocks.append(allocator, signed);
        return .{ .root = root, .state = post_state };
    }

    fn tickToSlot(self: *Chain, slot: u64) !void {
        try self.store.onTick(self.store.slotStartMs(slot));
    }
};

fn indexedAttestation(indices: []u64, slot: u64, root: [32]u8, target: Checkpoint) ct.electra.IndexedAttestation.Type {
    var attestation = ct.electra.IndexedAttestation.default_value;
    attestation.attesting_indices = .initBuffer(indices);
    attestation.attesting_indices.items.len = indices.len;
    attestation.data = .{
        .slot = slot,
        .index = 0,
        .beacon_block_root = root,
        .source = .{ .epoch = 0, .root = @splat(0) },
        .target = target,
    };
    return attestation;
}

test "init starts the store at the anchor slot with the anchor as head" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;
    const anchor_slot = chain.anchor_block.slot;

    try testing.expectEqual(anchor_slot, store.currentSlot());
    const head = try store.getHead();
    try testing.expectEqualSlices(u8, &chain.anchor_root, &store.blockRoot(head.block));
    try testing.expectEqual(store_mod.PayloadStatus.pending, head.payload_status);
    try testing.expectEqual(@as(u64, validator_count * 32 * preset.EFFECTIVE_BALANCE_INCREMENT), store.justified_total_balance);

    try chain.tickToSlot(anchor_slot + 1);
    try testing.expectEqual(anchor_slot + 1, store.currentSlot());
    try testing.expectEqual(@as(u64, 0), store.timeIntoSlotMs());
    try testing.expectError(error.PreGenesisTime, store.onTick(0));
    // 3333 basis points round to a third of the slot.
    try testing.expectEqual(store.config.chain.SLOT_DURATION_MS / 3, store.attestationDueMs());

    const heads = try store.viableHeads(testing.allocator);
    defer testing.allocator.free(heads);
    try testing.expectEqual(@as(usize, 1), heads.len);
    try testing.expectEqual(@as(u64, 0), heads[0].weight);
}

test "store tracks blocks, votes, equivocations and pruning on a two-branch chain" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;
    const anchor_slot = chain.anchor_block.slot;
    const anchor = chain.anchorState();

    // Blocks from the future are rejected before any state work.
    {
        var future = ct.electra.BeaconBlock.default_value;
        future.slot = anchor_slot + 1;
        future.parent_root = chain.anchor_root;
        const block: AnyBeaconBlock = .{ .full_electra = &future };
        try testing.expectError(error.FutureBlock, store.validateBlock(block, @splat(1)));
        var orphan = ct.electra.BeaconBlock.default_value;
        orphan.slot = anchor_slot;
        const orphan_block: AnyBeaconBlock = .{ .full_electra = &orphan };
        try testing.expectError(error.UnknownParent, store.validateBlock(orphan_block, @splat(2)));
    }

    try chain.tickToSlot(anchor_slot + 1);
    const a = try chain.addBlock(anchor, chain.anchor_root, 1);
    const a_index = store.blockIndex(a.root).?;
    // The dependent slot is older than the anchor, so the timely first block gets no boost.
    try testing.expectEqualSlices(u8, &@as([32]u8, @splat(0)), &store.proposer_boost_root);
    try testing.expectEqual(a_index, (try store.getHead()).block);

    const a2 = try chain.addBlock(anchor, chain.anchor_root, 2);
    const a2_index = store.blockIndex(a2.root).?;
    // No boost, no votes: ties break on the lexicographically higher root.
    const higher = if (std.mem.order(u8, &a.root, &a2.root) == .gt) a_index else a2_index;
    try testing.expectEqual(higher, (try store.getHead()).block);
    try testing.expectEqual(@as(u64, 0), try store.getWeight(Store.pendingNode(a_index)));
    try testing.expectEqual(@as(u64, 0), try store.getWeight(Store.pendingNode(a2_index)));

    const vote_slot = anchor_slot + 1;
    const target: Checkpoint = .{ .epoch = state_transition.computeEpochAtSlot(vote_slot), .root = chain.anchor_root };
    var indices = [_]u64{0};
    var vote = indexedAttestation(&indices, vote_slot, a2.root, target);

    try chain.tickToSlot(anchor_slot + 2);
    try testing.expectEqual(higher, (try store.getHead()).block);

    const b = try chain.addBlock(a.state, a.root, 3);
    const b_index = store.blockIndex(b.root).?;
    try testing.expectEqual(a_index, store.getAncestor(Store.pendingNode(b_index), anchor_slot + 1).?.block);
    try testing.expectEqual(@as(u32, 0), store.getAncestor(Store.pendingNode(b_index), anchor_slot).?.block);
    try testing.expect(store.isAncestor(Store.pendingNode(b_index), Store.pendingNode(a_index)));
    try testing.expect(!store.isAncestor(Store.pendingNode(b_index), Store.pendingNode(a2_index)));
    try testing.expect(!store.isAncestor(Store.pendingNode(a2_index), Store.pendingNode(b_index)));

    // Validator 0 votes for the sibling branch once the boost on `b` has worn off.
    try chain.tickToSlot(anchor_slot + 3);
    try store.onAttestation(.{ .electra = &vote }, false);
    try testing.expectEqual(a2_index, (try store.getHead()).block);
    try testing.expectEqual(@as(u64, 32 * preset.EFFECTIVE_BALANCE_INCREMENT), try store.getWeight(Store.pendingNode(a2_index)));

    // A second vote in the same epoch does not replace the latest message.
    var same_epoch = indexedAttestation(&indices, vote_slot, a.root, target);
    try store.onAttestation(.{ .electra = &same_epoch }, false);
    try testing.expectEqual(a2_index, store.latestMessage(0).?.block);

    var slashing = ct.electra.AttesterSlashing.default_value;
    slashing.attestation_1 = vote;
    slashing.attestation_2 = same_epoch;
    try store.onAttesterSlashing(.{ .electra = &slashing });
    try testing.expect(store.isEquivocating(0));
    const tie_head = if (higher == a_index) b_index else a2_index;
    try testing.expectEqual(tie_head, (try store.getHead()).block);
    try testing.expectEqual(@as(u64, 0), try store.getWeight(Store.pendingNode(a2_index)));
    var not_slashable = ct.electra.AttesterSlashing.default_value;
    not_slashable.attestation_1 = vote;
    not_slashable.attestation_2 = vote;
    try testing.expectError(error.NotSlashableAttestationData, store.onAttesterSlashing(.{ .electra = &not_slashable }));

    // Pruning at the anchor does nothing; finalizing `a` drops the anchor and the sibling.
    try testing.expectEqual(@as(usize, 0), try store.prune(store.finalized_checkpoint.root));
    store.finalized_checkpoint = .{ .epoch = target.epoch, .root = a.root };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(@as(usize, 2), store.blockCount());
    try testing.expectEqual(@as(?u32, 0), store.blockIndex(a.root));
    try testing.expectEqual(@as(?u32, 1), store.blockIndex(b.root));
    try testing.expectEqual(@as(?u32, null), store.blockIndex(a2.root));
    try testing.expectEqual(NO_BLOCK, store.blocks.items(.parent)[0]);
    try testing.expectEqual(@as(u32, 0), store.blocks.items(.parent)[1]);
    try testing.expectEqual(NO_BLOCK, store.latestMessage(0).?.block);
    try testing.expectEqual(vote_slot, store.latestMessage(0).?.slot);
    try testing.expectEqual(@as(u32, 1), (try store.getHead()).block);
}

test "getHead returns the tip of a chain imported from summaries" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const zero: [32]u8 = @splat(0);
    var anchor_root: [32]u8 = zero;
    anchor_root[31] = 1;
    const genesis: Checkpoint = .{ .epoch = 0, .root = anchor_root };
    var store = try Store.initFromSummary(allocator, config, 0, .{
        .root = anchor_root,
        .parent_root = zero,
        .slot = 0,
        .proposer_index = 0,
        .state_root = zero,
        .fork = .electra,
        .justified_checkpoint = genesis,
        .finalized_checkpoint = genesis,
        .unrealized_justified_checkpoint = genesis,
        .unrealized_finalized_checkpoint = genesis,
        .execution_status = .pre_merge,
    }, 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(64));
    var parent_root = anchor_root;
    for (1..64) |slot| {
        var root: [32]u8 = anchor_root;
        std.mem.writeInt(u64, root[0..8], slot, .little);
        try store.onBlockSummary(.{
            .root = root,
            .parent_root = parent_root,
            .slot = slot,
            .proposer_index = 0,
            .state_root = root,
            .fork = .electra,
            .justified_checkpoint = genesis,
            .finalized_checkpoint = genesis,
            .unrealized_justified_checkpoint = .{ .epoch = @min(slot / preset.SLOTS_PER_EPOCH, 1), .root = anchor_root },
            .unrealized_finalized_checkpoint = genesis,
            .execution_status = .pre_merge,
        });
        parent_root = root;
    }
    try testing.expectEqual(@as(usize, 64), store.blockCount());
    // Blocks from epoch 1 pulled the unrealized justification up into the store.
    try testing.expectEqual(@as(u64, 1), store.justified_checkpoint.epoch);
    const head = try store.getHead();
    try testing.expectEqual(@as(u64, 63), store.blockSlot(head.block));
}

/// Balances that change with the checkpoint epoch: increments vary, some validators
/// drop to zero and return, and the list alternately shrinks and grows.
const VaryingProvider = struct {
    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, checkpoint: Checkpoint) anyerror!JustifiedBalances {
        const count = validator_count - 4 + (checkpoint.epoch % 2) * 8;
        const increments = try allocator.alloc(u16, count);
        errdefer allocator.free(increments);
        for (increments, 0..) |*increment, i| increment.* = 32 - @as(u16, @intFromBool(i % 8 == checkpoint.epoch % 8));
        var active = try std.bit_set.Dynamic.initFull(allocator, count);
        errdefer active.deinit(allocator);
        for (0..count) |i| {
            if ((i + checkpoint.epoch) % 13 == 0) active.unset(i);
        }
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = Provider.slotCommitteeMembers,
    };
};

/// Compares the incremental totals with a full recount, then restores the incremental state
/// so a wrong count keeps showing up in later rounds.
fn expectVoteWeightsMatchRecount(store: *Store) !void {
    const cache = &store.head_cache;
    _ = try store.getHead();
    try testing.expectEqual(@as(usize, 0), cache.changed_count);
    const vote_changes_total = cache.vote_changes_total;
    cache.dirty = true;
    _ = try store.getHead();
    try testing.expectEqual(vote_changes_total, cache.vote_changes_total);
    const weights = try testing.allocator.dupe(u64, cache.vote_weight.items);
    defer testing.allocator.free(weights);
    cache.dirty = true;
    _ = try store.getHead();
    try testing.expectEqualSlices(u64, weights, cache.vote_weight.items);
    const applied = try testing.allocator.dupe(u32, cache.applied_votes.items);
    defer testing.allocator.free(applied);
    cache.rescan_votes = true;
    cache.dirty = true;
    _ = try store.getHead();
    try testing.expectEqualSlices(u64, cache.vote_weight.items, weights);
    // A vote on a pruned block may keep its vote id where a recount records none. Neither
    // counts anywhere, so compare the node each applied vote supports.
    const nodes = store.distinct_votes.nodes.items;
    for (cache.applied_votes.items, applied) |recounted, incremental| {
        try testing.expectEqual(nodes[recounted], nodes[incremental]);
    }
    @memcpy(cache.vote_weight.items, weights);
    @memcpy(cache.applied_votes.items, applied);
}

test "getHead keeps incremental vote weights equal to a full recount" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const zero: [32]u8 = @splat(0);
    var anchor_root: [32]u8 = zero;
    anchor_root[31] = 1;
    const genesis: Checkpoint = .{ .epoch = 0, .root = anchor_root };
    var store = try Store.initFromSummary(allocator, config, 0, .{
        .root = anchor_root,
        .parent_root = zero,
        .slot = 0,
        .proposer_index = 0,
        .state_root = zero,
        .fork = .electra,
        .justified_checkpoint = genesis,
        .finalized_checkpoint = genesis,
        .unrealized_justified_checkpoint = genesis,
        .unrealized_finalized_checkpoint = genesis,
        .execution_status = .pre_merge,
    }, 0, .{ .ctx = &Provider.instance, .vtable = &VaryingProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(7 * preset.SLOTS_PER_EPOCH));

    var prng = std.Random.DefaultPrng.init(0x5eed);
    const random = prng.random();
    var tips = [2][32]u8{ anchor_root, anchor_root };
    var branches: usize = 2;
    for (0..6) |epoch| {
        // Each round grows the branches by an epoch, so new nodes appear between runs.
        for (0..preset.SLOTS_PER_EPOCH) |offset| {
            const slot = epoch * preset.SLOTS_PER_EPOCH + offset + 1;
            for (tips[0..branches], 0..) |*tip, branch| {
                var root: [32]u8 = anchor_root;
                std.mem.writeInt(u64, root[0..8], slot, .little);
                root[8] = @intCast(branch + 1);
                try store.onBlockSummary(.{
                    .root = root,
                    .parent_root = tip.*,
                    .slot = slot,
                    .proposer_index = 0,
                    .state_root = root,
                    .fork = .electra,
                    .justified_checkpoint = genesis,
                    .finalized_checkpoint = genesis,
                    .unrealized_justified_checkpoint = genesis,
                    .unrealized_finalized_checkpoint = genesis,
                    .execution_status = .pre_merge,
                });
                tip.* = root;
            }
        }
        const vote_slot = (epoch + 1) * preset.SLOTS_PER_EPOCH - 1;
        for (0..validator_count) |validator| {
            // A quarter of the validators vote per round, below the full recount threshold.
            if (random.uintLessThan(u8, 4) != 0) continue;
            var block = store.blockIndex(tips[random.uintLessThan(usize, branches)]).?;
            for (0..1 + random.uintLessThan(usize, preset.SLOTS_PER_EPOCH)) |_| block = store.blocks.items(.parent)[block];
            const target_block = store.getCheckpointBlock(block, epoch).?;
            const target: Checkpoint = .{ .epoch = epoch, .root = store.blockRoot(target_block) };
            var indices = [_]u64{validator};
            var vote = indexedAttestation(&indices, vote_slot, store.blockRoot(block), target);
            try store.onAttestation(.{ .electra = &vote }, true);
            if (random.uintLessThan(u8, 16) == 0) {
                var slashing = ct.electra.AttesterSlashing.default_value;
                slashing.attestation_1 = vote;
                slashing.attestation_2 = vote;
                slashing.attestation_2.data.slot -= 1;
                try store.onAttesterSlashing(.{ .electra = &slashing });
            }
        }
        try expectVoteWeightsMatchRecount(&store);

        // A new justified checkpoint installs different balances.
        const justified_root = if (branches == 2) anchor_root else store.blockRoot(0);
        try store.updateCheckpoints(.{ .epoch = epoch + 1, .root = justified_root }, store.finalized_checkpoint);
        // Below the full recount threshold, so the balance diff itself is checked.
        try testing.expect(store.head_cache.changed_count * 2 <= store.head_cache.applied_votes.items.len);
        try testing.expectEqual(store.head_cache.changed_votes.count(), store.head_cache.changed_count);
        try expectVoteWeightsMatchRecount(&store);

        // Finalizing the first branch at epoch 1 drops the second branch and its votes.
        if (epoch == 2) {
            var finalized_root: [32]u8 = anchor_root;
            std.mem.writeInt(u64, finalized_root[0..8], preset.SLOTS_PER_EPOCH, .little);
            finalized_root[8] = 1;
            const finalized: Checkpoint = .{ .epoch = 1, .root = finalized_root };
            try store.updateCheckpoints(.{ .epoch = epoch + 2, .root = finalized_root }, finalized);
            try testing.expect(try store.prune(store.finalized_checkpoint.root) > 0);
            branches = 1;
            try expectVoteWeightsMatchRecount(&store);

            // A vote identical to one on a kept block reuses that entry's renumbered id.
            const kept_vote = for (0..validator_count) |validator| {
                const message = store.latestMessage(validator) orelse continue;
                if (message.block != NO_BLOCK) break message;
            } else unreachable;
            const target_epoch = state_transition.computeEpochAtSlot(kept_vote.slot);
            const target_root = store.blockRoot(store.getCheckpointBlock(kept_vote.block, target_epoch).?);
            var repeat_indices = [_]u64{0};
            var repeat = indexedAttestation(&repeat_indices, kept_vote.slot, store.blockRoot(kept_vote.block), .{ .epoch = target_epoch, .root = target_root });
            const targets_before = store.distinct_votes.len();
            try store.onAttestation(.{ .electra = &repeat }, true);
            try testing.expectEqual(targets_before, store.distinct_votes.len());
        }
    }
}

test "onAttestation shares an entry between identical votes and keeps the vote table bounded" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const zero: [32]u8 = @splat(0);
    var anchor_root: [32]u8 = zero;
    anchor_root[31] = 1;
    const genesis: Checkpoint = .{ .epoch = 0, .root = anchor_root };
    var store = try Store.initFromSummary(allocator, config, 0, .{
        .root = anchor_root,
        .parent_root = zero,
        .slot = 0,
        .proposer_index = 0,
        .state_root = zero,
        .fork = .electra,
        .justified_checkpoint = genesis,
        .finalized_checkpoint = genesis,
        .unrealized_justified_checkpoint = genesis,
        .unrealized_finalized_checkpoint = genesis,
        .execution_status = .pre_merge,
    }, 0, Provider.stateProvider());
    defer store.deinit();
    const last_slot = 5000;
    try store.onTick(store.slotStartMs(last_slot + 1));
    // Two sibling blocks, so a vote mapped to the wrong entry supports the wrong node.
    var roots: [2][32]u8 = undefined;
    for (&roots, 1..) |*root, slot| {
        root.* = anchor_root;
        root[0] = @intCast(slot);
        try store.onBlockSummary(.{
            .root = root.*,
            .parent_root = anchor_root,
            .slot = slot,
            .proposer_index = 0,
            .state_root = root.*,
            .fork = .electra,
            .justified_checkpoint = genesis,
            .finalized_checkpoint = genesis,
            .unrealized_justified_checkpoint = genesis,
            .unrealized_finalized_checkpoint = genesis,
            .execution_status = .pre_merge,
        });
    }

    const before = store.distinct_votes.len();
    for (0..2) |validator| {
        var indices = [_]u64{validator};
        var vote = indexedAttestation(&indices, 3, roots[0], .{ .epoch = 0, .root = anchor_root });
        try store.onAttestation(.{ .electra = &vote }, true);
    }
    try testing.expectEqual(before + 1, store.distinct_votes.len());

    // Without finality `prune` never runs, yet every slot adds a distinct vote.
    for (3..last_slot + 1) |slot| {
        const epoch = slot / preset.SLOTS_PER_EPOCH;
        const block = (slot / validator_count) % 2;
        const target_root = if (epoch == 0) anchor_root else roots[block];
        var indices = [_]u64{slot % validator_count};
        var vote = indexedAttestation(&indices, slot, roots[block], .{ .epoch = epoch, .root = target_root });
        try store.onAttestation(.{ .electra = &vote }, true);
        // Few enough validators change between checks to stay on the incremental path.
        if (slot % 16 == 0) try expectVoteWeightsMatchRecount(&store);
    }
    // About 5000 distinct votes were added, so the table only stays this small by compacting.
    try testing.expect(store.distinct_votes.len() < distinct_votes_mod.MIN_COMPACT_AT);
    for (0..validator_count) |validator| {
        const newest = last_slot - (last_slot + validator_count - validator) % validator_count;
        const message = store.latestMessage(validator).?;
        try testing.expectEqual(@as(u64, newest), message.slot);
        try testing.expectEqual(store.blockIndex(roots[(newest / validator_count) % 2]).?, message.block);
    }
    try expectVoteWeightsMatchRecount(&store);
}

const ExecutionStatus = store_mod.ExecutionStatus;
const ZERO: [32]u8 = @splat(0);

fn tagRoot(tag: u8) [32]u8 {
    var root = ZERO;
    root[0] = tag;
    root[31] = 1;
    return root;
}

/// Zero for `tag == 0`, the pre-merge "no payload" hash.
fn tagHash(tag: u8) [32]u8 {
    if (tag == 0) return ZERO;
    var hash = ZERO;
    hash[0] = tag;
    hash[30] = 1;
    return hash;
}

const OptimisticBlock = struct {
    tag: u8,
    parent: u8,
    slot: u64,
    fork: @import("config").ForkSeq = .electra,
    bid_parent: u8 = 0,
    status: ExecutionStatus = .syncing,
    payload: ?u8 = null,
};

fn optimisticSummary(block: OptimisticBlock) store_mod.BlockSummary {
    const genesis: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) };
    return .{
        .root = tagRoot(block.tag),
        .parent_root = if (block.parent == 0) ZERO else tagRoot(block.parent),
        .slot = block.slot,
        .proposer_index = 0,
        .state_root = ZERO,
        .fork = block.fork,
        .justified_checkpoint = genesis,
        .finalized_checkpoint = genesis,
        .unrealized_justified_checkpoint = genesis,
        .unrealized_finalized_checkpoint = genesis,
        .payload_block_hash = if (block.status == .pre_merge) ZERO else tagHash(block.payload orelse block.tag),
        .bid_parent_block_hash = tagHash(block.bid_parent),
        .execution_status = block.status,
    };
}

fn pendingOf(store: *Store, tag: u8) store_mod.ForkChoiceNode {
    return Store.pendingNode(store.blockIndex(tagRoot(tag)).?);
}

fn fullOf(store: *Store, tag: u8) store_mod.ForkChoiceNode {
    return .{ .block = store.blockIndex(tagRoot(tag)).?, .payload_status = .full };
}

const FailingProvider = struct {
    fn justifiedBalances(_: *anyopaque, _: std.mem.Allocator, _: Checkpoint) anyerror!store_mod.JustifiedBalances {
        return error.StateUnavailable;
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = Provider.vtable.slotCommitteeMembers,
    };
};

test "initFromSummary releases everything once when the balance provider fails" {
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    try testing.expectError(error.StateUnavailable, Store.initFromSummary(
        testing.allocator,
        &@import("config").minimal.config,
        0,
        anchor,
        anchor.slot,
        .{ .ctx = &Provider.instance, .vtable = &FailingProvider.vtable },
    ));
}

test "initFromSummary takes the time from the state's slot and rounds the checkpoint up to an epoch start" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge });

    // The block's own post-state, between epoch starts.
    var post_state = try Store.initFromSummary(allocator, config, 0, anchor, block_slot, Provider.stateProvider());
    defer post_state.deinit();
    try testing.expectEqual(block_slot, post_state.currentSlot());
    try testing.expectEqual(@as(u64, 2), post_state.finalized_checkpoint.epoch);

    // A state advanced past its block.
    var advanced = try Store.initFromSummary(allocator, config, 0, anchor, 2 * preset.SLOTS_PER_EPOCH + 1, Provider.stateProvider());
    defer advanced.deinit();
    try testing.expectEqual(2 * preset.SLOTS_PER_EPOCH + 1, advanced.currentSlot());
    try testing.expectEqual(@as(u64, 3), advanced.finalized_checkpoint.epoch);
    try testing.expectEqual(block_slot, advanced.blockSlot(0));

    try testing.expectError(error.AnchorStateBeforeBlock, Store.initFromSummary(allocator, config, 0, anchor, block_slot - 1, Provider.stateProvider()));
}

test "onAttestation counts a vote for the anchor from a slot its state skipped" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const block_slot = 2 * preset.SLOTS_PER_EPOCH;
    // The epoch 3 checkpoint state, after an epoch with no block past the anchor.
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge }), 3 * preset.SLOTS_PER_EPOCH, Provider.stateProvider());
    defer store.deinit();

    var indices = [_]u64{0};
    var vote = indexedAttestation(&indices, block_slot + 1, tagRoot(1), .{ .epoch = 2, .root = tagRoot(1) });
    try store.onAttestation(.{ .electra = &vote }, false);
    try testing.expectEqual(@as(u32, 0), store.latestMessage(0).?.block);
}

const FlakyProvider = struct {
    fail: bool = false,
    count: usize = validator_count,
    loads: usize = 0,

    fn justifiedBalances(ctx: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!JustifiedBalances {
        const self: *FlakyProvider = @ptrCast(@alignCast(ctx));
        if (self.fail) return error.StateUnavailable;
        self.loads += 1;
        const increments = try allocator.alloc(u16, self.count);
        errdefer allocator.free(increments);
        @memset(increments, 32);
        var active = try std.bit_set.Dynamic.initFull(allocator, self.count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = Provider.vtable.slotCommitteeMembers,
    };
};

test "updateCheckpoints keeps the old justified checkpoint when the new one's balances fail to load, so a retry reloads them" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    const previous = store.justified_checkpoint;
    const justified: Checkpoint = .{ .epoch = previous.epoch + 1, .root = tagRoot(1) };

    provider.fail = true;
    try testing.expectError(error.StateUnavailable, store.updateCheckpoints(justified, store.finalized_checkpoint));
    try testing.expectEqual(previous, store.justified_checkpoint);

    provider.fail = false;
    provider.count = validator_count + 4;
    try store.updateCheckpoints(justified, store.finalized_checkpoint);
    try testing.expectEqual(justified, store.justified_checkpoint);
    try testing.expectEqual(validator_count + 4, store.justified_vote_increments.len);
}

test "reloadJustifiedBalances replaces the balances of the same justified checkpoint" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(2));
    const justified = store.justified_checkpoint;
    var indices = [_]u64{ 0, validator_count - 1 };
    var vote = indexedAttestation(&indices, 1, anchor.root, justified);
    try store.onAttestation(.{ .electra = &vote }, true);
    const balance = 32 * preset.EFFECTIVE_BALANCE_INCREMENT;
    try expectVoteWeightsMatchRecount(&store);
    try testing.expectEqual(2 * balance, try store.getWeight(Store.pendingNode(0)));

    provider.fail = true;
    try testing.expectError(error.StateUnavailable, store.reloadJustifiedBalances());
    try testing.expectEqual(validator_count * balance, store.justified_total_balance);

    provider.fail = false;
    provider.count = 1;
    try store.reloadJustifiedBalances();
    try testing.expectEqual(justified, store.justified_checkpoint);
    try testing.expectEqual(balance, store.justified_total_balance);
    try expectVoteWeightsMatchRecount(&store);
    try testing.expectEqual(balance, try store.getWeight(Store.pendingNode(0)));
}

test "onBlockSummary leaves the block out when its balances fail to load, so a retry imports it" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 1));
    const previous = store.justified_checkpoint;
    var block = optimisticSummary(.{ .tag = 2, .parent = 1, .slot = preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge });
    block.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };

    provider.fail = true;
    try testing.expectError(error.StateUnavailable, store.onBlockSummary(block));
    try testing.expect(!store.hasBlock(block.root));
    try testing.expectEqual(previous, store.justified_checkpoint);

    provider.fail = false;
    provider.count = validator_count + 4;
    try store.onBlockSummary(block);
    try testing.expect(store.hasBlock(block.root));
    try testing.expectEqual(block.justified_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(validator_count + 4, store.justified_vote_increments.len);
}

test "onBlockSummary installs the newer of a past-epoch block's two checkpoints with one balance load" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(2 * preset.SLOTS_PER_EPOCH + 1));
    var block = optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 1, .status = .pre_merge });
    block.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    block.unrealized_justified_checkpoint = .{ .epoch = 2, .root = tagRoot(1) };

    provider.fail = true;
    try testing.expectError(error.StateUnavailable, store.onBlockSummary(block));
    try testing.expect(!store.hasBlock(block.root));

    provider.fail = false;
    const loads = provider.loads;
    try store.onBlockSummary(block);
    try testing.expectEqual(block.unrealized_justified_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(block.unrealized_justified_checkpoint, store.unrealized_justified_checkpoint);
    try testing.expectEqual(loads + 1, provider.loads);
}

test "onBlockSummary loads the unrealized justified balances, so the epoch start cannot fail" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(1));
    var block = optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 1, .status = .pre_merge });
    block.unrealized_justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    const previous = store.unrealized_justified_checkpoint;

    provider.fail = true;
    try testing.expectError(error.StateUnavailable, store.onBlockSummary(block));
    try testing.expect(!store.hasBlock(block.root));
    try testing.expectEqual(previous, store.unrealized_justified_checkpoint);

    provider.fail = false;
    try store.onBlockSummary(block);
    try testing.expectEqual(block.unrealized_justified_checkpoint, store.unrealized_justified_checkpoint);
    const loads = provider.loads;

    provider.fail = true;
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH));
    try testing.expectEqual(block.unrealized_justified_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(loads, provider.loads);
    try testing.expect(store.unrealized_justified_balances == null);
}

test "onBlockSummary replaces held unrealized balances for a newer checkpoint and reuses them when it is realized" {
    var provider: FlakyProvider = .{};
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = &provider, .vtable = &FlakyProvider.vtable });
    defer store.deinit();
    try store.onTick(store.slotStartMs(2 * preset.SLOTS_PER_EPOCH + 2));
    const loads = provider.loads;

    var first = optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 2 * preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge });
    first.unrealized_justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    try store.onBlockSummary(first);
    var second = optimisticSummary(.{ .tag = 3, .parent = 2, .slot = 2 * preset.SLOTS_PER_EPOCH + 2, .status = .pre_merge });
    second.unrealized_justified_checkpoint = .{ .epoch = 2, .root = tagRoot(1) };
    try store.onBlockSummary(second);
    try testing.expectEqual(loads + 2, provider.loads);
    try testing.expectEqual(second.unrealized_justified_checkpoint, store.unrealized_justified_balances.?.checkpoint);

    var past = optimisticSummary(.{ .tag = 4, .parent = 1, .slot = 1, .status = .pre_merge });
    past.unrealized_justified_checkpoint = second.unrealized_justified_checkpoint;
    try store.onBlockSummary(past);
    try testing.expectEqual(second.unrealized_justified_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(loads + 2, provider.loads);
    try testing.expect(store.unrealized_justified_balances == null);
}

test "FastConfirmation.init rejects a byzantine threshold outside 1 to 100" {
    const config_mod = @import("config");
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    for ([_]u64{ 0, 1, 100, 101 }) |threshold| {
        const chain_config = config_mod.minimal.chain_config.merge(.{ .CONFIRMATION_BYZANTINE_THRESHOLD = threshold });
        const config = config_mod.BeaconConfig.init(chain_config, config_mod.minimal.genesis_validators_root);
        var store = try Store.initFromSummary(testing.allocator, &config, 0, anchor, anchor.slot, Provider.stateProvider());
        defer store.deinit();
        if (threshold >= 1 and threshold <= 100) {
            _ = try FastConfirmation.init(&store);
        } else {
            try testing.expectError(error.InvalidConfirmationByzantineThreshold, FastConfirmation.init(&store));
        }
    }
}

test "onFastConfirmation keeps the slot's variable update when it runs without balances" {
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer store.deinit();
    var fcr = try FastConfirmation.init(&store);
    try store.onTick(store.slotStartMs(1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 1, .status = .pre_merge }));
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 3, .parent = 2, .slot = 2, .status = .pre_merge }));
    try store.onTick(store.slotStartMs(3));
    fcr.current_slot_head = tagRoot(2);
    fcr.confirmed_root = tagRoot(2);

    try testing.expectError(error.FastConfirmationUnsupported, fcr.onFastConfirmation(&store));
    try testing.expectEqual(tagRoot(2), fcr.previous_slot_head);
    try testing.expectEqual(tagRoot(3), fcr.current_slot_head);
    try testing.expectEqual(store.finalized_checkpoint.root, fcr.confirmed_root);
}

const FastConfirmationProvider = struct {
    fn checkpointBalanceSource(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!store_mod.BalanceSource {
        const increments = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(increments);
        @memset(increments, 32);
        var active = try std.bit_set.Dynamic.initFull(allocator, validator_count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active = active, .slashed = try .initEmpty(allocator, validator_count) };
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = Provider.justifiedBalances,
        .slotCommitteeMembers = Provider.slotCommitteeMembers,
        .checkpointBalanceSource = checkpointBalanceSource,
    };
};

test "onFastConfirmation does not count votes for an invalidated block toward its ancestors" {
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    for ([_]bool{ false, true }) |invalidated| {
        var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, .{ .ctx = &Provider.instance, .vtable = &FastConfirmationProvider.vtable });
        defer store.deinit();
        try store.onTick(store.slotStartMs(3));
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .status = .valid }));
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
        var voters: [validator_count]u64 = std.simd.iota(u64, validator_count);
        var vote = indexedAttestation(&voters, 2, tagRoot(0x30), anchor.justified_checkpoint);
        try store.onAttestation(.{ .electra = &vote }, false);
        if (invalidated) try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .from_block));

        var fcr = try FastConfirmation.init(&store);
        try fcr.onFastConfirmation(&store);
        try testing.expectEqual(if (invalidated) tagRoot(1) else tagRoot(0x20), fcr.confirmed_root);
    }
}

test "onFastConfirmation counts a Gloas block's empty votes but not votes for its invalidated payload" {
    const config = gloasConfig();
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas });
    for ([_]u64{ 0, 1 }) |payload_index| {
        var store = try Store.initFromSummary(testing.allocator, &config, 0, anchor, anchor.slot, .{ .ctx = &Provider.instance, .vtable = &FastConfirmationProvider.vtable });
        defer store.deinit();
        try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
        try store.onTick(store.slotStartMs(3));
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
        try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
        var voters: [validator_count]u64 = std.simd.iota(u64, validator_count);
        var vote = indexedAttestation(&voters, 2, tagRoot(0x20), anchor.justified_checkpoint);
        vote.data.index = payload_index;
        try store.onAttestation(.{ .electra = &vote }, false);
        try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), tagHash(1), .from_block));

        var fcr = try FastConfirmation.init(&store);
        try fcr.onFastConfirmation(&store);
        try testing.expectEqual(if (payload_index == 0) tagRoot(0x20) else tagRoot(1), fcr.confirmed_root);
    }
}

test "onPayloadValid validates down to the merge boundary and onPayloadInvalid removes the branch" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    // Anchor 0x01 has no payload. Branch B (0x20, 0x30, 0x31) wins the root tie-break over
    // branch C (0x20, 0x21, 0x22) at the fork below 0x20.
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x22, .parent = 0x21, .slot = 3 }));

    try testing.expectEqual(pendingOf(&store, 0x31), try store.getHead());
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expect(try store.isOptimistic(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expect(!try store.isOptimistic(pendingOf(&store, 0x30)));

    // The engine rejects a child of 0x31 with latest valid hash 0x30, so only 0x31 is invalidated.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), tagHash(0x30), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(pendingOf(&store, 0x30), try store.getHead());
    const heads = try store.viableHeads(allocator);
    defer allocator.free(heads);
    try testing.expectEqual(@as(usize, 2), heads.len);
    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x32, .parent = 0x31, .slot = 4 })));

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x22)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    const only = try store.viableHeads(allocator);
    defer allocator.free(only);
    try testing.expectEqual(@as(usize, 1), only.len);
    try testing.expectEqual(tagRoot(0x30), only[0].root);

    try testing.expectEqual(VerdictResult.contradiction, store.onPayloadValid(tagHash(0x22)));
    try testing.expectEqual(VerdictResult.already_applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(0x77)));
    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), null, .from_block));
    try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(pendingOf(&store, 0x30), try store.getHead());
}

test "onPayloadValid and onPayloadInvalid apply to every block carrying the payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    // 0x30 and 0x31 equivocate at slot 2 with the same payload; 0x40 builds on 0x31.
    const blocks = [_]OptimisticBlock{
        .{ .tag = 0x20, .parent = 1, .slot = 1 },
        .{ .tag = 0x30, .parent = 0x20, .slot = 2 },
        .{ .tag = 0x31, .parent = 0x20, .slot = 2, .payload = 0x30 },
        .{ .tag = 0x40, .parent = 0x31, .slot = 3 },
    };

    var store = try Store.initFromSummary(allocator, config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    for (blocks) |block| try store.onBlockSummary(optimisticSummary(block));
    try testing.expectEqual(pendingOf(&store, 0x40), try store.getHead());

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x40)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());

    var validated = try Store.initFromSummary(allocator, config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer validated.deinit();
    try validated.onTick(validated.slotStartMs(8));
    for (blocks) |block| try validated.onBlockSummary(optimisticSummary(block));
    try testing.expectEqual(VerdictResult.applied, validated.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try validated.executionStatus(pendingOf(&validated, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try validated.executionStatus(pendingOf(&validated, 0x31)));
    try testing.expectEqual(ExecutionStatus.syncing, try validated.executionStatus(pendingOf(&validated, 0x40)));
    try testing.expectEqual(VerdictResult.contradiction, try validated.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.valid, try validated.executionStatus(pendingOf(&validated, 0x31)));
}

test "onPayloadInvalid never crosses the justified block or a resolved payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));

    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x31), tagHash(0x30), null, .from_block));

    // With a null or unknown hash, a rejected child payload leaves nothing to invalidate.
    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), null, .child_payload));
    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), tagHash(0x77), .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));

    // A justified 0x20 bounds the walk to the merge block: only 0x30 and 0x31 go.
    store.justified_checkpoint.root = tagRoot(0x20);
    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), ZERO, .from_block));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
    try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), ZERO, .child_payload));

    // 0x50 carries the justified 0x40's payload: invalidating it would invalidate 0x40.
    var carried = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer carried.deinit();
    try carried.onTick(carried.slotStartMs(8));
    try carried.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try carried.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 2 }));
    try carried.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x20, .slot = 2, .payload = 0x40 }));
    carried.justified_checkpoint.root = tagRoot(0x40);
    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try carried.onPayloadInvalid(tagRoot(0x50), tagHash(0x40), null, .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, try carried.executionStatus(pendingOf(&carried, 0x40)));
    try testing.expectEqual(ExecutionStatus.syncing, try carried.executionStatus(pendingOf(&carried, 0x50)));

    // 0x30 carries 0x50's payload below the justified index, but 0x40 does not build on it.
    var forked = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer forked.deinit();
    try forked.onTick(forked.slotStartMs(8));
    try forked.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try forked.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try forked.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 3 }));
    try forked.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x20, .slot = 2, .payload = 0x30 }));
    forked.justified_checkpoint.root = tagRoot(0x40);
    try testing.expectEqual(VerdictResult.applied, try forked.onPayloadInvalid(tagRoot(0x50), tagHash(0x30), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try forked.executionStatus(pendingOf(&forked, 0x30)));
    try testing.expectEqual(ExecutionStatus.invalid, try forked.executionStatus(pendingOf(&forked, 0x50)));
    try testing.expectEqual(ExecutionStatus.syncing, try forked.executionStatus(pendingOf(&forked, 0x40)));

    var resolved = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer resolved.deinit();
    try resolved.onTick(resolved.slotStartMs(8));
    try resolved.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try resolved.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .status = .valid }));
    try resolved.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));
    try resolved.onBlockSummary(optimisticSummary(.{ .tag = 0x32, .parent = 0x31, .slot = 4 }));

    // A rejected child payload whose hash reaches below a validated payload contradicts it.
    try testing.expectEqual(VerdictResult.contradiction, try resolved.onPayloadInvalid(tagRoot(0x32), tagHash(0x32), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try resolved.executionStatus(pendingOf(&resolved, 0x32)));
    // A forkchoiceUpdated verdict falls back to the head's own payload.
    try testing.expectEqual(VerdictResult.applied, try resolved.onPayloadInvalid(tagRoot(0x32), tagHash(0x32), ZERO, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try resolved.executionStatus(pendingOf(&resolved, 0x32)));
    try testing.expectEqual(ExecutionStatus.syncing, try resolved.executionStatus(pendingOf(&resolved, 0x31)));
    try testing.expectEqual(VerdictResult.applied, try resolved.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try resolved.executionStatus(pendingOf(&resolved, 0x31)));
    try testing.expectEqual(ExecutionStatus.valid, try resolved.executionStatus(pendingOf(&resolved, 0x30)));
}

test "shouldBuildOnFull accepts a pre-Gloas head" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 1,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .fulu }), 0, Provider.stateProvider());
    defer store.deinit();
    const slot = preset.SLOTS_PER_EPOCH;
    try testing.expect(store.shouldBuildOnFull(pendingOf(&store, 1), slot));
}

test "onAttestation accepts a payload vote for a pre-Gloas block, and for a Gloas block once its payload is delivered" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 1,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .fulu }), 0, Provider.stateProvider());
    defer store.deinit();
    const slot = preset.SLOTS_PER_EPOCH;
    try store.onTick(store.slotStartMs(slot + 2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = slot, .fork = .gloas, .bid_parent = 1 }));

    var fulu_voter = [_]u64{0};
    var fulu_vote = indexedAttestation(&fulu_voter, slot, tagRoot(1), .{ .epoch = 1, .root = tagRoot(1) });
    fulu_vote.data.index = 1;
    try store.onAttestation(.{ .electra = &fulu_vote }, false);
    try testing.expectEqual(pendingOf(&store, 1), head_mod.supportedNode(&store, store.latestMessage(0).?));

    var gloas_voter = [_]u64{1};
    var gloas_vote = indexedAttestation(&gloas_voter, slot + 1, tagRoot(0x20), .{ .epoch = 1, .root = tagRoot(0x20) });
    gloas_vote.data.index = 1;
    try testing.expectError(error.AttestationPayloadNotVerified, store.onAttestation(.{ .electra = &gloas_vote }, false));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onAttestation(.{ .electra = &gloas_vote }, false);
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, store.latestMessage(1).?.block);
}

test "votes from before Izar do not count once Izar has started" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
        .HEZE_FORK_EPOCH = 0,
        .IZAR_FORK_EPOCH = 1,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .heze }), 0, Provider.stateProvider());
    defer store.deinit();
    const izar_slot = preset.SLOTS_PER_EPOCH;
    var voter = [_]u64{0};
    const heze_target: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) };
    var counted_vote = indexedAttestation(&voter, izar_slot - 2, tagRoot(1), heze_target);
    var last_slot_vote = indexedAttestation(&voter, izar_slot - 1, tagRoot(1), heze_target);
    var izar_vote = indexedAttestation(&voter, izar_slot, tagRoot(1), .{ .epoch = 1, .root = tagRoot(1) });

    try store.onTick(store.slotStartMs(izar_slot - 1));
    try store.onAttestation(.{ .electra = &counted_vote }, false);
    try store.onAttestation(.{ .electra = &last_slot_vote }, false);
    try testing.expectEqual(1, store.queuedVoteCount());

    try store.onTick(store.slotStartMs(izar_slot + 1));
    try testing.expectEqual(0, store.queuedVoteCount());
    try testing.expectEqual(izar_slot - 2, store.latestMessage(0).?.slot);
    for ([_]bool{ false, true }) |is_from_block| {
        try testing.expectError(error.AttestationTargetBeforeIzar, store.onAttestation(.{ .electra = &counted_vote }, is_from_block));
        try testing.expectError(error.AttestationTargetBeforeIzar, store.onAttestation(.{ .electra = &last_slot_vote }, is_from_block));
    }
    try store.onAttestation(.{ .electra = &izar_vote }, false);
    try testing.expectEqual(izar_slot, store.latestMessage(0).?.slot);
}

/// Justified balances with validator 0 zeroed, as a slashed validator's would be, and
/// validator 0 as the head's only committee member.
const SlashedEquivocatorProvider = struct {
    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!JustifiedBalances {
        const increments = try allocator.dupe(u16, &.{ 0, 32 });
        errdefer allocator.free(increments);
        var active = try std.bit_set.Dynamic.initEmpty(allocator, increments.len);
        active.set(1);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    fn slotCommitteeMembers(_: *anyopaque, allocator: std.mem.Allocator, _: store_mod.Root, _: store_mod.Slot, out: *std.ArrayList(store_mod.ValidatorIndex)) anyerror!void {
        try out.append(allocator, 0);
    }

    fn stateBalanceIncrements(_: *anyopaque, _: std.mem.Allocator, _: store_mod.Root, _: Checkpoint, _: []const store_mod.ValidatorIndex, out: []u16) anyerror!void {
        @memset(out, 32);
    }

    const without_state_balances: StateProvider.VTable = .{ .justifiedBalances = justifiedBalances, .slotCommitteeMembers = slotCommitteeMembers };
    const with_state_balances: StateProvider.VTable = .{ .justifiedBalances = justifiedBalances, .slotCommitteeMembers = slotCommitteeMembers, .stateBalanceIncrements = stateBalanceIncrements };
};

test "isHeadWeak counts a slashed equivocator at its head state balance" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    for ([_]struct { vtable: *const StateProvider.VTable, weak: bool }{
        .{ .vtable = &SlashedEquivocatorProvider.without_state_balances, .weak = true },
        .{ .vtable = &SlashedEquivocatorProvider.with_state_balances, .weak = false },
    }) |case| {
        var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0 }), 0, .{ .ctx = &Provider.instance, .vtable = case.vtable });
        defer store.deinit();
        try store.onTick(store.slotStartMs(1));
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
        try store.equivocating_indices.resize(allocator, 1, false);
        store.equivocating_indices.set(0);
        try head_mod.ensureComputed(&store);
        try testing.expectEqual(case.weak, try head_mod.isHeadWeak(&store, store.blockIndex(tagRoot(0x20)).?));
    }
}

test "onPayloadInvalid invalidates through the merge block when the latest valid hash is zero" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try testing.expectEqual(pendingOf(&store, 0x30), try store.getHead());

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
    const heads = try store.viableHeads(allocator);
    defer allocator.free(heads);
    try testing.expectEqual(@as(usize, 1), heads.len);
    try testing.expectEqual(tagRoot(1), heads[0].root);

    // A justified checkpoint that builds on an invalidated payload has no head.
    store.justified_checkpoint.root = tagRoot(0x20);
    store.head_cache.dirty = true;
    try testing.expectError(error.InvalidJustifiedPayload, store.getHead());
    // A block on an invalidated payload is rejected because of its parent before the head computation fails.
    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = 3 })));
}

test "executionStatus skips the parent's own payload across a Gloas empty link" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    // 0x20 extends the anchor's payload (full link). 0x21 also extends the anchor's payload,
    // through 0x20's empty node, so 0x20's own payload is not below it.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x21), .syncing);

    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x21)));
    try testing.expect(!try store.isOptimistic(pendingOf(&store, 0x21)));

    // Invalidating 0x21's payload down to the anchor's leaves 0x20's payload alone.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), tagHash(1), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x22, .parent = 0x21, .slot = 3, .fork = .gloas, .bid_parent = 0x21 })));

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x21)));
}

test "onExecutionPayloadEnvelope rejects a valid payload that stands on an invalidated one" {
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    // 0x21 has no full node before its envelope arrives.
    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), null, .from_block));
    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x21), tagHash(0x77), null, .from_block));
    // The envelope of 0x21 is rejected with a latest valid hash below its parent's payload.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), tagHash(1), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));

    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x21), .valid));
    const block = store.blockIndex(tagRoot(0x21)).?;
    try testing.expectEqual(.syncing, store.ownPayloadStatus(block));
    try testing.expect(!store.isPayloadVerified(block));
}

test "onPayloadInvalid starts a Gloas from_block verdict at the node its hash names" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas });

    // The bid's parent hash selects 0x21's empty node, which builds on 0x20's payload.
    var store = try Store.initFromSummary(allocator, &config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(.syncing, store.ownPayloadStatus(store.blockIndex(tagRoot(0x21)).?));

    // A Gloas justified block's own payload is not part of the checkpoint, so its pending node stays the head.
    var justified = try Store.initFromSummary(allocator, &config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer justified.deinit();
    try justified.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try justified.onTick(justified.slotStartMs(8));
    try justified.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try justified.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    justified.justified_checkpoint.root = tagRoot(0x20);
    try testing.expectEqual(VerdictResult.applied, try justified.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try justified.executionStatus(fullOf(&justified, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try justified.executionStatus(pendingOf(&justified, 0x20)));
    const head = try justified.getHead();
    try testing.expectEqual(justified.blockIndex(tagRoot(0x20)).?, head.block);
    try testing.expect(head.payload_status != .full);
}

test "getAncestor takes each Gloas link's payload status from the child" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    // 0x20 builds on the anchor's payload, 0x21 on 0x20 without 0x20's payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 1 }));

    try testing.expectEqual(store_mod.ForkChoiceNode{ .block = store.blockIndex(tagRoot(0x20)).?, .payload_status = .empty }, store.getAncestor(pendingOf(&store, 0x21), 1));
    try testing.expectEqual(fullOf(&store, 1), store.getAncestor(pendingOf(&store, 0x21), 0));
}

test "getAncestor returns the anchor from its block's slot on and null before it" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;
    // The epoch 2 checkpoint state, whose latest block is from the slot before.
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge }), 2 * preset.SLOTS_PER_EPOCH, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(2 * preset.SLOTS_PER_EPOCH + 1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 2 * preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge }));
    const child = pendingOf(&store, 2);

    try testing.expectEqual(pendingOf(&store, 1), store.getAncestor(child, block_slot));
    try testing.expectEqual(@as(?store_mod.ForkChoiceNode, null), store.getAncestor(child, block_slot - 1));
    try testing.expectEqual(@as(?u32, 0), store.getCheckpointBlock(child.block, 2));
    try testing.expectEqual(@as(?u32, null), store.getCheckpointBlock(child.block, 1));
    // Both dependent roots are older than the store, so the timely first block gets no boost.
    try testing.expectEqualSlices(u8, &@as([32]u8, @splat(0)), &store.proposer_boost_root);

    // An epoch on, the dependent slot is the anchor block's, which both chains resolve.
    const boosted_slot = 3 * preset.SLOTS_PER_EPOCH + 1;
    try store.onTick(store.slotStartMs(boosted_slot));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 3, .parent = 2, .slot = boosted_slot, .status = .pre_merge }));
    try testing.expectEqualSlices(u8, &tagRoot(3), &store.proposer_boost_root);
    try testing.expectEqual(store.proposerScore(), try store.getWeight(pendingOf(&store, 3)));
}

test "onBlockSummary and onExecutionPayloadEnvelope validate the payloads below a valid one" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3, .status = .valid }));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));

    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const gloas_config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var gloas = try Store.initFromSummary(allocator, &gloas_config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer gloas.deinit();
    try gloas.onExecutionPayloadEnvelope(tagRoot(1), .syncing);
    try gloas.onTick(gloas.slotStartMs(8));
    try gloas.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try gloas.onExecutionPayloadEnvelope(tagRoot(0x20), .valid);
    try testing.expectEqual(ExecutionStatus.valid, try gloas.executionStatus(fullOf(&gloas, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try gloas.executionStatus(fullOf(&gloas, 0x20)));
    // A later syncing verdict never downgrades a validated payload.
    try gloas.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try testing.expectEqual(ExecutionStatus.valid, try gloas.executionStatus(fullOf(&gloas, 0x20)));
}

fn gloasConfig() @import("config").BeaconConfig {
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    return config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
}

/// Anchor 1 with a valid payload. 0x20 and 0x30 extend it with syncing payloads, 0x40 is a
/// sibling of 0x20 with a syncing payload, and 0x41 on 0x40 only bids for 0x30's payload.
fn bidOnlyStore(allocator: std.mem.Allocator, config: *const @import("config").BeaconConfig) !Store {
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x41, .parent = 0x40, .slot = 3, .fork = .gloas, .bid_parent = 0x40, .payload = 0x30 }));
    return store;
}

/// One payload row per delivered payload: every row is delivered by some block, every
/// non-zero hash has exactly one row, and a row's parent comes before it.
fn expectPayloadsConsistent(store: *const Store) !void {
    const payload_count = store.payloads.len;
    const delivered = try testing.allocator.alloc(bool, payload_count);
    defer testing.allocator.free(delivered);
    @memset(delivered, false);
    for (store.blocks.items(.own_payload), store.blocks.items(.fork)) |payload, fork| {
        if (payload == store_mod.PRE_MERGE_PAYLOAD) try testing.expect(fork.lt(.gloas));
        if (payload >= store_mod.PRE_MERGE_PAYLOAD) continue;
        try testing.expect(payload < payload_count);
        delivered[payload] = true;
    }
    var hashed: usize = 0;
    for (store.payloads.items(.hash), store.payloads.items(.parent), 0..) |*hash, parent, i| {
        try testing.expect(delivered[i]);
        try testing.expect(parent >= store_mod.PRE_MERGE_PAYLOAD or parent < i);
        if (std.mem.eql(u8, hash, &ZERO)) continue;
        hashed += 1;
        try testing.expectEqual(@as(?store_mod.PayloadIndex, @intCast(i)), store.payload_by_hash.get(hash.*));
    }
    try testing.expectEqual(hashed, store.payload_by_hash.count());
}

fn ownStatus(store: *const Store, tag: u8) ExecutionStatus {
    return store.ownPayloadStatus(store.blockIndex(tagRoot(tag)).?);
}

test "onPayloadValid skips a block that only bids for the payload" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x40)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x41)));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x41)).?));

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x40), tagHash(0x40), tagHash(1), .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x40)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x41)));
    try expectPayloadsConsistent(&store);
}

test "onPayloadValid validates a bid's payload when a payload below the bid is invalid" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x40), tagHash(0x40), tagHash(1), .from_block));
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try expectPayloadsConsistent(&store);
}

test "onPayloadValid returns unknown_lvh for a hash only in a bid" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x42, .parent = 0x40, .slot = 3, .fork = .gloas, .bid_parent = 0x40 }));

    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(0x42)));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x42));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x40)));
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope rejects an envelope delivering an invalidated payload" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    // 0x31 bids for 0x30's payload on the same parent payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20, .payload = 0x30 }));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x31));

    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x31), .syncing));
    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x31));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x31)).?));
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope rejects a syncing payload that stands on an invalidated one" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    // 0x50 builds on 0x30's full node, 0x51 on its empty node.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x30 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x51, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x20 }));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), null, .from_block));

    try testing.expectError(error.ParentPayloadInvalid, store.onExecutionPayloadEnvelope(tagRoot(0x50), .syncing));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x50)).?));
    try store.onExecutionPayloadEnvelope(tagRoot(0x51), .syncing);
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x51)));
    try expectPayloadsConsistent(&store);
}

test "onBlockSummary applies a valid verdict to every block delivering the payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .payload = 0x30, .status = .valid }));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));

    // A valid child of 0x40 validates 0x41, which delivers the same payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x41, .parent = 0x20, .slot = 3, .payload = 0x40 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x40, .slot = 4, .status = .valid }));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x41));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x41)));
    try expectPayloadsConsistent(&store);

    // An INVALID verdict whose walk reaches the shared valid payload. A forkchoiceUpdated
    // verdict falls back to the head's own payload; a newPayload verdict contradicts it.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x60, .parent = 0x30, .slot = 5 }));
    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x60), tagHash(0x60), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x60));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x60), tagHash(0x60), tagHash(0x20), .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x60));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x31));
    try expectPayloadsConsistent(&store);
}

test "onPayloadInvalid extends an earlier verdict to an older latest valid hash" {
    const config = gloasConfig();
    // The earlier verdict names 0x50 itself, or only its parent 0x30.
    for ([_]u8{ 0x50, 0x30 }) |first| {
        for ([_]store_mod.InvalidJudged{ .from_block, .child_payload }) |judged| {
            var store = try bidOnlyStore(testing.allocator, &config);
            defer store.deinit();
            try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x30 }));
            try store.onExecutionPayloadEnvelope(tagRoot(0x50), .syncing);
            try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(first), tagHash(first), null, .from_block));
            try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x50)));
            try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));

            const repeated: VerdictResult = if (first == 0x30) .contradiction else .already_applied;
            try testing.expectEqual(repeated, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(0x30), .from_block));
            try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), null, judged));
            try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));

            try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
            for ([_]u8{ 0x20, 0x30, 0x50 }) |tag| try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, tag));
            try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 1));
            try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));
            try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
            try expectPayloadsConsistent(&store);
        }
    }
}

test "onExecutionPayloadEnvelope applies a valid verdict to every block delivering the payload" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20, .payload = 0x30 }));

    try store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    // 0x41 only bids for the payload.
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x41));
    try expectPayloadsConsistent(&store);
}

test "onPayloadInvalid invalidates down to the justified checkpoint when the latest valid hash lies below it" {
    const config = gloasConfig();
    for ([_]store_mod.InvalidJudged{ .from_block, .child_payload }) |judged| {
        var store = try bidOnlyStore(testing.allocator, &config);
        defer store.deinit();
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x30 }));
        try store.onExecutionPayloadEnvelope(tagRoot(0x50), .syncing);
        // The checkpoint builds on 0x20's payload, not on 0x30's own.
        store.justified_checkpoint.root = tagRoot(0x30);

        try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
        try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x50));
        try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x30));
        try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x20));
        const head = try store.getHead();
        try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, head.block);
        try testing.expectEqual(.empty, head.payload_status);
    }
}

test "onPayloadInvalid extends an earlier verdict down to the justified checkpoint" {
    const config = gloasConfig();
    for ([_]store_mod.InvalidJudged{ .from_block, .child_payload }) |judged| {
        var store = try bidOnlyStore(testing.allocator, &config);
        defer store.deinit();
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x30 }));
        try store.onExecutionPayloadEnvelope(tagRoot(0x50), .syncing);
        store.justified_checkpoint.root = tagRoot(0x30);

        try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), null, .from_block));
        try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x30));
        try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
        try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x30));
        try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x20));
        try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
        try expectPayloadsConsistent(&store);
    }
}

test "onPayloadInvalid keeps a block built on the justified checkpoint's empty node when its own payload is invalid" {
    const config = gloasConfig();
    for ([_]store_mod.InvalidJudged{ .from_block, .child_payload }) |judged| {
        var store = try bidOnlyStore(testing.allocator, &config);
        defer store.deinit();
        // 0x50 skips 0x30's own payload and builds on 0x20's, like the checkpoint.
        try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x20 }));
        try store.onExecutionPayloadEnvelope(tagRoot(0x50), .syncing);
        store.justified_checkpoint.root = tagRoot(0x30);

        try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x50), tagHash(1), judged));
        try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x50));
        try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x20));
        try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x50)));
    }
}

test "onBlockSummary rejects a block delivering an invalidated payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .from_block));

    const count = store.blockCount();
    try testing.expectError(error.PayloadInvalidToValid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .payload = 0x30 })));
    try testing.expectEqual(count, store.blockCount());
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope rejects a payload delivered on another parent payload" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();

    try testing.expectError(error.PayloadParentMismatch, store.onExecutionPayloadEnvelope(tagRoot(0x41), .syncing));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x41)).?));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x41));
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope rejects an envelope for a pre-Gloas block" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));

    try testing.expectError(error.PreGloasBlock, store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x20));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x20)).?));
}

test "onPayloadValid stops at a pre-merge block and leaves the root's base" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0 }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    store.finalized_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 1), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(ExecutionStatus.syncing, store.root_base_status);

    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = preset.SLOTS_PER_EPOCH + 2 }));
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x40)));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x40));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, store.root_base_status);
}

test "executionStatus reports a Gloas anchor as syncing until the engine judges the payload it stands on" {
    const config = gloasConfig();
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas, .bid_parent = 5 }), 0, Provider.stateProvider());
    defer store.deinit();
    const empty: store_mod.ForkChoiceNode = .{ .block = 0, .payload_status = .empty };
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(empty));

    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(6)));
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(5)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(empty));
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(5)));

    var enveloped = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas, .bid_parent = 5 }), 0, Provider.stateProvider());
    defer enveloped.deinit();
    try enveloped.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try testing.expectEqual(ExecutionStatus.valid, try enveloped.executionStatus(empty));
}

test "onPayloadInvalid finds a latest valid hash at the payload the root builds on" {
    const config = gloasConfig();
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas, .bid_parent = 5 });
    for ([_]bool{ false, true }) |base_valid| {
        for ([_]store_mod.InvalidJudged{ .from_block, .child_payload }) |judged| {
            // 0x20 builds on the root's base through the anchor's empty node, 0x30 on 0x20's payload.
            var store = try Store.initFromSummary(testing.allocator, &config, 0, anchor, 0, Provider.stateProvider());
            defer store.deinit();
            if (base_valid) try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(5)));
            try store.onTick(store.slotStartMs(8));
            try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 5 }));
            try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
            try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
            try store.onExecutionPayloadEnvelope(tagRoot(0x30), .syncing);

            try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(5), judged));
            try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x30));
            try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x20));
            const base_status: ExecutionStatus = if (base_valid) .valid else .syncing;
            try testing.expectEqual(base_status, try store.executionStatus(pendingOf(&store, 0x20)));
            try testing.expectEqual(base_status, store.root_base_status);
        }
    }

    // Through the root's full node, the root's own payload is above its base too.
    var full = try Store.initFromSummary(testing.allocator, &config, 0, anchor, 0, Provider.stateProvider());
    defer full.deinit();
    try full.onExecutionPayloadEnvelope(tagRoot(1), .syncing);
    try full.onTick(full.slotStartMs(8));
    try full.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try full.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try testing.expectEqual(VerdictResult.applied, try full.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), tagHash(5), .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&full, 0x20));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&full, 1));
    try testing.expectEqual(ExecutionStatus.syncing, full.root_base_status);

    // A payload judged on the root's empty node has nothing in the store above the base.
    var empty = try Store.initFromSummary(testing.allocator, &config, 0, anchor, 0, Provider.stateProvider());
    defer empty.deinit();
    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try empty.onPayloadInvalid(tagRoot(1), tagHash(5), tagHash(5), .child_payload));

    // After a prune the base is the payload the new root builds on.
    var pruned = try Store.initFromSummary(testing.allocator, &config, 0, anchor, 0, Provider.stateProvider());
    defer pruned.deinit();
    try pruned.onTick(pruned.slotStartMs(preset.SLOTS_PER_EPOCH + 1));
    try pruned.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 5 }));
    try pruned.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try pruned.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    pruned.finalized_checkpoint = .{ .epoch = 1, .root = tagRoot(0x30) };
    pruned.justified_checkpoint = pruned.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try pruned.prune(pruned.finalized_checkpoint.root));
    try pruned.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = preset.SLOTS_PER_EPOCH + 1, .fork = .gloas, .bid_parent = 0x20 }));
    try pruned.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing);
    try testing.expectEqual(VerdictResult.applied, try pruned.onPayloadInvalid(tagRoot(0x40), tagHash(0x40), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&pruned, 0x40));
    try testing.expectEqual(ExecutionStatus.syncing, try pruned.executionStatus(pendingOf(&pruned, 0x40)));
}

test "prune to an older finalized block keeps the later ones" {
    const config = gloasConfig();
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas });
    var store = try Store.initFromSummary(testing.allocator, &config, 0, anchor, 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(4 * preset.SLOTS_PER_EPOCH));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 2, .parent = 1, .slot = preset.SLOTS_PER_EPOCH, .fork = .gloas }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 3, .parent = 2, .slot = 2 * preset.SLOTS_PER_EPOCH, .fork = .gloas }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 4, .parent = 3, .slot = 2 * preset.SLOTS_PER_EPOCH + 1, .fork = .gloas }));
    const finalized: Checkpoint = .{ .epoch = 2, .root = tagRoot(3) };
    try store.updateCheckpoints(finalized, finalized);

    try testing.expectError(error.UnknownBlock, store.prune(tagRoot(9)));
    try testing.expectError(error.NotFinalized, store.prune(tagRoot(4)));
    try testing.expectEqual(@as(usize, 1), try store.prune(tagRoot(2)));
    try testing.expectEqual(@as(?store_mod.BlockIndex, 0), store.blockIndex(tagRoot(2)));
    try testing.expect(store.hasBlock(tagRoot(3)));
    try testing.expectEqual(@as(usize, 1), try store.prune(tagRoot(3)));
    try testing.expectEqual(@as(?store_mod.BlockIndex, 0), store.blockIndex(tagRoot(3)));
    try testing.expect(store.hasBlock(tagRoot(4)));
}

test "prune drops payloads no kept block delivers" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    try testing.expectEqual(@as(usize, 4), store.payloads.len);

    store.finalized_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 3), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(@as(usize, 2), store.payloads.len);
    try expectPayloadsConsistent(&store);
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(1)));
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(0x40)));

    // 0x20's payload now builds on the dropped anchor's payload, the store's base.
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = preset.SLOTS_PER_EPOCH + 1, .fork = .gloas, .bid_parent = 0x20, .payload = 0x30 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(@as(usize, 2), store.payloads.len);
    try expectPayloadsConsistent(&store);
}

test "onBlockSummary rejects a block delivering a payload on another parent payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));

    try testing.expectError(error.PayloadParentMismatch, store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x21, .slot = 2, .payload = 0x30 })));
    try testing.expect(!store.hasBlock(tagRoot(0x31)));
}

test "onExecutionPayloadEnvelope keeps payloads under a zero hash separate for each block" {
    const config = gloasConfig();
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    // 0x20 and 0x40 deliver payloads under a zero hash; 0x30 builds on 0x20's.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .status = .pre_merge }));
    try testing.expect(store.isPayloadVerified(store.blockIndex(tagRoot(0x20)).?));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));

    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .valid);
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x20));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));

    // Invalidating one payload under a zero hash leaves the other alone.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x41, .parent = 0x40, .slot = 2, .fork = .gloas, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x41), .syncing);
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x41), ZERO, null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x41));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try expectPayloadsConsistent(&store);
}

test "onTick applies queued votes once their slot is past" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    const target: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) };
    // Blocks from a past slot, so no proposer boost: ties break on the higher root.
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 1, .slot = 1, .status = .pre_merge }));
    const low = store.blockIndex(tagRoot(0x20)).?;
    const high = store.blockIndex(tagRoot(0x30)).?;
    try testing.expectEqual(high, (try store.getHead()).block);

    // Validator 0 votes for the lower root in its own slot: queued, not counted.
    var v0 = [_]u64{0};
    var vote_low = indexedAttestation(&v0, 2, tagRoot(0x20), target);
    try store.onAttestation(.{ .electra = &vote_low }, false);
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(0));
    try testing.expectEqual(@as(usize, 1), store.queuedVoteCount());
    try testing.expectEqual(high, (try store.getHead()).block);
    // A second vote in the same slot does not replace the first.
    var vote_high = indexedAttestation(&v0, 2, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &vote_high }, false);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(@as(usize, 0), store.queuedVoteCount());
    try testing.expectEqual(low, store.latestMessage(0).?.block);
    try testing.expectEqual(low, (try store.getHead()).block);

    // A validator slashed after queueing is skipped at the drain.
    var v1 = [_]u64{1};
    var vote_1 = indexedAttestation(&v1, 3, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &vote_1 }, false);
    try store.equivocating_indices.resize(allocator, 2, false);
    store.equivocating_indices.set(1);
    try store.onTick(store.slotStartMs(4));
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(1));

    // A vote for the next slot waits one more tick.
    var v2 = [_]u64{2};
    var vote_2 = indexedAttestation(&v2, 5, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &vote_2 }, false);
    // A vote for the current slot applies on the next tick, which validator 2's vote waits
    // through. Validator 200's index grows the per-validator arrays while validator 2 is queued.
    var v200 = [_]u64{200};
    var vote_200 = indexedAttestation(&v200, 4, tagRoot(0x20), target);
    try store.onAttestation(.{ .electra = &vote_200 }, false);
    try testing.expectEqual(@as(usize, 2), store.queuedVoteCount());
    try store.onTick(store.slotStartMs(5));
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(2));
    try testing.expectEqual(low, store.latestMessage(200).?.block);
    try testing.expectEqual(@as(usize, 1), store.queuedVoteCount());
    try store.onTick(store.slotStartMs(6));
    try testing.expectEqual(high, store.latestMessage(2).?.block);

    // A queued vote for a block pruned before the drain is applied as a slot-only message.
    var v3 = [_]u64{3};
    var vote_3 = indexedAttestation(&v3, 6, tagRoot(0x20), target);
    try store.onAttestation(.{ .electra = &vote_3 }, false);
    store.finalized_checkpoint = .{ .epoch = 0, .root = tagRoot(0x30) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune(store.finalized_checkpoint.root));
    try store.onTick(store.slotStartMs(7));
    try testing.expectEqual(NO_BLOCK, store.latestMessage(3).?.block);
    try testing.expectEqual(@as(u64, 6), store.latestMessage(3).?.slot);
}

test "a queued vote for a block pruned before the drain takes the weight off the validator's earlier vote" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    // Blocks from past slots, so no proposer boost.
    try store.onTick(store.slotStartMs(3));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 1, .slot = 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = 2, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x30, .slot = 2, .status = .pre_merge }));
    // No votes: ties break on the higher root.
    try testing.expectEqual(store.blockIndex(tagRoot(0x50)).?, (try store.getHead()).block);

    var v0 = [_]u64{0};
    var vote_epoch_0 = indexedAttestation(&v0, 2, tagRoot(0x40), .{ .epoch = 0, .root = tagRoot(1) });
    try store.onAttestation(.{ .electra = &vote_epoch_0 }, false);
    try testing.expectEqual(store.blockIndex(tagRoot(0x40)).?, (try store.getHead()).block);

    // A later-epoch vote for the sibling branch waits in the queue while that branch is pruned.
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH));
    var vote_epoch_1 = indexedAttestation(&v0, preset.SLOTS_PER_EPOCH, tagRoot(0x20), .{ .epoch = 1, .root = tagRoot(0x20) });
    try store.onAttestation(.{ .electra = &vote_epoch_1 }, false);
    store.finalized_checkpoint = .{ .epoch = 0, .root = tagRoot(0x30) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(store.blockIndex(tagRoot(0x40)).?, (try store.getHead()).block);

    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 1));
    try testing.expectEqual(NO_BLOCK, store.latestMessage(0).?.block);
    try testing.expectEqual(@as(u64, 0), try store.getWeight(Store.pendingNode(store.blockIndex(tagRoot(0x40)).?)));
    try testing.expectEqual(store.blockIndex(tagRoot(0x50)).?, (try store.getHead()).block);
}

test "getHead returns the justified EMPTY node when nothing under a Gloas justified block is viable" {
    const config = gloasConfig();
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(3 * preset.SLOTS_PER_EPOCH));
    // 0x30 extends 0x20's FULL node, so 0x20 has a FULL child and a childless EMPTY node.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, (try store.getHead()).block);

    // Justified at epoch 1, while every block's voting source is the genesis checkpoint,
    // too old for the current epoch 3: no leaf under 0x20 is viable.
    store.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.head_cache.dirty = true;
    const head = try store.getHead();
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, head.block);
    try testing.expectEqual(store_mod.PayloadStatus.empty, head.payload_status);
}

test "getHead skips a block whose children all turn non-viable, whichever child was heavier before" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    const target: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) };
    try store.onTick(store.slotStartMs(3));
    // 0x20's voting source is epoch 1, its children 0x30 and 0x40 keep the genesis checkpoint.
    var parent = optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .status = .pre_merge });
    parent.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    parent.unrealized_justified_checkpoint = parent.justified_checkpoint;
    try store.onBlockSummary(parent);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 2, .status = .pre_merge }));

    // The lower root carries the vote, so it is the head and the parent's best child.
    var v0 = [_]u64{0};
    var vote_low = indexedAttestation(&v0, 2, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &vote_low }, false);
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, (try store.getHead()).block);

    // The other child overtakes it in the same run that makes both children non-viable.
    var v12 = [_]u64{ 1, 2 };
    var vote_high = indexedAttestation(&v12, 2, tagRoot(0x40), target);
    try store.onAttestation(.{ .electra = &vote_high }, false);
    try store.onTick(store.slotStartMs(3 * preset.SLOTS_PER_EPOCH));
    store.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    store.head_cache.dirty = true;

    // Neither child is viable, so 0x20 is not either (only leaves are checked) and the
    // head is the justified block.
    const head = try store.getHead();
    try testing.expectEqual(store.blockIndex(tagRoot(1)).?, head.block);
}

test "getHead takes the EMPTY node of a Gloas block whose FULL node only has non-viable children" {
    const config = gloasConfig();
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(3));
    // 0x20 extends 1's FULL node with voting source epoch 1. 0x30 and 0x40 extend 0x20's
    // FULL node and keep the genesis checkpoint.
    var parent = optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 });
    parent.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    parent.unrealized_justified_checkpoint = parent.justified_checkpoint;
    try store.onBlockSummary(parent);
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x40)).?, (try store.getHead()).block);

    try store.onTick(store.slotStartMs(3 * preset.SLOTS_PER_EPOCH));
    store.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(1) };
    store.head_cache.dirty = true;

    // 0x20's FULL node has children and none is viable, so only its childless EMPTY node is.
    const head = try store.getHead();
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, head.block);
    try testing.expectEqual(store_mod.PayloadStatus.empty, head.payload_status);
}

test "prune keeps the status a Gloas root inherited from dropped ancestors" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    var store = try Store.initFromSummary(allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onTick(store.slotStartMs(8));
    // 0x20 and 0x30 extend the previous payload (full links); 0x30's payload is syncing.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .syncing);
    // 0x40 extends 0x30's empty node, so it builds on 0x20's syncing payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing);
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));

    store.finalized_checkpoint = .{ .epoch = 0, .root = tagRoot(0x30) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
    try testing.expect(try store.isOptimistic(pendingOf(&store, 0x40)));

    // Validating 0x40's payload validates the dropped ancestors' too.
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x40)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x40)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x30)));
}

const unfinalized_anchor_slot = 3 * preset.SLOTS_PER_EPOCH + 2;
const unfinalized_finalized: Checkpoint = .{ .epoch = 1, .root = tagRoot(0x0f) };
const unfinalized_justified: Checkpoint = .{ .epoch = 2, .root = tagRoot(0x0a) };
const unfinalized_ancestors = [_]store_mod.AnchorAncestor{
    .{ .root = unfinalized_finalized.root, .slot = preset.SLOTS_PER_EPOCH },
    .{ .root = unfinalized_justified.root, .slot = 2 * preset.SLOTS_PER_EPOCH },
    .{ .root = tagRoot(0x0b), .slot = unfinalized_anchor_slot - 1 },
};

fn unfinalizedSummary(block: OptimisticBlock) store_mod.BlockSummary {
    var summary = optimisticSummary(block);
    summary.justified_checkpoint = unfinalized_justified;
    summary.finalized_checkpoint = unfinalized_finalized;
    summary.unrealized_justified_checkpoint = unfinalized_justified;
    summary.unrealized_finalized_checkpoint = unfinalized_finalized;
    return summary;
}

test "initFromUnfinalizedSummary keeps the state's checkpoints and lets the anchor be reorged" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    var store = try Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    try testing.expectEqual(@as(usize, 4), store.blockCount());
    try testing.expectEqual(unfinalized_justified, store.justified_checkpoint);
    try testing.expectEqual(unfinalized_finalized, store.finalized_checkpoint);
    try testing.expectEqual(unfinalized_anchor_slot, store.currentSlot());
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
    try testing.expectEqual(@as(usize, 0), try store.prune(store.finalized_checkpoint.root));

    // A sibling of the anchor takes the head once it has the votes: the anchor is not final.
    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .status = .pre_merge }));
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x21, .parent = 0x0b, .slot = unfinalized_anchor_slot + 1, .status = .pre_merge }));
    var voters = [_]u64{ 0, 1, 2 };
    const data: ct.phase0.AttestationData.Type = .{
        .slot = unfinalized_anchor_slot + 1,
        .index = 0,
        .beacon_block_root = tagRoot(0x21),
        .source = unfinalized_justified,
        .target = .{ .epoch = 3, .root = unfinalized_justified.root },
    };
    try store.onAttestationData(&data, &voters, false);
    try testing.expectEqual(pendingOf(&store, 0x21), try store.getHead());

    // Finality moves with the chain and prunes the ancestors below it.
    var finalizing = unfinalizedSummary(.{ .tag = 0x22, .parent = 0x21, .slot = unfinalized_anchor_slot + 2, .status = .pre_merge });
    finalizing.justified_checkpoint = .{ .epoch = 3, .root = tagRoot(0x21) };
    finalizing.finalized_checkpoint = unfinalized_justified;
    finalizing.unrealized_justified_checkpoint = finalizing.justified_checkpoint;
    finalizing.unrealized_finalized_checkpoint = finalizing.finalized_checkpoint;
    try store.onBlockSummary(finalizing);
    try testing.expectEqual(unfinalized_justified, store.finalized_checkpoint);
    try testing.expectEqual(@as(usize, 1), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(@as(?store_mod.BlockIndex, 0), store.blockIndex(unfinalized_justified.root));
    try testing.expectEqual(pendingOf(&store, 0x22), try store.getHead());
}

test "onBlockSummary justifies the checkpoint block of an unfinalized anchor's epoch" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const epoch_checkpoint: Checkpoint = .{ .epoch = 3, .root = tagRoot(0x0c) };
    const ancestors = [_]store_mod.AnchorAncestor{
        unfinalized_ancestors[0],
        unfinalized_ancestors[1],
        .{ .root = epoch_checkpoint.root, .slot = 3 * preset.SLOTS_PER_EPOCH },
        unfinalized_ancestors[2],
    };
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    var store = try Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &ancestors, Provider.stateProvider());
    defer store.deinit();

    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    var justifying = unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .status = .pre_merge });
    justifying.justified_checkpoint = epoch_checkpoint;
    justifying.unrealized_justified_checkpoint = epoch_checkpoint;
    try store.onBlockSummary(justifying);
    try testing.expectEqual(epoch_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());

    var voters = [_]u64{ 0, 1, 2 };
    const data: ct.phase0.AttestationData.Type = .{
        .slot = unfinalized_anchor_slot + 1,
        .index = 0,
        .beacon_block_root = tagRoot(0x20),
        .source = unfinalized_justified,
        .target = epoch_checkpoint,
    };
    try store.onAttestationData(&data, &voters, false);
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
}

test "initFromUnfinalizedSummary rejects ancestors that are too many, unordered, repeated, zero-rooted or missing a checkpoint" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const provider = Provider.stateProvider();
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });

    try testing.expectError(error.AnchorCheckpointNotAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, unfinalized_ancestors[0..1], provider));
    try testing.expectError(error.AnchorCheckpointNotAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, unfinalized_ancestors[1..], provider));

    var ancestors = unfinalized_ancestors;
    ancestors[2].root = ZERO;
    try testing.expectError(error.InvalidAnchorAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &ancestors, provider));
    ancestors[2].root = ancestors[1].root;
    try testing.expectError(error.InvalidAnchorAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &ancestors, provider));
    ancestors[2] = .{ .root = tagRoot(0x0b), .slot = ancestors[1].slot };
    try testing.expectError(error.InvalidAnchorAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &ancestors, provider));
    ancestors[2].slot = unfinalized_anchor_slot;
    try testing.expectError(error.InvalidAnchorAncestor, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &ancestors, provider));

    const too_many: [store_mod.MAX_ANCHOR_ANCESTORS + 1]store_mod.AnchorAncestor = @splat(unfinalized_ancestors[0]);
    try testing.expectError(error.TooManyAnchorAncestors, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &too_many, provider));
}

test "initFromUnfinalizedSummary rejects unrealized checkpoints that differ from the realized ones" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const provider = Provider.stateProvider();
    const base = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });

    var anchor = base;
    anchor.unrealized_justified_checkpoint = .{ .epoch = 3, .root = tagRoot(0x0b) };
    try testing.expectError(error.AnchorUnrealizedCheckpointMismatch, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, provider));

    anchor = base;
    anchor.unrealized_finalized_checkpoint = unfinalized_justified;
    try testing.expectError(error.AnchorUnrealizedCheckpointMismatch, Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, provider));
}

test "initFromUnfinalizedSummary hangs a Gloas anchor from its ancestors' empty nodes" {
    const allocator = testing.allocator;
    const config_mod = @import("config");
    const chain_config = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    const config = config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .fork = .gloas, .bid_parent = 0x0b });
    var store = try Store.initFromUnfinalizedSummary(allocator, &config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    const parent: store_mod.ForkChoiceNode = .{ .block = store.blockIndex(tagRoot(0x0b)).?, .payload_status = .empty };
    try testing.expectEqual(parent, store.getAncestor(pendingOf(&store, 1), unfinalized_anchor_slot - 1));
    try testing.expectEqual(store.blockIndex(tagRoot(1)).?, (try store.getHead()).block);
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));

    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 1));
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid);
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .fork = .gloas, .bid_parent = 1 }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, (try store.getHead()).block);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
}

test "onPayloadInvalid does not reach an unfinalized anchor's ancestors when the latest valid hash is zero" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot });
    var store = try Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1 }));
    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());

    // The cut-off follows the ancestors through a prune.
    var finalizing = unfinalizedSummary(.{ .tag = 0x21, .parent = 0x20, .slot = unfinalized_anchor_slot + 2 });
    finalizing.finalized_checkpoint = unfinalized_justified;
    finalizing.unrealized_finalized_checkpoint = unfinalized_justified;
    try store.onBlockSummary(finalizing);
    try testing.expectEqual(@as(usize, 1), try store.prune(store.finalized_checkpoint.root));
    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), ZERO, .child_payload));
    try testing.expectEqual(pendingOf(&store, 0x21), try store.getHead());
}

test "onPayloadInvalid does not invalidate an unfinalized anchor's own payload" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot });
    var store = try Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try store.onPayloadInvalid(tagRoot(1), tagHash(1), null, .from_block));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());

    // A descendant's payload is still invalidated, and the head falls back to the anchor.
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1 }));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
}

test "onPayloadValid validates the payload an unfinalized Gloas anchor builds on" {
    const config = gloasConfig();
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .fork = .gloas, .bid_parent = 0x0b });
    var store = try Store.initFromUnfinalizedSummary(testing.allocator, &config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x0b)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 1)));

    // The base stays the anchor's once a prune drops some of its ancestors.
    var pruned = try Store.initFromUnfinalizedSummary(testing.allocator, &config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer pruned.deinit();
    try pruned.onTick(pruned.slotStartMs(unfinalized_anchor_slot + 1));
    var finalizing = unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .fork = .gloas, .bid_parent = 0x0b });
    finalizing.finalized_checkpoint = unfinalized_justified;
    finalizing.unrealized_finalized_checkpoint = unfinalized_justified;
    try pruned.onBlockSummary(finalizing);
    try testing.expectEqual(@as(usize, 1), try pruned.prune(pruned.finalized_checkpoint.root));
    try testing.expectEqual(ExecutionStatus.syncing, try pruned.executionStatus(pendingOf(&pruned, 0x20)));
    try testing.expectEqual(VerdictResult.applied, pruned.onPayloadValid(tagHash(0x0b)));
    try testing.expectEqual(ExecutionStatus.valid, try pruned.executionStatus(pendingOf(&pruned, 0x20)));
}

test "onPayloadInvalid finds a latest valid hash at the payload an unfinalized Gloas anchor builds on" {
    const config = gloasConfig();
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .fork = .gloas, .bid_parent = 0x0b });
    var store = try Store.initFromUnfinalizedSummary(testing.allocator, &config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .fork = .gloas, .bid_parent = 0x0b }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing);
    // A sibling of the anchor on its parent, building on the same payload.
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x21, .parent = 0x0b, .slot = unfinalized_anchor_slot + 1, .fork = .gloas, .bid_parent = 0x0b }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x21), .syncing);

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), tagHash(0x0b), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x20));
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), tagHash(0x0b), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x21));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
}

test "initFromUnfinalizedSummary places the anchor at its block's slot, not its state's" {
    const allocator = testing.allocator;
    const config = &@import("config").mainnet.config;
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot });
    var store = try Store.initFromUnfinalizedSummary(allocator, config, 0, anchor, unfinalized_anchor_slot + 2, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    try testing.expectEqual(unfinalized_anchor_slot + 2, store.currentSlot());
    // The state's empty slots after the anchor still have the anchor as their ancestor.
    try testing.expectEqual(pendingOf(&store, 1), store.getAncestor(pendingOf(&store, 1), unfinalized_anchor_slot + 1));
}
