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
const BeaconConfig = @import("config").BeaconConfig;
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
        var active = try std.DynamicBitSetUnmanaged.initFull(allocator, validator_count);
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

const AddedBlock = struct { root: [32]u8, state: *CachedBeaconState };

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
        try state_transition.processSlots(allocator, testing.io, cached_state, try cached_state.state.slot() + 1, null);
        // Make the state's latest block header describe the synthetic anchor block, so
        // children of the anchor pass `process_block_header`.
        self.anchor_block = ct.electra.BeaconBlock.default_value;
        self.anchor_block.slot = try cached_state.state.slot();
        var header = ct.phase0.BeaconBlockHeader.default_value;
        header.slot = self.anchor_block.slot;
        try ct.electra.BeaconBlockBody.hashTreeRoot(&self.anchor_block.body, &header.body_root);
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
            ct.electra.SignedBeaconBlock.deinit(self.allocator, block);
            self.allocator.destroy(block);
        }
        self.blocks.deinit(self.allocator);
        self.test_state.deinit();
        self.pool.deinit();
    }

    fn anchorState(self: *Chain) *CachedBeaconState {
        return self.test_state.cached_state;
    }

    /// A valid empty block on `parent_state`; `graffiti` distinguishes siblings.
    fn addBlock(self: *Chain, parent_state: *CachedBeaconState, parent_root: [32]u8, graffiti: u8) !AddedBlock {
        const allocator = self.allocator;
        const signed = try allocator.create(ct.electra.SignedBeaconBlock.Type);
        errdefer allocator.destroy(signed);
        signed.* = ct.electra.SignedBeaconBlock.default_value;
        const slot = try parent_state.state.slot() + 1;
        signed.message.slot = slot;
        signed.message.proposer_index = try parent_state.epoch_cache.getBeaconProposer(slot);
        signed.message.parent_root = parent_root;
        signed.message.body.graffiti[0] = graffiti;
        signed.message.body.execution_payload.timestamp = (try parent_state.state.genesisTime()) + slot * parent_state.config.chain.SECONDS_PER_SLOT;
        const epoch = store_mod.computeEpochAtSlot(slot);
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

    /// Siblings `a` and `a2` of the anchor, both imported in the slot after it.
    fn addSiblings(self: *Chain) !struct { a: AddedBlock, a2: AddedBlock } {
        try self.tickToSlot(self.anchor_block.slot + 1);
        const a = try self.addBlock(self.anchorState(), self.anchor_root, 1);
        const a2 = try self.addBlock(self.anchorState(), self.anchor_root, 2);
        return .{ .a = a, .a2 = a2 };
    }

    /// A vote from the slot after the anchor, with the anchor as its target.
    fn siblingVote(self: *Chain, indices: []u64, root: [32]u8) ct.electra.IndexedAttestation.Type {
        const slot = self.anchor_block.slot + 1;
        return indexedAttestation(indices, slot, root, .{ .epoch = store_mod.computeEpochAtSlot(slot), .root = self.anchor_root });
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

test "init starts at the anchor slot with the anchor as the only head and the full justified balance" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    try testing.expectEqual(chain.anchor_block.slot, store.currentSlot());
    const head = try store.getHead();
    try testing.expectEqualSlices(u8, &chain.anchor_root, &store.blockRoot(head.block));
    try testing.expectEqual(store_mod.PayloadStatus.pending, head.payload_status);
    try testing.expectEqual(@as(u64, validator_count * 32 * preset.EFFECTIVE_BALANCE_INCREMENT), store.justified_total_balance);
    const heads = try store.viableHeads(testing.allocator);
    defer testing.allocator.free(heads);
    try testing.expectEqual(@as(usize, 1), heads.len);
    try testing.expectEqual(@as(u64, 0), heads[0].weight);
}

test "onTick moves the clock to the start of the slot" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    try chain.tickToSlot(chain.anchor_block.slot + 1);
    try testing.expectEqual(chain.anchor_block.slot + 1, chain.store.currentSlot());
    try testing.expectEqual(@as(u64, 0), chain.store.timeIntoSlotMs());
}

test "onTick rejects a time before genesis" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    try testing.expectError(error.PreGenesisTime, chain.store.onTick(0));
}

test "attestationDueMs returns a third of the slot" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    // 3333 basis points round to a third of the slot
    try testing.expectEqual(chain.store.config.chain.SLOT_DURATION_MS / 3, chain.store.attestationDueMs());
}

test "validateBlock rejects a block from a future slot" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    var future = ct.electra.BeaconBlock.default_value;
    future.slot = chain.anchor_block.slot + 1;
    future.parent_root = chain.anchor_root;
    const block: AnyBeaconBlock = .{ .full_electra = &future };
    try testing.expectError(error.FutureBlock, chain.store.validateBlock(block, @splat(1)));
}

test "validateBlock rejects a block with an unknown parent" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    var orphan = ct.electra.BeaconBlock.default_value;
    orphan.slot = chain.anchor_block.slot;
    const block: AnyBeaconBlock = .{ .full_electra = &orphan };
    try testing.expectError(error.UnknownParent, chain.store.validateBlock(block, @splat(2)));
}

test "onBlock gives the proposer boost to the first timely block of a slot only" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    const a = store.blockIndex(siblings.a.root).?;
    const a2 = store.blockIndex(siblings.a2.root).?;
    try testing.expectEqualSlices(u8, &siblings.a.root, &store.proposer_boost_root);
    try testing.expectEqual(a, (try store.getHead()).block);
    try testing.expectEqual(store.proposerScore(), try store.getWeight(Store.pendingNode(a)));
    try testing.expectEqual(@as(u64, 0), try store.getWeight(Store.pendingNode(a2)));
}

test "getHead breaks a weight tie on the higher root" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try testing.expectEqual(store.blockIndex(siblings.a.root).?, (try store.getHead()).block);
    // The boost on `a` ends with its slot.
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    const higher = if (std.mem.order(u8, &siblings.a.root, &siblings.a2.root) == .gt) siblings.a.root else siblings.a2.root;
    try testing.expectEqual(store.blockIndex(higher).?, (try store.getHead()).block);
}

test "getAncestor returns the block a chain holds at a slot" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;
    const anchor_slot = chain.anchor_block.slot;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(anchor_slot + 2);
    const b = try chain.addBlock(siblings.a.state, siblings.a.root, 3);
    const b_node = Store.pendingNode(store.blockIndex(b.root).?);
    try testing.expectEqual(store.blockIndex(siblings.a.root).?, store.getAncestor(b_node, anchor_slot + 1).?.block);
    try testing.expectEqual(@as(u32, 0), store.getAncestor(b_node, anchor_slot).?.block);
}

test "isAncestor holds only along parent links" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    const b = try chain.addBlock(siblings.a.state, siblings.a.root, 3);
    const a_node = Store.pendingNode(store.blockIndex(siblings.a.root).?);
    const a2_node = Store.pendingNode(store.blockIndex(siblings.a2.root).?);
    const b_node = Store.pendingNode(store.blockIndex(b.root).?);
    try testing.expect(store.isAncestor(b_node, a_node));
    try testing.expect(!store.isAncestor(b_node, a2_node));
    try testing.expect(!store.isAncestor(a2_node, b_node));
}

test "onAttestation moves the head to the voted branch" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    var indices = [_]u64{0};
    var vote = chain.siblingVote(&indices, siblings.a2.root);
    try store.onAttestation(.{ .electra = &vote }, false);
    const a2 = store.blockIndex(siblings.a2.root).?;
    try testing.expectEqual(a2, (try store.getHead()).block);
    try testing.expectEqual(@as(u64, 32 * preset.EFFECTIVE_BALANCE_INCREMENT), try store.getWeight(Store.pendingNode(a2)));
}

test "onAttestation keeps the first vote of an epoch before Gloas" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    var indices = [_]u64{0};
    var vote = chain.siblingVote(&indices, siblings.a2.root);
    try store.onAttestation(.{ .electra = &vote }, false);
    var same_epoch = chain.siblingVote(&indices, siblings.a.root);
    try store.onAttestation(.{ .electra = &same_epoch }, false);
    try testing.expectEqual(store.blockIndex(siblings.a2.root).?, store.latestMessage(0).?.block);
}

test "onAttesterSlashing removes the equivocating validator's vote" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    var indices = [_]u64{0};
    var vote = chain.siblingVote(&indices, siblings.a2.root);
    try store.onAttestation(.{ .electra = &vote }, false);
    const a2 = Store.pendingNode(store.blockIndex(siblings.a2.root).?);
    try testing.expectEqual(a2.block, (try store.getHead()).block);
    try testing.expectEqual(@as(u64, 32 * preset.EFFECTIVE_BALANCE_INCREMENT), try store.getWeight(a2));

    var slashing = ct.electra.AttesterSlashing.default_value;
    slashing.attestation_1 = vote;
    slashing.attestation_2 = chain.siblingVote(&indices, siblings.a.root);
    try store.onAttesterSlashing(.{ .electra = &slashing });

    try testing.expect(store.isEquivocating(0));
    try testing.expectEqual(@as(u64, 0), try store.getWeight(a2));
    const higher = if (std.mem.order(u8, &siblings.a.root, &siblings.a2.root) == .gt) siblings.a.root else siblings.a2.root;
    try testing.expectEqual(store.blockIndex(higher).?, (try store.getHead()).block);
}

test "onAttesterSlashing rejects two identical attestations" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    const siblings = try chain.addSiblings();
    var indices = [_]u64{0};
    const vote = chain.siblingVote(&indices, siblings.a2.root);
    var not_slashable = ct.electra.AttesterSlashing.default_value;
    not_slashable.attestation_1 = vote;
    not_slashable.attestation_2 = vote;
    try testing.expectError(error.NotSlashableAttestationData, chain.store.onAttesterSlashing(.{ .electra = &not_slashable }));
}

test "prune drops nothing while the anchor is finalized" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();

    _ = try chain.addSiblings();
    try testing.expectEqual(@as(usize, 0), try chain.store.prune());
}

test "prune drops the blocks that do not descend from the finalized block" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    const b = try chain.addBlock(siblings.a.state, siblings.a.root, 3);
    store.finalized_checkpoint = .{ .epoch = store_mod.computeEpochAtSlot(chain.anchor_block.slot + 1), .root = siblings.a.root };
    store.justified_checkpoint = store.finalized_checkpoint;

    try testing.expectEqual(@as(usize, 2), try store.prune());
    try testing.expectEqual(@as(usize, 2), store.blockCount());
    try testing.expectEqual(@as(?u32, 0), store.blockIndex(siblings.a.root));
    try testing.expectEqual(@as(?u32, 1), store.blockIndex(b.root));
    try testing.expectEqual(@as(?u32, null), store.blockIndex(siblings.a2.root));
    try testing.expectEqual(NO_BLOCK, store.blocks.items(.parent)[0]);
    try testing.expectEqual(@as(u32, 0), store.blocks.items(.parent)[1]);
    try testing.expectEqual(@as(u32, 1), (try store.getHead()).block);
}

test "prune keeps the slot of a vote for a dropped block" {
    var chain: Chain = undefined;
    try chain.init(testing.allocator);
    defer chain.deinit();
    const store = &chain.store;

    const siblings = try chain.addSiblings();
    try chain.tickToSlot(chain.anchor_block.slot + 2);
    var indices = [_]u64{0};
    var vote = chain.siblingVote(&indices, siblings.a2.root);
    try store.onAttestation(.{ .electra = &vote }, false);
    store.finalized_checkpoint = .{ .epoch = vote.data.target.epoch, .root = siblings.a.root };
    store.justified_checkpoint = store.finalized_checkpoint;

    try testing.expectEqual(@as(usize, 2), try store.prune());
    try testing.expectEqual(NO_BLOCK, store.latestMessage(0).?.block);
    try testing.expectEqual(vote.data.slot, store.latestMessage(0).?.slot);
}

/// A 64-block chain imported from summaries, whose epoch 1 blocks carry an unrealized
/// justification of epoch 1.
fn summaryChainStore() !Store {
    const zero: [32]u8 = @splat(0);
    var anchor_root: [32]u8 = zero;
    anchor_root[31] = 1;
    const genesis: Checkpoint = .{ .epoch = 0, .root = anchor_root };
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, .{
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
    errdefer store.deinit();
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
    return store;
}

test "onBlockSummary pulls up the unrealized justification of blocks from a past epoch" {
    var store = try summaryChainStore();
    defer store.deinit();

    try testing.expectEqual(@as(u64, 1), store.justified_checkpoint.epoch);
}

test "getHead returns the tip of a chain imported from summaries" {
    var store = try summaryChainStore();
    defer store.deinit();

    try testing.expectEqual(@as(usize, 64), store.blockCount());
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
        var active = try std.DynamicBitSetUnmanaged.initFull(allocator, count);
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

/// Compares the incremental totals with a full recount, then puts the incremental state
/// back so a wrong count keeps showing in later rounds.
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
    // A run with no changes leaves the totals as they are.
    cache.dirty = true;
    _ = try store.getHead();
    try testing.expectEqualSlices(u64, weights, cache.vote_weight.items);
    const applied = try testing.allocator.dupe(u32, cache.applied_votes.items);
    defer testing.allocator.free(applied);
    cache.rescan_votes = true;
    cache.dirty = true;
    _ = try store.getHead();
    try testing.expectEqualSlices(u64, cache.vote_weight.items, weights);
    // A vote on a pruned block may keep its target id where a recount records none;
    // both count nowhere, so compare where each applied vote lands.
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
            try testing.expect(try store.prune() > 0);
            branches = 1;
            try expectVoteWeightsMatchRecount(&store);
        }
    }
}

test "onAttestation reuses the renumbered entry of an identical vote after prune" {
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    defer store.deinit();
    const epoch_start = preset.SLOTS_PER_EPOCH;
    try store.onTick(store.slotStartMs(epoch_start + 2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = epoch_start, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = epoch_start + 1, .status = .pre_merge }));
    const target: Checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    var first = [_]u64{0};
    var vote = indexedAttestation(&first, epoch_start + 1, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &vote }, true);
    store.finalized_checkpoint = target;
    store.justified_checkpoint = target;
    // Dropping the anchor renumbers every kept block.
    try testing.expectEqual(@as(usize, 1), try store.prune());

    const entries = store.distinct_votes.len();
    var second = [_]u64{1};
    var repeat = indexedAttestation(&second, epoch_start + 1, tagRoot(0x30), target);
    try store.onAttestation(.{ .electra = &repeat }, true);
    try testing.expectEqual(entries, store.distinct_votes.len());
}

/// Two sibling blocks at slots 1 and 2, so a vote that lands on the wrong target lands
/// on the wrong node. The clock is at `slot`.
fn siblingSummaryStore(slot: u64) !struct { store: Store, anchor_root: [32]u8, roots: [2][32]u8 } {
    const zero: [32]u8 = @splat(0);
    var anchor_root: [32]u8 = zero;
    anchor_root[31] = 1;
    const genesis: Checkpoint = .{ .epoch = 0, .root = anchor_root };
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, .{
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
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(slot));
    var roots: [2][32]u8 = undefined;
    for (&roots, 1..) |*root, block_slot| {
        root.* = anchor_root;
        root[0] = @intCast(block_slot);
        try store.onBlockSummary(.{
            .root = root.*,
            .parent_root = anchor_root,
            .slot = block_slot,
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
    return .{ .store = store, .anchor_root = anchor_root, .roots = roots };
}

test "onAttestation stores identical votes as one table entry" {
    var fixture = try siblingSummaryStore(4);
    const store = &fixture.store;
    defer store.deinit();

    const before = store.distinct_votes.len();
    for (0..2) |validator| {
        var indices = [_]u64{validator};
        var vote = indexedAttestation(&indices, 3, fixture.roots[0], .{ .epoch = 0, .root = fixture.anchor_root });
        try store.onAttestation(.{ .electra = &vote }, true);
    }
    try testing.expectEqual(before + 1, store.distinct_votes.len());
}

test "onAttestation compacts the vote table so it stays bounded without finality" {
    const last_slot = 5000;
    var fixture = try siblingSummaryStore(last_slot + 1);
    const store = &fixture.store;
    defer store.deinit();
    const roots = fixture.roots;

    // Without finality `prune` never runs, yet every slot adds a target.
    for (3..last_slot + 1) |slot| {
        const epoch = slot / preset.SLOTS_PER_EPOCH;
        const block = (slot / validator_count) % 2;
        const target_root = if (epoch == 0) fixture.anchor_root else roots[block];
        var indices = [_]u64{slot % validator_count};
        var vote = indexedAttestation(&indices, slot, roots[block], .{ .epoch = epoch, .root = target_root });
        try store.onAttestation(.{ .electra = &vote }, true);
        // Few enough validators change between checks to stay on the incremental path.
        if (slot % 16 == 0) try expectVoteWeightsMatchRecount(store);
    }
    // About 5000 targets were added, so the table only stays this small by compacting.
    try testing.expect(store.distinct_votes.len() < distinct_votes_mod.MIN_COMPACT_AT);
    for (0..validator_count) |validator| {
        const newest = last_slot - (last_slot + validator_count - validator) % validator_count;
        const message = store.latestMessage(validator).?;
        try testing.expectEqual(@as(u64, newest), message.slot);
        try testing.expectEqual(store.blockIndex(roots[(newest / validator_count) % 2]).?, message.block);
    }
    try expectVoteWeightsMatchRecount(store);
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

fn emptyOf(store: *Store, tag: u8) store_mod.ForkChoiceNode {
    return .{ .block = store.blockIndex(tagRoot(tag)).?, .payload_status = .empty };
}

/// A mainnet store anchored at pre-merge block 1, with the clock at slot 8.
fn preMergeAnchorStore() !Store {
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(8));
    return store;
}

/// A store anchored at Gloas block 1 with a valid payload, with the clock at slot 8.
fn gloasAnchorStore(config: *const BeaconConfig) !Store {
    var store = try Store.initFromSummary(testing.allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, null);
    try store.onTick(store.slotStartMs(8));
    return store;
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

test "initFromSummary rounds the finalized checkpoint up to the next epoch start for an anchor between epoch starts" {
    const block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, block_slot, Provider.stateProvider());
    defer store.deinit();

    try testing.expectEqual(block_slot, store.currentSlot());
    try testing.expectEqual(@as(u64, 2), store.finalized_checkpoint.epoch);
}

test "initFromSummary starts the clock at the slot of a state advanced past its block" {
    const block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;
    const state_slot = 2 * preset.SLOTS_PER_EPOCH + 1;
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, state_slot, Provider.stateProvider());
    defer store.deinit();

    try testing.expectEqual(state_slot, store.currentSlot());
    try testing.expectEqual(@as(u64, 3), store.finalized_checkpoint.epoch);
    try testing.expectEqual(block_slot, store.blockSlot(0));
}

test "initFromSummary rejects a state slot before the anchor block's slot" {
    const block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge });
    try testing.expectError(error.AnchorStateBeforeBlock, Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, block_slot - 1, Provider.stateProvider()));
}

test "onAttestation counts a vote for the anchor from a slot its state skipped" {
    const block_slot = 2 * preset.SLOTS_PER_EPOCH;
    // The epoch 3 checkpoint state, after an epoch with no block past the anchor.
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = block_slot, .status = .pre_merge }), 3 * preset.SLOTS_PER_EPOCH, Provider.stateProvider());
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
        var active = try std.DynamicBitSetUnmanaged.initFull(allocator, self.count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = Provider.vtable.slotCommitteeMembers,
    };
};

fn flakyStore(provider: *FlakyProvider) !Store {
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    return Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, .{ .ctx = provider, .vtable = &FlakyProvider.vtable });
}

test "updateCheckpoints keeps the old justified checkpoint when its balances fail to load, so a retry reloads them" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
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

test "onBlockSummary leaves the block out when its balances fail to load, so a retry imports it" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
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

test "onBlockSummary installs the newer of a past-epoch block's two justified checkpoints with one balance load" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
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

test "onBlockSummary loads the unrealized justified balances, so onTick at the epoch start does not" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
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

test "onBlockSummary replaces held unrealized balances with those of a newer checkpoint" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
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
}

test "onBlockSummary reuses held unrealized balances when a past-epoch block realizes their checkpoint" {
    var provider: FlakyProvider = .{};
    var store = try flakyStore(&provider);
    defer store.deinit();
    try store.onTick(store.slotStartMs(2 * preset.SLOTS_PER_EPOCH + 2));
    const unrealized: Checkpoint = .{ .epoch = 2, .root = tagRoot(1) };
    var held = optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 2 * preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge });
    held.unrealized_justified_checkpoint = unrealized;
    try store.onBlockSummary(held);
    const loads = provider.loads;

    var past = optimisticSummary(.{ .tag = 4, .parent = 1, .slot = 1, .status = .pre_merge });
    past.unrealized_justified_checkpoint = unrealized;
    try store.onBlockSummary(past);
    try testing.expectEqual(unrealized, store.justified_checkpoint);
    try testing.expectEqual(loads, provider.loads);
    try testing.expect(store.unrealized_justified_balances == null);
}

test "onFastConfirmation without balances still advances the slot heads and resets the confirmed root to finalized" {
    const anchor = optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge });
    var store = try Store.initFromSummary(testing.allocator, &@import("config").minimal.config, 0, anchor, anchor.slot, Provider.stateProvider());
    defer store.deinit();
    var fcr = FastConfirmation.init(&store);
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

/// Anchor 0x01 has no payload. Branch B (0x20, 0x30, 0x31) wins the root tie-break over
/// branch C (0x20, 0x21, 0x22) at the fork below 0x20. Every payload is syncing.
fn twoBranchStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x22, .parent = 0x21, .slot = 3 }));
    return store;
}

test "onBlockSummary imports a block with a syncing payload as optimistic" {
    var store = try twoBranchStore();
    defer store.deinit();

    try testing.expectEqual(pendingOf(&store, 0x31), try store.getHead());
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expect(try store.isOptimistic(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));
}

test "onPayloadValid validates a payload and those below it down to the merge block" {
    var store = try twoBranchStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expect(!try store.isOptimistic(pendingOf(&store, 0x30)));
}

test "onPayloadInvalid invalidates only the payloads above the latest valid hash" {
    var store = try twoBranchStore();
    defer store.deinit();

    // The engine rejects a child of 0x31 with latest valid hash 0x30.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), tagHash(0x30), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(pendingOf(&store, 0x30), try store.getHead());
    const heads = try store.viableHeads(testing.allocator);
    defer testing.allocator.free(heads);
    try testing.expectEqual(@as(usize, 2), heads.len);
}

test "onBlockSummary rejects a child of an invalidated payload" {
    var store = try twoBranchStore();
    defer store.deinit();
    _ = try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), tagHash(0x30), .child_payload);

    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x32, .parent = 0x31, .slot = 4 })));
}

test "onPayloadInvalid invalidates a branch down to the block of the latest valid hash" {
    var store = try twoBranchStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x22)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
    const heads = try store.viableHeads(testing.allocator);
    defer testing.allocator.free(heads);
    try testing.expectEqual(@as(usize, 1), heads.len);
    try testing.expectEqual(tagRoot(0x31), heads[0].root);
}

test "onPayloadValid reports a contradiction for an invalidated payload" {
    var store = try twoBranchStore();
    defer store.deinit();
    _ = try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload);

    try testing.expectEqual(VerdictResult.contradiction, store.onPayloadValid(tagHash(0x22)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x22)));
}

test "onPayloadValid reports already_applied for a validated payload" {
    var store = try twoBranchStore();
    defer store.deinit();
    _ = store.onPayloadValid(tagHash(0x30));

    try testing.expectEqual(VerdictResult.already_applied, store.onPayloadValid(tagHash(0x30)));
}

test "onPayloadValid reports unknown_lvh for an unknown hash" {
    var store = try twoBranchStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(0x77)));
}

test "onPayloadInvalid reports a contradiction for a validated payload" {
    var store = try twoBranchStore();
    defer store.deinit();
    _ = store.onPayloadValid(tagHash(0x30));

    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), null, .from_block));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(pendingOf(&store, 0x31), try store.getHead());
}

test "onPayloadInvalid reports already_applied for an invalidated payload" {
    var store = try twoBranchStore();
    defer store.deinit();
    _ = try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload);

    try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x22), tagHash(0x22), tagHash(0x20), .child_payload));
}

/// 0x30 and 0x31 equivocate at slot 2 with the same payload; 0x40 builds on 0x31.
fn sharedPayloadStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .payload = 0x30 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x31, .slot = 3 }));
    return store;
}

test "onPayloadInvalid invalidates every block carrying the payload" {
    var store = try sharedPayloadStore();
    defer store.deinit();
    try testing.expectEqual(pendingOf(&store, 0x40), try store.getHead());

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x40)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
}

test "onPayloadValid validates every block carrying the payload" {
    var store = try sharedPayloadStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
}

test "onPayloadInvalid leaves every carrier of a validated payload valid" {
    var store = try sharedPayloadStore();
    defer store.deinit();
    _ = store.onPayloadValid(tagHash(0x30));

    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x31)));
}

/// 0x20, 0x30 and 0x31 in a line on the pre-merge anchor, with syncing payloads.
fn lineStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));
    return store;
}

test "onPayloadInvalid rejects a forkchoiceUpdated verdict whose hash is not the block's payload" {
    var store = try lineStore();
    defer store.deinit();

    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x31), tagHash(0x30), null, .from_block));
}

test "onPayloadInvalid reports unusable_lvh for a rejected child payload whose latest valid hash is null or unknown" {
    var store = try lineStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), null, .child_payload));
    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), tagHash(0x77), .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
}

test "onPayloadInvalid does not invalidate the justified block's own payload" {
    var store = try lineStore();
    defer store.deinit();
    store.justified_checkpoint.root = tagRoot(0x20);

    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), ZERO, .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
}

test "onPayloadInvalid stops a zero latest valid hash walk at the justified block" {
    var store = try lineStore();
    defer store.deinit();
    store.justified_checkpoint.root = tagRoot(0x20);

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
    try testing.expectEqual(VerdictResult.already_applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), ZERO, .child_payload));
}

test "onPayloadInvalid does not invalidate a payload the justified block carries" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
    // 0x50 carries the justified 0x40's payload: invalidating it would invalidate 0x40.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x20, .slot = 2, .payload = 0x40 }));
    store.justified_checkpoint.root = tagRoot(0x40);

    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x40), null, .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x50)));
}

test "onPayloadInvalid invalidates a payload below the justified block that it does not stand on" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
    // 0x30 carries 0x50's payload below the justified index, but 0x40 does not stand on it.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x20, .slot = 2, .payload = 0x30 }));
    store.justified_checkpoint.root = tagRoot(0x40);

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x50), tagHash(0x30), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x50)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
}

/// 0x20, 0x30, 0x31 and 0x32 in a line, with 0x30's payload already valid.
fn resolvedStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .status = .valid }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x30, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x32, .parent = 0x31, .slot = 4 }));
    return store;
}

test "onPayloadInvalid reports a contradiction when a rejected child payload's walk reaches a validated payload" {
    var store = try resolvedStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x32), tagHash(0x32), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x32)));
}

test "onPayloadInvalid invalidates only the head's own payload when a forkchoiceUpdated walk reaches a validated payload" {
    var store = try resolvedStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x32), tagHash(0x32), ZERO, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x32)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x31)));
}

test "onPayloadInvalid without a latest valid hash invalidates the named block's payload and leaves its validated parent" {
    var store = try resolvedStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x31), tagHash(0x31), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
}

fn hezeConfig() BeaconConfig {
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
    });
    return config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
}

/// Heze block 0x20 whose delivered payload fails its inclusion list.
fn failedInclusionListStore(config: *const BeaconConfig) !Store {
    var store = try Store.initFromSummary(testing.allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .heze }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, true);
    try store.onTick(store.slotStartMs(1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .heze, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, false);
    return store;
}

test "getHead takes the EMPTY node of a Heze block whose payload fails its inclusion list" {
    const config = hezeConfig();
    var store = try failedInclusionListStore(&config);
    defer store.deinit();

    try testing.expect(!store.isPayloadInclusionListSatisfied(store.blockIndex(tagRoot(0x20)).?));
    try testing.expectEqual(emptyOf(&store, 0x20), try store.getHead());
}

test "recordInclusionListSatisfaction lets a satisfied Heze payload take the head as FULL" {
    const config = hezeConfig();
    var store = try failedInclusionListStore(&config);
    defer store.deinit();
    try testing.expectEqual(emptyOf(&store, 0x20), try store.getHead());

    try testing.expect(store.recordInclusionListSatisfaction(store.blockIndex(tagRoot(0x20)).?, true));
    try testing.expectEqual(fullOf(&store, 0x20), try store.getHead());
}

/// Gloas from epoch 1, everything before it from genesis.
fn gloasAtEpochOneConfig() BeaconConfig {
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
    return config_mod.BeaconConfig.init(chain_config, config_mod.mainnet.genesis_validators_root);
}

fn fuluAnchorStore(config: *const BeaconConfig) !Store {
    return Store.initFromSummary(testing.allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .fulu }), 0, Provider.stateProvider());
}

test "shouldBuildOnFull builds on the payload of a pre-Gloas head" {
    const config = gloasAtEpochOneConfig();
    var store = try fuluAnchorStore(&config);
    defer store.deinit();

    try testing.expect(store.shouldBuildOnFull(pendingOf(&store, 1), preset.SLOTS_PER_EPOCH));
}

test "isPayloadInclusionListSatisfied holds before Heze once the payload is delivered" {
    const config = gloasAtEpochOneConfig();
    var store = try fuluAnchorStore(&config);
    defer store.deinit();
    const slot = preset.SLOTS_PER_EPOCH;
    try store.onTick(store.slotStartMs(slot));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = slot, .fork = .gloas, .bid_parent = 1 }));
    const block = store.blockIndex(tagRoot(0x20)).?;

    try testing.expect(!store.isPayloadInclusionListSatisfied(block));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try testing.expect(store.isPayloadInclusionListSatisfied(block));
}

/// A Fulu anchor and the first Gloas block 0x20 on it, with the clock two slots later.
fn forkBoundaryStore(config: *const BeaconConfig) !Store {
    var store = try fuluAnchorStore(config);
    errdefer store.deinit();
    const slot = preset.SLOTS_PER_EPOCH;
    try store.onTick(store.slotStartMs(slot + 2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = slot, .fork = .gloas, .bid_parent = 1 }));
    return store;
}

test "onAttestation counts a Gloas payload vote for a pre-Gloas block on its pending node" {
    const config = gloasAtEpochOneConfig();
    var store = try forkBoundaryStore(&config);
    defer store.deinit();

    var voter = [_]u64{0};
    var vote = indexedAttestation(&voter, preset.SLOTS_PER_EPOCH, tagRoot(1), .{ .epoch = 1, .root = tagRoot(1) });
    vote.data.index = 1;
    try store.onAttestation(.{ .electra = &vote }, false);
    try testing.expectEqual(pendingOf(&store, 1), head_mod.supportedNode(&store, store.latestMessage(0).?));
}

test "onAttestation rejects a payload vote for a Gloas block before its payload is delivered" {
    const config = gloasAtEpochOneConfig();
    var store = try forkBoundaryStore(&config);
    defer store.deinit();

    var voter = [_]u64{1};
    var vote = indexedAttestation(&voter, preset.SLOTS_PER_EPOCH + 1, tagRoot(0x20), .{ .epoch = 1, .root = tagRoot(0x20) });
    vote.data.index = 1;
    try testing.expectError(error.AttestationPayloadNotVerified, store.onAttestation(.{ .electra = &vote }, false));
}

test "onAttestation accepts a payload vote for a Gloas block once its payload is delivered" {
    const config = gloasAtEpochOneConfig();
    var store = try forkBoundaryStore(&config);
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);

    var voter = [_]u64{1};
    var vote = indexedAttestation(&voter, preset.SLOTS_PER_EPOCH + 1, tagRoot(0x20), .{ .epoch = 1, .root = tagRoot(0x20) });
    vote.data.index = 1;
    try store.onAttestation(.{ .electra = &vote }, false);
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, store.latestMessage(1).?.block);
}

/// 0x20 and 0x30 in a line on the pre-merge anchor, both invalidated through the merge block.
fn invalidatedThroughMergeStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    _ = try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), ZERO, .child_payload);
    return store;
}

test "onPayloadInvalid with a zero latest valid hash invalidates down through the merge block" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try testing.expectEqual(pendingOf(&store, 0x30), try store.getHead());

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x30), tagHash(0x30), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
    const heads = try store.viableHeads(testing.allocator);
    defer testing.allocator.free(heads);
    try testing.expectEqual(@as(usize, 1), heads.len);
    try testing.expectEqual(tagRoot(1), heads[0].root);
}

test "getHead fails when the justified block stands on an invalidated payload" {
    var store = try invalidatedThroughMergeStore();
    defer store.deinit();
    store.justified_checkpoint.root = tagRoot(0x20);
    store.head_cache.dirty = true;

    try testing.expectError(error.InvalidJustifiedPayload, store.getHead());
}

test "onBlockSummary rejects a block on an invalidated payload before the head fails" {
    var store = try invalidatedThroughMergeStore();
    defer store.deinit();
    store.justified_checkpoint.root = tagRoot(0x20);
    store.head_cache.dirty = true;

    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = 3 })));
}

/// 0x20 extends the anchor's payload (full link); 0x21 extends the anchor's payload too,
/// hanging off 0x20's empty node, so 0x20's own payload is not below it.
fn emptyLinkStore(config: *const BeaconConfig) !Store {
    var store = try gloasAnchorStore(config);
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x21), .syncing, null);
    return store;
}

test "executionStatus of a block on a Gloas empty link skips the parent's own payload" {
    const config = gloasConfig();
    var store = try emptyLinkStore(&config);
    defer store.deinit();

    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x21)));
    try testing.expect(!try store.isOptimistic(pendingOf(&store, 0x21)));
}

test "onPayloadInvalid on a payload over a Gloas empty link leaves the parent's own payload alone" {
    const config = gloasConfig();
    var store = try emptyLinkStore(&config);
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), tagHash(1), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
}

test "onBlockSummary rejects a Gloas block building on an invalidated payload" {
    const config = gloasConfig();
    var store = try emptyLinkStore(&config);
    defer store.deinit();
    _ = try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), tagHash(1), .child_payload);

    try testing.expectError(error.ParentPayloadInvalid, store.onBlockSummary(optimisticSummary(.{ .tag = 0x22, .parent = 0x21, .slot = 3, .fork = .gloas, .bid_parent = 0x21 })));
}

test "onPayloadValid on the parent's payload leaves an invalidated payload over an empty link invalid" {
    const config = gloasConfig();
    var store = try emptyLinkStore(&config);
    defer store.deinit();
    _ = try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), tagHash(1), .child_payload);

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x21)));
}

/// 0x20 with a syncing payload on the anchor, and 0x21 on 0x20's payload before its envelope.
fn awaitingEnvelopeStore(config: *const BeaconConfig) !Store {
    var store = try gloasAnchorStore(config);
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    return store;
}

test "onPayloadInvalid rejects a forkchoiceUpdated verdict for a Gloas block before its envelope" {
    const config = gloasConfig();
    var store = try awaitingEnvelopeStore(&config);
    defer store.deinit();

    // 0x21 has no full node before its envelope arrives.
    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), null, .from_block));
    try testing.expectError(error.UnknownBlock, store.onPayloadInvalid(tagRoot(0x21), tagHash(0x77), null, .from_block));
}

test "onExecutionPayloadEnvelope rejects a valid payload for a block on an invalidated payload" {
    const config = gloasConfig();
    var store = try awaitingEnvelopeStore(&config);
    defer store.deinit();
    // The envelope of 0x21 is rejected with a latest valid hash below its parent's payload.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), tagHash(1), .child_payload));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));

    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x21), .valid, null));
    const block = store.blockIndex(tagRoot(0x21)).?;
    try testing.expectEqual(.syncing, store.ownPayloadStatus(block));
    try testing.expect(!store.isPayloadVerified(block));
}

test "onPayloadInvalid starts a Gloas forkchoiceUpdated walk at the node its hash names" {
    const config = gloasConfig();
    var store = try awaitingEnvelopeStore(&config);
    defer store.deinit();

    // The bid's parent hash names 0x21's empty node, which stands on 0x20's payload.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x21)));
    try testing.expectEqual(.syncing, store.ownPayloadStatus(store.blockIndex(tagRoot(0x21)).?));
}

test "getHead keeps a Gloas justified block off FULL when its own payload is invalidated" {
    const config = gloasConfig();
    var store = try gloasAnchorStore(&config);
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    store.justified_checkpoint.root = tagRoot(0x20);

    // A Gloas justified block's own payload is not in the checkpoint.
    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    const head = try store.getHead();
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, head.block);
    try testing.expect(head.payload_status != .full);
}

test "getAncestor takes each Gloas link's payload status from the child" {
    const config = gloasConfig();
    var store = try gloasAnchorStore(&config);
    defer store.deinit();
    // 0x20 builds on the anchor's payload, 0x21 on 0x20 without 0x20's payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 1 }));

    try testing.expectEqual(emptyOf(&store, 0x20), store.getAncestor(pendingOf(&store, 0x21), 1));
    try testing.expectEqual(fullOf(&store, 1), store.getAncestor(pendingOf(&store, 0x21), 0));
}

const skipped_anchor_block_slot = 2 * preset.SLOTS_PER_EPOCH - 1;

/// The epoch 2 checkpoint state, whose latest block is from the slot before, and a
/// child of it imported in its own slot.
fn skippedSlotAnchorStore() !Store {
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = skipped_anchor_block_slot, .status = .pre_merge }), 2 * preset.SLOTS_PER_EPOCH, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(2 * preset.SLOTS_PER_EPOCH + 1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 2, .parent = 1, .slot = 2 * preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge }));
    return store;
}

test "getAncestor returns the anchor from its block's slot on and null before it" {
    var store = try skippedSlotAnchorStore();
    defer store.deinit();
    const child = pendingOf(&store, 2);

    try testing.expectEqual(pendingOf(&store, 1), store.getAncestor(child, skipped_anchor_block_slot));
    try testing.expectEqual(@as(?store_mod.ForkChoiceNode, null), store.getAncestor(child, skipped_anchor_block_slot - 1));
}

test "getCheckpointBlock returns the anchor for its state's epoch and null before it" {
    var store = try skippedSlotAnchorStore();
    defer store.deinit();
    const child = pendingOf(&store, 2);

    try testing.expectEqual(@as(?u32, 0), store.getCheckpointBlock(child.block, 2));
    try testing.expectEqual(@as(?u32, null), store.getCheckpointBlock(child.block, 1));
}

test "onBlockSummary boosts a timely block whose dependent roots are older than the store" {
    var store = try skippedSlotAnchorStore();
    defer store.deinit();

    // Both dependent roots are older than the store, a block every chain shares.
    try testing.expectEqualSlices(u8, &tagRoot(2), &store.proposer_boost_root);
}

test "onBlockSummary with a valid payload validates the payloads below it" {
    var store = try lineStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x32, .parent = 0x31, .slot = 4, .status = .valid }));

    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x32)));
    try testing.expectEqual(ExecutionStatus.pre_merge, try store.executionStatus(pendingOf(&store, 1)));
}

/// A Gloas anchor with a syncing payload and 0x20 on it with a valid payload.
fn validEnvelopeStore(config: *const BeaconConfig) !Store {
    var store = try Store.initFromSummary(testing.allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .syncing, null);
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid, null);
    return store;
}

test "onExecutionPayloadEnvelope with a valid payload validates the payloads below it" {
    const config = gloasConfig();
    var store = try validEnvelopeStore(&config);
    defer store.deinit();

    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
}

test "onExecutionPayloadEnvelope never downgrades a validated payload to syncing" {
    const config = gloasConfig();
    var store = try validEnvelopeStore(&config);
    defer store.deinit();

    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
}

fn gloasConfig() BeaconConfig {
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
fn bidOnlyStore(allocator: std.mem.Allocator, config: *const BeaconConfig) !Store {
    var store = try Store.initFromSummary(allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, null);
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing, null);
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
    try expectPayloadsConsistent(&store);
}

test "onPayloadInvalid invalidates a bid-only block standing on the invalidated payload" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    _ = store.onPayloadValid(tagHash(0x30));

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x40), tagHash(0x40), tagHash(1), .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(fullOf(&store, 0x40)));
    try testing.expectEqual(ExecutionStatus.invalid, try store.executionStatus(pendingOf(&store, 0x41)));
    try expectPayloadsConsistent(&store);
}

test "onPayloadValid validates a bid's payload despite an invalid payload below the bid" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x40), tagHash(0x40), tagHash(1), .from_block));
    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try expectPayloadsConsistent(&store);
}

test "onPayloadValid has no payload to validate for a hash only in a bid" {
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

    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x31), .syncing, null));
    try testing.expectError(error.PayloadInvalidToValid, store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid, null));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x31));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x31)).?));
    try expectPayloadsConsistent(&store);
}

/// 0x30 and 0x31 deliver the same payload on 0x20; 0x31 is imported with it valid.
fn sharedValidPayloadStore() !Store {
    var store = try preMergeAnchorStore();
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .payload = 0x30, .status = .valid }));
    return store;
}

test "onBlockSummary with a valid payload validates every block delivering it" {
    var store = try sharedValidPayloadStore();
    defer store.deinit();

    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
    try expectPayloadsConsistent(&store);
}

test "onBlockSummary with a valid child validates every block delivering the child's parent payload" {
    var store = try sharedValidPayloadStore();
    defer store.deinit();
    // A valid child of 0x40 validates 0x41, which delivers the same payload.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x20, .slot = 3 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x41, .parent = 0x20, .slot = 3, .payload = 0x40 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x50, .parent = 0x40, .slot = 4, .status = .valid }));

    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x41));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x41)));
    try expectPayloadsConsistent(&store);
}

test "onPayloadInvalid reports a contradiction when a rejected child payload's walk reaches a shared valid payload" {
    var store = try sharedValidPayloadStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x60, .parent = 0x30, .slot = 5 }));

    try testing.expectEqual(VerdictResult.contradiction, try store.onPayloadInvalid(tagRoot(0x60), tagHash(0x60), tagHash(0x20), .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x60));
    try expectPayloadsConsistent(&store);
}

test "onPayloadInvalid invalidates only the head's own payload when a forkchoiceUpdated walk reaches a shared valid payload" {
    var store = try sharedValidPayloadStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x60, .parent = 0x30, .slot = 5 }));

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x60), tagHash(0x60), tagHash(0x20), .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x60));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x31));
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope with a valid payload validates every block delivering it" {
    const config = gloasConfig();
    var store = try bidOnlyStore(testing.allocator, &config);
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20, .payload = 0x30 }));

    try store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid, null);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x31)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    // 0x41 only bids for the payload.
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x41));
    try expectPayloadsConsistent(&store);
}

test "onBlockSummary rejects a block delivering an invalidated payload" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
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

    try testing.expectError(error.PayloadParentMismatch, store.onExecutionPayloadEnvelope(tagRoot(0x41), .syncing, null));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x41)).?));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x41));
    try expectPayloadsConsistent(&store);
}

test "onExecutionPayloadEnvelope rejects an envelope for a pre-Gloas block" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));

    try testing.expectError(error.PreGloasBlock, store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid, null));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x20));
    try testing.expect(!store.isPayloadVerified(store.blockIndex(tagRoot(0x20)).?));
}

/// An anchor with a syncing payload, pruned away below 0x20 so its status becomes the root's base status.
fn prunedSyncingAnchorStore() !Store {
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0 }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(8));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    store.finalized_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 1), try store.prune());
    return store;
}

test "prune keeps a dropped anchor's syncing payload as the root's base status" {
    var store = try prunedSyncingAnchorStore();
    defer store.deinit();

    try testing.expectEqual(ExecutionStatus.syncing, store.root_base_status);
}

test "onPayloadValid stops at a pre-merge block and leaves the root's base status" {
    var store = try prunedSyncingAnchorStore();
    defer store.deinit();
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = preset.SLOTS_PER_EPOCH + 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = preset.SLOTS_PER_EPOCH + 2 }));

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(0x40)));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x40));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, store.root_base_status);
}

/// A Gloas anchor whose bid builds on payload 5, before the engine judges it.
fn gloasBidAnchorStore(config: *const BeaconConfig) !Store {
    return Store.initFromSummary(testing.allocator, config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas, .bid_parent = 5 }), 0, Provider.stateProvider());
}

test "onPayloadValid validates the payload a Gloas anchor stands on by its bid's parent hash" {
    const config = gloasConfig();
    var store = try gloasBidAnchorStore(&config);
    defer store.deinit();
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(emptyOf(&store, 1)));

    try testing.expectEqual(VerdictResult.applied, store.onPayloadValid(tagHash(5)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(emptyOf(&store, 1)));
}

test "onPayloadValid reports unknown_lvh for a hash a Gloas anchor does not stand on" {
    const config = gloasConfig();
    var store = try gloasBidAnchorStore(&config);
    defer store.deinit();

    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(6)));
}

test "onPayloadValid reports unknown_lvh for a Gloas anchor's parent payload once it is validated" {
    const config = gloasConfig();
    var store = try gloasBidAnchorStore(&config);
    defer store.deinit();
    _ = store.onPayloadValid(tagHash(5));

    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(5)));
}

test "onExecutionPayloadEnvelope with a valid payload validates a Gloas anchor's empty node" {
    const config = gloasConfig();
    var store = try gloasBidAnchorStore(&config);
    defer store.deinit();

    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, null);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(emptyOf(&store, 1)));
}

/// `bidOnlyStore` finalized at 0x20, which drops the anchor and the 0x40 branch.
fn prunedBidOnlyStore(config: *const BeaconConfig) !Store {
    var store = try bidOnlyStore(testing.allocator, config);
    errdefer store.deinit();
    try testing.expectEqual(@as(usize, 4), store.payloads.len);
    store.finalized_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 3), try store.prune());
    return store;
}

test "prune drops the payloads no kept block delivers" {
    const config = gloasConfig();
    var store = try prunedBidOnlyStore(&config);
    defer store.deinit();

    try testing.expectEqual(@as(usize, 2), store.payloads.len);
    try expectPayloadsConsistent(&store);
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(1)));
    try testing.expectEqual(VerdictResult.unknown_lvh, store.onPayloadValid(tagHash(0x40)));
}

test "prune makes a kept payload stand on the store's base" {
    const config = gloasConfig();
    var store = try prunedBidOnlyStore(&config);
    defer store.deinit();

    // 0x20's payload now stands on the dropped anchor's, the store's base.
    try store.onTick(store.slotStartMs(preset.SLOTS_PER_EPOCH + 1));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x20, .slot = preset.SLOTS_PER_EPOCH + 1, .fork = .gloas, .bid_parent = 0x20, .payload = 0x30 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x31), .valid, null);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(@as(usize, 2), store.payloads.len);
    try expectPayloadsConsistent(&store);
}

test "onBlockSummary rejects a block delivering a payload on another parent payload" {
    var store = try preMergeAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x21, .parent = 1, .slot = 1 }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2 }));

    try testing.expectError(error.PayloadParentMismatch, store.onBlockSummary(optimisticSummary(.{ .tag = 0x31, .parent = 0x21, .slot = 2, .payload = 0x30 })));
    try testing.expect(!store.hasBlock(tagRoot(0x31)));
}

/// 0x20 and 0x40 deliver payloads under a zero hash; 0x30 builds on 0x20's.
fn zeroHashStore(config: *const BeaconConfig) !Store {
    var store = try gloasAnchorStore(config);
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .status = .pre_merge }));
    return store;
}

test "onExecutionPayloadEnvelope validates a payload under a zero hash only for the block delivering it" {
    const config = gloasConfig();
    var store = try zeroHashStore(&config);
    defer store.deinit();
    try testing.expect(store.isPayloadVerified(store.blockIndex(tagRoot(0x20)).?));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(fullOf(&store, 0x20)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));

    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .valid, null);
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x20));
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(fullOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));
}

test "onPayloadInvalid invalidates one payload under a zero hash and leaves the others" {
    const config = gloasConfig();
    var store = try zeroHashStore(&config);
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .valid, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x41, .parent = 0x40, .slot = 2, .fork = .gloas, .status = .pre_merge }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x41), .syncing, null);

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x41), ZERO, null, .from_block));
    try testing.expectEqual(ExecutionStatus.invalid, ownStatus(&store, 0x41));
    try testing.expectEqual(ExecutionStatus.syncing, ownStatus(&store, 0x40));
    try testing.expectEqual(ExecutionStatus.valid, ownStatus(&store, 0x30));
    try expectPayloadsConsistent(&store);
}

const queued_target: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) };

/// Siblings 0x20 and 0x30 at slot 1, with the clock at slot 2. Blocks from a past slot get
/// no proposer boost, so ties break on the higher root, 0x30.
fn queuedVotesStore() !Store {
    var store = try Store.initFromSummary(testing.allocator, &@import("config").mainnet.config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .status = .pre_merge }), 0, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .status = .pre_merge }));
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 1, .slot = 1, .status = .pre_merge }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, (try store.getHead()).block);
    return store;
}

test "onAttestation queues a vote for the current slot without counting it" {
    var store = try queuedVotesStore();
    defer store.deinit();

    var voter = [_]u64{0};
    var vote = indexedAttestation(&voter, 2, tagRoot(0x20), queued_target);
    try store.onAttestation(.{ .electra = &vote }, false);
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(0));
    try testing.expectEqual(@as(usize, 1), store.queuedVoteCount());
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, (try store.getHead()).block);
}

test "onTick applies a queued vote once its slot is past" {
    var store = try queuedVotesStore();
    defer store.deinit();
    var voter = [_]u64{0};
    var vote = indexedAttestation(&voter, 2, tagRoot(0x20), queued_target);
    try store.onAttestation(.{ .electra = &vote }, false);

    try store.onTick(store.slotStartMs(3));
    const low = store.blockIndex(tagRoot(0x20)).?;
    try testing.expectEqual(@as(usize, 0), store.queuedVoteCount());
    try testing.expectEqual(low, store.latestMessage(0).?.block);
    try testing.expectEqual(low, (try store.getHead()).block);
}

test "onAttestation keeps the first queued vote of a slot" {
    var store = try queuedVotesStore();
    defer store.deinit();
    var voter = [_]u64{0};
    var first = indexedAttestation(&voter, 2, tagRoot(0x20), queued_target);
    try store.onAttestation(.{ .electra = &first }, false);

    var second = indexedAttestation(&voter, 2, tagRoot(0x30), queued_target);
    try store.onAttestation(.{ .electra = &second }, false);
    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, store.latestMessage(0).?.block);
}

test "onTick skips the queued vote of a validator slashed after queueing" {
    var store = try queuedVotesStore();
    defer store.deinit();
    var voter = [_]u64{1};
    var vote = indexedAttestation(&voter, 2, tagRoot(0x30), queued_target);
    try store.onAttestation(.{ .electra = &vote }, false);

    try store.equivocating_indices.resize(testing.allocator, 2, false);
    store.equivocating_indices.set(1);
    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(1));
}

test "onTick holds a vote for the next slot while applying the current slot's votes" {
    var store = try queuedVotesStore();
    defer store.deinit();
    // Validator 2 is first in the queue with a vote for the next slot.
    var next_voter = [_]u64{2};
    var next_slot = indexedAttestation(&next_voter, 3, tagRoot(0x30), queued_target);
    try store.onAttestation(.{ .electra = &next_slot }, false);
    // Validator 200's index grows the per-validator arrays while validator 2 is queued.
    var current_voter = [_]u64{200};
    var current_slot = indexedAttestation(&current_voter, 2, tagRoot(0x20), queued_target);
    try store.onAttestation(.{ .electra = &current_slot }, false);
    try testing.expectEqual(@as(usize, 2), store.queuedVoteCount());

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(@as(?store_mod.LatestMessage, null), store.latestMessage(2));
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, store.latestMessage(200).?.block);
    try testing.expectEqual(@as(usize, 1), store.queuedVoteCount());
    try store.onTick(store.slotStartMs(4));
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, store.latestMessage(2).?.block);
}

test "onTick applies a queued vote for a block pruned before the drain as a slot-only message" {
    var store = try queuedVotesStore();
    defer store.deinit();
    var voter = [_]u64{3};
    var vote = indexedAttestation(&voter, 2, tagRoot(0x20), queued_target);
    try store.onAttestation(.{ .electra = &vote }, false);
    store.finalized_checkpoint = .{ .epoch = 0, .root = tagRoot(0x30) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune());

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(NO_BLOCK, store.latestMessage(3).?.block);
    try testing.expectEqual(@as(u64, 2), store.latestMessage(3).?.slot);
}

test "getHead returns the justified EMPTY node when nothing under a Gloas justified block is viable" {
    const config = gloasConfig();
    var store = try Store.initFromSummary(testing.allocator, &config, 0, optimisticSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .gloas }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, null);
    try store.onTick(store.slotStartMs(3 * preset.SLOTS_PER_EPOCH));
    // 0x30 hangs off 0x20's FULL node, so 0x20 has a FULL child and a childless EMPTY node.
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .valid, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x30)).?, (try store.getHead()).block);

    // Justified at epoch 1, while every block's voting source is the genesis checkpoint,
    // too old for the current epoch 3: no leaf under 0x20 is viable.
    store.justified_checkpoint = .{ .epoch = 1, .root = tagRoot(0x20) };
    store.head_cache.dirty = true;
    try testing.expectEqual(emptyOf(&store, 0x20), try store.getHead());
}

/// 0x20 and 0x30 extend the previous payload (full links) with syncing payloads; 0x40 hangs
/// off 0x30's empty node, so it stands on 0x20's syncing payload. Finalizing 0x30 drops
/// the anchor and 0x20.
fn prunedSyncingAncestorsStore(config: *const BeaconConfig) !Store {
    var store = try gloasAnchorStore(config);
    errdefer store.deinit();
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x20, .parent = 1, .slot = 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x20), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x30, .parent = 0x20, .slot = 2, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x30), .syncing, null);
    try store.onBlockSummary(optimisticSummary(.{ .tag = 0x40, .parent = 0x30, .slot = 3, .fork = .gloas, .bid_parent = 0x20 }));
    try store.onExecutionPayloadEnvelope(tagRoot(0x40), .syncing, null);
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
    store.finalized_checkpoint = .{ .epoch = 0, .root = tagRoot(0x30) };
    store.justified_checkpoint = store.finalized_checkpoint;
    try testing.expectEqual(@as(usize, 2), try store.prune());
    return store;
}

test "prune keeps the syncing status a Gloas root inherited from dropped ancestors" {
    const config = gloasConfig();
    var store = try prunedSyncingAncestorsStore(&config);
    defer store.deinit();

    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x30)));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 0x40)));
    try testing.expect(try store.isOptimistic(pendingOf(&store, 0x40)));
}

test "onPayloadValid validates the payloads of dropped ancestors below a kept block" {
    const config = gloasConfig();
    var store = try prunedSyncingAncestorsStore(&config);
    defer store.deinit();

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

/// A pre-merge unfinalized anchor on `unfinalized_ancestors`.
fn unfinalizedAnchorStore() !Store {
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    return Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
}

/// `unfinalizedAnchorStore` with 0x20 on the anchor and its sibling 0x21 on 0x0b, where
/// three votes make 0x21 the head.
fn reorgedUnfinalizedAnchorStore() !Store {
    var store = try unfinalizedAnchorStore();
    errdefer store.deinit();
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
    return store;
}

test "initFromUnfinalizedSummary keeps the state's checkpoints and the anchor's ancestors" {
    var store = try unfinalizedAnchorStore();
    defer store.deinit();

    try testing.expectEqual(@as(usize, 4), store.blockCount());
    try testing.expectEqual(unfinalized_justified, store.justified_checkpoint);
    try testing.expectEqual(unfinalized_finalized, store.finalized_checkpoint);
    try testing.expectEqual(unfinalized_anchor_slot, store.currentSlot());
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
    try testing.expectEqual(@as(usize, 0), try store.prune());
}

test "getHead reorgs away from an unfinalized anchor once a sibling has the votes" {
    var store = try reorgedUnfinalizedAnchorStore();
    defer store.deinit();

    try testing.expectEqual(pendingOf(&store, 0x21), try store.getHead());
}

test "prune drops an unfinalized anchor's ancestors once finality moves past them" {
    var store = try reorgedUnfinalizedAnchorStore();
    defer store.deinit();
    var finalizing = unfinalizedSummary(.{ .tag = 0x22, .parent = 0x21, .slot = unfinalized_anchor_slot + 2, .status = .pre_merge });
    finalizing.justified_checkpoint = .{ .epoch = 3, .root = tagRoot(0x21) };
    finalizing.finalized_checkpoint = unfinalized_justified;
    finalizing.unrealized_justified_checkpoint = finalizing.justified_checkpoint;
    finalizing.unrealized_finalized_checkpoint = finalizing.finalized_checkpoint;
    try store.onBlockSummary(finalizing);
    try testing.expectEqual(unfinalized_justified, store.finalized_checkpoint);

    try testing.expectEqual(@as(usize, 1), try store.prune());
    try testing.expectEqual(@as(?store_mod.BlockIndex, 0), store.blockIndex(unfinalized_justified.root));
    try testing.expectEqual(pendingOf(&store, 0x22), try store.getHead());
}

const anchor_epoch_checkpoint: Checkpoint = .{ .epoch = 3, .root = tagRoot(0x0c) };

/// An unfinalized anchor whose ancestors include the checkpoint block of its own epoch, and
/// 0x20 on it carrying that checkpoint as justified.
fn anchorEpochJustifiedStore() !Store {
    const ancestors = [_]store_mod.AnchorAncestor{
        unfinalized_ancestors[0],
        unfinalized_ancestors[1],
        .{ .root = anchor_epoch_checkpoint.root, .slot = 3 * preset.SLOTS_PER_EPOCH },
        unfinalized_ancestors[2],
    };
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    var store = try Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, &ancestors, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    var justifying = unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .status = .pre_merge });
    justifying.justified_checkpoint = anchor_epoch_checkpoint;
    justifying.unrealized_justified_checkpoint = anchor_epoch_checkpoint;
    try store.onBlockSummary(justifying);
    return store;
}

test "onBlockSummary justifies the checkpoint block of an unfinalized anchor's epoch" {
    var store = try anchorEpochJustifiedStore();
    defer store.deinit();

    try testing.expectEqual(anchor_epoch_checkpoint, store.justified_checkpoint);
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
}

test "onAttestationData accepts a vote targeting the checkpoint block of an unfinalized anchor's epoch" {
    var store = try anchorEpochJustifiedStore();
    defer store.deinit();

    var voters = [_]u64{ 0, 1, 2 };
    const data: ct.phase0.AttestationData.Type = .{
        .slot = unfinalized_anchor_slot + 1,
        .index = 0,
        .beacon_block_root = tagRoot(0x20),
        .source = unfinalized_justified,
        .target = anchor_epoch_checkpoint,
    };
    try store.onAttestationData(&data, &voters, false);
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, store.latestMessage(0).?.block);
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
}

fn initUnfinalizedWithAncestors(ancestors: []const store_mod.AnchorAncestor) !Store {
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    return Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, ancestors, Provider.stateProvider());
}

test "initFromUnfinalizedSummary rejects ancestors missing a checkpoint block" {
    try testing.expectError(error.AnchorCheckpointNotAncestor, initUnfinalizedWithAncestors(unfinalized_ancestors[0..1]));
    try testing.expectError(error.AnchorCheckpointNotAncestor, initUnfinalizedWithAncestors(unfinalized_ancestors[1..]));
}

test "initFromUnfinalizedSummary rejects a zero ancestor root" {
    var ancestors = unfinalized_ancestors;
    ancestors[2].root = ZERO;
    try testing.expectError(error.InvalidAnchorAncestor, initUnfinalizedWithAncestors(&ancestors));
}

test "initFromUnfinalizedSummary rejects a repeated ancestor root" {
    var ancestors = unfinalized_ancestors;
    ancestors[2].root = ancestors[1].root;
    try testing.expectError(error.InvalidAnchorAncestor, initUnfinalizedWithAncestors(&ancestors));
}

test "initFromUnfinalizedSummary rejects ancestors whose slots do not increase" {
    var ancestors = unfinalized_ancestors;
    ancestors[2].slot = ancestors[1].slot;
    try testing.expectError(error.InvalidAnchorAncestor, initUnfinalizedWithAncestors(&ancestors));
}

test "initFromUnfinalizedSummary rejects an ancestor at the anchor's slot" {
    var ancestors = unfinalized_ancestors;
    ancestors[2].slot = unfinalized_anchor_slot;
    try testing.expectError(error.InvalidAnchorAncestor, initUnfinalizedWithAncestors(&ancestors));
}

test "initFromUnfinalizedSummary rejects too many ancestors" {
    const too_many = unfinalized_ancestors ++ unfinalized_ancestors ++ unfinalized_ancestors;
    try testing.expectError(error.TooManyAnchorAncestors, initUnfinalizedWithAncestors(&too_many));
}

test "initFromUnfinalizedSummary rejects an unrealized justified checkpoint that differs from the realized one" {
    var anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    anchor.unrealized_justified_checkpoint = .{ .epoch = 3, .root = tagRoot(0x0b) };
    try testing.expectError(error.AnchorUnrealizedCheckpointMismatch, Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider()));
}

test "initFromUnfinalizedSummary rejects an unrealized finalized checkpoint that differs from the realized one" {
    var anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .status = .pre_merge });
    anchor.unrealized_finalized_checkpoint = unfinalized_justified;
    try testing.expectError(error.AnchorUnrealizedCheckpointMismatch, Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider()));
}

fn unfinalizedGloasAnchorStore(config: *const BeaconConfig) !Store {
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot, .fork = .gloas, .bid_parent = 0x0b });
    return Store.initFromUnfinalizedSummary(testing.allocator, config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
}

test "initFromUnfinalizedSummary hangs a Gloas anchor from its ancestors' empty nodes" {
    const config = gloasConfig();
    var store = try unfinalizedGloasAnchorStore(&config);
    defer store.deinit();

    try testing.expectEqual(emptyOf(&store, 0x0b), store.getAncestor(pendingOf(&store, 1), unfinalized_anchor_slot - 1));
    try testing.expectEqual(store.blockIndex(tagRoot(1)).?, (try store.getHead()).block);
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
}

test "onBlockSummary builds on the validated payload of an unfinalized Gloas anchor" {
    const config = gloasConfig();
    var store = try unfinalizedGloasAnchorStore(&config);
    defer store.deinit();

    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 1));
    try store.onExecutionPayloadEnvelope(tagRoot(1), .valid, null);
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1, .fork = .gloas, .bid_parent = 1 }));
    try testing.expectEqual(store.blockIndex(tagRoot(0x20)).?, (try store.getHead()).block);
    try testing.expectEqual(ExecutionStatus.valid, try store.executionStatus(pendingOf(&store, 0x20)));
}

/// An unfinalized anchor with a syncing payload.
fn unfinalizedSyncingAnchorStore() !Store {
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot });
    var store = try Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, anchor.slot, &unfinalized_ancestors, Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(unfinalized_anchor_slot + 2));
    return store;
}

test "onPayloadInvalid does not walk a zero latest valid hash into an unfinalized anchor's ancestors" {
    var store = try unfinalizedSyncingAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1 }));

    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), ZERO, .child_payload));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(pendingOf(&store, 0x20), try store.getHead());
}

test "onPayloadInvalid keeps the zero latest valid hash cut-off at the ancestors after a prune" {
    var store = try unfinalizedSyncingAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1 }));
    var finalizing = unfinalizedSummary(.{ .tag = 0x21, .parent = 0x20, .slot = unfinalized_anchor_slot + 2 });
    finalizing.finalized_checkpoint = unfinalized_justified;
    finalizing.unrealized_finalized_checkpoint = unfinalized_justified;
    try store.onBlockSummary(finalizing);
    try testing.expectEqual(@as(usize, 1), try store.prune());

    try testing.expectEqual(VerdictResult.unusable_lvh, try store.onPayloadInvalid(tagRoot(0x21), tagHash(0x21), ZERO, .child_payload));
    try testing.expectEqual(pendingOf(&store, 0x21), try store.getHead());
}

test "onPayloadInvalid does not invalidate an unfinalized anchor's own payload" {
    var store = try unfinalizedSyncingAnchorStore();
    defer store.deinit();

    try testing.expectEqual(VerdictResult.nothing_to_invalidate, try store.onPayloadInvalid(tagRoot(1), tagHash(1), null, .from_block));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
}

test "onPayloadInvalid invalidates a descendant of an unfinalized anchor and the head falls back to the anchor" {
    var store = try unfinalizedSyncingAnchorStore();
    defer store.deinit();
    try store.onBlockSummary(unfinalizedSummary(.{ .tag = 0x20, .parent = 1, .slot = unfinalized_anchor_slot + 1 }));

    try testing.expectEqual(VerdictResult.applied, try store.onPayloadInvalid(tagRoot(0x20), tagHash(0x20), null, .from_block));
    try testing.expectEqual(ExecutionStatus.syncing, try store.executionStatus(pendingOf(&store, 1)));
    try testing.expectEqual(pendingOf(&store, 1), try store.getHead());
}

test "initFromUnfinalizedSummary starts the clock at the state's slot with the anchor at its block's slot" {
    const anchor = unfinalizedSummary(.{ .tag = 1, .parent = 0x0b, .slot = unfinalized_anchor_slot });
    var store = try Store.initFromUnfinalizedSummary(testing.allocator, &@import("config").mainnet.config, 0, anchor, unfinalized_anchor_slot + 2, &unfinalized_ancestors, Provider.stateProvider());
    defer store.deinit();

    try testing.expectEqual(unfinalized_anchor_slot + 2, store.currentSlot());
    // The state's empty slots after the anchor still have the anchor as their ancestor.
    try testing.expectEqual(pendingOf(&store, 1), store.getAncestor(pendingOf(&store, 1), unfinalized_anchor_slot + 1));
}
