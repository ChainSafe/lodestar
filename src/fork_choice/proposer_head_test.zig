const std = @import("std");
const testing = std.testing;
const config_mod = @import("config");
const BeaconConfig = config_mod.BeaconConfig;
const ForkSeq = config_mod.ForkSeq;
const preset = @import("preset").preset;
const state_transition = @import("state_transition");
const computeEpochAtSlot = state_transition.computeEpochAtSlot;
const store_mod = @import("store.zig");
const Store = store_mod.Store;
const BlockSummary = store_mod.BlockSummary;
const Checkpoint = store_mod.Checkpoint;
const AttestationData = store_mod.AttestationData;
const JustifiedBalances = store_mod.JustifiedBalances;
const StateProvider = store_mod.StateProvider;
const ForkChoiceNode = store_mod.ForkChoiceNode;
const Root = store_mod.Root;
const Slot = store_mod.Slot;
const ValidatorIndex = store_mod.ValidatorIndex;
const proposer_head = @import("proposer_head.zig");

// 10 validators per slot committee: head threshold (20%) = 2 validators, parent threshold (160%) = 16 validators.
const validators_per_slot = 10;
const validator_count = preset.SLOTS_PER_EPOCH * validators_per_slot;
const balance_increment: u16 = 32;

const TestProvider = struct {
    committee: []const ValidatorIndex = &.{},

    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: Checkpoint) anyerror!JustifiedBalances {
        const increments = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(increments);
        @memset(increments, balance_increment);
        var active = try std.bit_set.Dynamic.initFull(allocator, validator_count);
        errdefer active.deinit(allocator);
        return .{ .effective_balance_increments = increments, .active_unslashed = active };
    }

    fn slotCommitteeMembers(
        ctx: *anyopaque,
        allocator: std.mem.Allocator,
        _: Root,
        _: Slot,
        out: *std.ArrayList(ValidatorIndex),
    ) anyerror!void {
        const self: *TestProvider = @ptrCast(@alignCast(ctx));
        try out.appendSlice(allocator, self.committee);
    }

    const vtable: StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
    };

    fn stateProvider(self: *TestProvider) StateProvider {
        return .{ .ctx = self, .vtable = &vtable };
    }
};

fn tagRoot(tag: u8) Root {
    var root: Root = @splat(0);
    root[0] = tag;
    return root;
}

fn gloasConfig() BeaconConfig {
    const chain = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = 0,
    });
    return BeaconConfig.init(chain, config_mod.mainnet.genesis_validators_root);
}

fn fuluConfig() BeaconConfig {
    const chain = config_mod.mainnet.chain_config.merge(.{
        .ALTAIR_FORK_EPOCH = 0,
        .BELLATRIX_FORK_EPOCH = 0,
        .CAPELLA_FORK_EPOCH = 0,
        .DENEB_FORK_EPOCH = 0,
        .ELECTRA_FORK_EPOCH = 0,
        .FULU_FORK_EPOCH = 0,
        .GLOAS_FORK_EPOCH = std.math.maxInt(u64),
    });
    return BeaconConfig.init(chain, config_mod.mainnet.genesis_validators_root);
}

fn makeSummary(opts: struct {
    tag: u8,
    parent: u8,
    slot: Slot,
    fork: ForkSeq = .gloas,
    proposer: ValidatorIndex = 0,
    arrival_ms: ?u64 = 0,
    justified: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) },
    finalized: Checkpoint = .{ .epoch = 0, .root = tagRoot(1) },
    unrealized_justified: ?Checkpoint = null,
    unrealized_finalized: ?Checkpoint = null,
    bid_parent: u8 = 1,
}) BlockSummary {
    const is_gloas = opts.fork.gte(.gloas);
    return .{
        .root = tagRoot(opts.tag),
        .parent_root = if (opts.parent == 0) @splat(0) else tagRoot(opts.parent),
        .slot = opts.slot,
        .proposer_index = opts.proposer,
        .state_root = tagRoot(opts.tag +% 0x80),
        .fork = opts.fork,
        .justified_checkpoint = opts.justified,
        .finalized_checkpoint = opts.finalized,
        .unrealized_justified_checkpoint = opts.unrealized_justified orelse opts.justified,
        .unrealized_finalized_checkpoint = opts.unrealized_finalized orelse opts.finalized,
        .payload_block_hash = tagRoot(opts.tag +% 0x40),
        .bid_parent_block_hash = if (is_gloas) tagRoot(opts.bid_parent +% 0x40) else @splat(0),
        .execution_status = if (is_gloas) .syncing else .valid,
        .arrival_ms_into_slot = opts.arrival_ms,
    };
}

fn range(buf: []ValidatorIndex, start: ValidatorIndex, count: usize) []const ValidatorIndex {
    for (0..count) |i| buf[i] = start + i;
    return buf[0..count];
}

fn vote(store: *Store, slot: Slot, block_tag: u8, target_root: Root, indices: []const ValidatorIndex) !void {
    const data: AttestationData = .{
        .slot = slot,
        .index = 0,
        .beacon_block_root = tagRoot(block_tag),
        .source = .{ .epoch = 0, .root = target_root },
        .target = .{ .epoch = computeEpochAtSlot(slot), .root = target_root },
    };
    try store.onAttestationData(&data, indices, false);
}

fn initGloasChain(cfg: *const BeaconConfig, provider: *TestProvider, head_arrival_ms: u64) !struct {
    store: Store,
    parent: ForkChoiceNode,
    head: ForkChoiceNode,
} {
    const anchor = makeSummary(.{ .tag = 1, .parent = 0, .slot = 0, .bid_parent = 0 });
    var store = try Store.initFromSummary(testing.allocator, cfg, 0, anchor, 0, provider.stateProvider());
    errdefer store.deinit();

    // Parent at slot 1 (timely, empty payload chain)
    try store.onTick(store.slotStartMs(1));
    try store.onBlockSummary(makeSummary(.{ .tag = 2, .parent = 1, .slot = 1, .proposer = 1, .arrival_ms = 0, .bid_parent = 0 }));

    // Head at slot 2 extending parent's EMPTY node (bid_parent != parent's bid_block_hash)
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(makeSummary(.{ .tag = 3, .parent = 2, .slot = 2, .proposer = 2, .arrival_ms = head_arrival_ms, .bid_parent = 0 }));

    const parent_idx = store.blockIndex(tagRoot(2)).?;
    const head_idx = store.blockIndex(tagRoot(3)).?;
    return .{
        .store = store,
        .parent = .{ .block = parent_idx, .payload_status = .empty },
        .head = .{ .block = head_idx, .payload_status = .empty },
    };
}

test "predict keeps a late head that already has >= 20% queued votes and leaves store untouched" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 17 validators voted for parent in slot 1 (applied after slot 2 tick) -> parent is > 160%.
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 17));
    // 2 validators vote for head in slot 2 (queued) -> head reaches 20% (not weak).
    try vote(store, 2, 3, tagRoot(1), range(&buf, 20, 2));

    const time_before = store.time_ms;
    const queued_before = store.queuedVoteCount();
    const boost_before = store.proposer_boost_root;
    const head_before = try store.getHead();
    const latest_v20_before = store.latestMessage(20);

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .head_not_weak }, decision);

    // Strictly read-only: clock, queue, latest votes, head, and proposer boost are unchanged.
    try testing.expectEqual(time_before, store.time_ms);
    try testing.expectEqual(queued_before, store.queuedVoteCount());
    try testing.expectEqualSlices(u8, &boost_before, &store.proposer_boost_root);
    try testing.expectEqual(head_before, try store.getHead());
    try testing.expectEqual(latest_v20_before, store.latestMessage(20));

    // Parity with real get_proposer_head at slot 3.
    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict reorgs a late weak head when projected parent weight exceeds 160%" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 10 applied votes for parent in slot 1 + 7 queued votes for parent in slot 2 = 17 (> 160%).
    // 1 queued vote for head (< 20%) -> weak.
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 10));
    try vote(store, 2, 2, tagRoot(1), range(&buf, 10, 7));
    try vote(store, 2, 3, tagRoot(1), range(&buf, 20, 1));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .reorg = setup.parent }, decision);

    // Parity with real get_proposer_head at slot 3.
    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict keeps a late weak head when projected parent weight is <= 160%" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // Exactly 16 validators (= 160%, not strictly > 160%).
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 10));
    try vote(store, 2, 2, tagRoot(1), range(&buf, 10, 6));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .parent_not_strong }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict subtracts displaced applied votes so revoting does not double-count" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 10 validators vote for parent in slot 1 (applied) AND revote for parent in slot 2 (queued).
    // Without subtracting displaced applied votes, parent would look like 20 (> 160%) instead of 10 (<= 160%).
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 10));
    try vote(store, 2, 2, tagRoot(1), range(&buf, 0, 10));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .parent_not_strong }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict subtracts displaced applied vote when validator switches outside parent subtree" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 17 validators vote for parent in slot 1 (> 160%), then validator 0 switches to anchor in slot 2.
    // Projected parent weight drops from 17 to 16 (<= 160%).
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 17));
    try vote(store, 2, 1, tagRoot(1), range(&buf, 0, 1));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .parent_not_strong }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict counts queued votes on a sibling child of parent toward parent weight only" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    // Sibling block at slot 2 extending parent (different proposer so not proposer equivocation).
    try store.onBlockSummary(makeSummary(.{ .tag = 4, .parent = 2, .slot = 2, .proposer = 9, .arrival_ms = late_ms, .bid_parent = 0 }));

    var buf: [32]ValidatorIndex = undefined;
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 10));
    try vote(store, 2, 4, tagRoot(1), range(&buf, 10, 7));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .reorg = setup.parent }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict ignores queued votes with slot >= proposal_slot" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 17 applied votes for parent -> parent strong.
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 17));
    // Queued votes stamped at slot 3 (== proposal_slot) must not be applied at slot 3.
    try vote(store, 3, 3, tagRoot(1), range(&buf, 20, 5));

    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .reorg = setup.parent }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict handles proposer equivocation using projected head weight without requiring strong parent" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    // Timely head with a same-slot, same-proposer equivocating sibling.
    var setup = try initGloasChain(&cfg, &provider, 0);
    defer setup.store.deinit();
    const store = &setup.store;
    try store.onBlockSummary(makeSummary(.{ .tag = 4, .parent = 2, .slot = 2, .proposer = 2, .arrival_ms = 0, .bid_parent = 0 }));

    // Zero parent votes: equivocation reorgs a weak head without requiring parent_strong.
    try testing.expectEqual(proposer_head.Decision{ .reorg = setup.parent }, try proposer_head.predict(store, setup.head, 2, 0));

    // Once head gets >= 20% queued votes, even proposer equivocation keeps the head.
    var buf: [4]ValidatorIndex = undefined;
    try vote(store, 2, 3, tagRoot(1), range(&buf, 0, 2));
    try testing.expectEqual(proposer_head.Decision{ .keep = .head_timely }, try proposer_head.predict(store, setup.head, 2, 0));

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(proposer_head.Decision{ .keep = .head_timely }, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict discounts slashed attesters and adds back head slot committee equivocators" {
    const cfg = gloasConfig();
    var committee = [_]ValidatorIndex{ 0, 1 };
    var provider: TestProvider = .{ .committee = &committee };
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 17 validators vote for parent in slot 1 -> strong parent.
    try vote(store, 1, 2, tagRoot(1), range(&buf, 10, 17));
    // Validators 0 and 1 queue votes for parent, then get slashed (attester equivocation).
    try vote(store, 2, 2, tagRoot(1), range(&buf, 0, 2));

    const data_1: AttestationData = .{
        .slot = 2,
        .index = 0,
        .beacon_block_root = tagRoot(2),
        .source = .{ .epoch = 0, .root = tagRoot(1) },
        .target = .{ .epoch = 0, .root = tagRoot(1) },
    };
    const data_2: AttestationData = .{
        .slot = 2,
        .index = 0,
        .beacon_block_root = tagRoot(3),
        .source = .{ .epoch = 0, .root = tagRoot(1) },
        .target = .{ .epoch = 0, .root = tagRoot(1) },
    };
    try store.onAttesterSlashingData(&data_1, &committee, &data_2, &committee);

    // Validators 0 and 1 are in head's slot committee -> their balance (20%) is added back to head -> not weak.
    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .head_not_weak }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict respects pre-Gloas epoch replacement vs Gloas slot replacement" {
    const cfg = fuluConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    const anchor = makeSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .fulu });
    var store = try Store.initFromSummary(testing.allocator, &cfg, 0, anchor, 0, provider.stateProvider());
    defer store.deinit();

    try store.onTick(store.slotStartMs(1));
    try store.onBlockSummary(makeSummary(.{ .tag = 2, .parent = 1, .slot = 1, .fork = .fulu, .arrival_ms = 0 }));
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(makeSummary(.{ .tag = 3, .parent = 2, .slot = 2, .fork = .fulu, .arrival_ms = late_ms }));

    const parent = Store.pendingNode(store.blockIndex(tagRoot(2)).?);
    const head = Store.pendingNode(store.blockIndex(tagRoot(3)).?);

    var buf: [32]ValidatorIndex = undefined;
    // 17 validators vote for parent in slot 1 (epoch 0).
    try vote(&store, 1, 2, tagRoot(1), range(&buf, 0, 17));
    // Validators 0..4 vote for head in slot 2 (still epoch 0): in Fulu same-epoch votes are ignored!
    try vote(&store, 2, 3, tagRoot(1), range(&buf, 0, 5));

    const decision = try proposer_head.predict(&store, head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .reorg = parent }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(&store, head, 3, 0));
}

test "predict uses unrealized finalized checkpoint across an epoch boundary" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    const anchor = makeSummary(.{ .tag = 1, .parent = 0, .slot = 0, .bid_parent = 0 });
    var store = try Store.initFromSummary(testing.allocator, &cfg, 0, anchor, 0, provider.stateProvider());
    defer store.deinit();

    // Advance to the last slot of epoch 3 (proposal_slot starts epoch 4).
    // Realized finalized is epoch 1 (4 - 1 = 3 > 2), unrealized finalized is epoch 2 (4 - 2 = 2 <= 2).
    const parent_slot = 4 * preset.SLOTS_PER_EPOCH - 2;
    const head_slot = 4 * preset.SLOTS_PER_EPOCH - 1;
    const proposal_slot = 4 * preset.SLOTS_PER_EPOCH;

    try store.onTick(store.slotStartMs(parent_slot));
    try store.onBlockSummary(makeSummary(.{
        .tag = 2,
        .parent = 1,
        .slot = parent_slot,
        .arrival_ms = 0,
        .justified = .{ .epoch = 2, .root = tagRoot(1) },
        .finalized = .{ .epoch = 1, .root = tagRoot(1) },
        .unrealized_justified = .{ .epoch = 3, .root = tagRoot(1) },
        .unrealized_finalized = .{ .epoch = 2, .root = tagRoot(1) },
        .bid_parent = 0,
    }));
    try store.onTick(store.slotStartMs(head_slot));
    try store.onBlockSummary(makeSummary(.{
        .tag = 3,
        .parent = 2,
        .slot = head_slot,
        .arrival_ms = late_ms,
        .justified = .{ .epoch = 2, .root = tagRoot(1) },
        .finalized = .{ .epoch = 1, .root = tagRoot(1) },
        .unrealized_justified = .{ .epoch = 3, .root = tagRoot(1) },
        .unrealized_finalized = .{ .epoch = 2, .root = tagRoot(1) },
        .bid_parent = 0,
    }));

    const parent: ForkChoiceNode = .{ .block = store.blockIndex(tagRoot(2)).?, .payload_status = .empty };
    const head: ForkChoiceNode = .{ .block = store.blockIndex(tagRoot(3)).?, .payload_status = .empty };

    var buf: [32]ValidatorIndex = undefined;
    try vote(&store, parent_slot, 2, tagRoot(1), range(&buf, 0, 17));

    // Must not falsely reject with `.finalization_not_ok` at epoch boundary.
    const decision = try proposer_head.predict(&store, head, head_slot, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .reorg = parent }, decision);

    try store.onTick(store.slotStartMs(proposal_slot));
    try testing.expectEqual(decision, try proposer_head.decide(&store, head, proposal_slot, 0));
}

test "predict ignores votes on invalidated full payload nodes without underflow" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    // Deliver parent's payload, let 17 validators vote for (parent, FULL) in slot 2, then invalidate it.
    try store.onExecutionPayloadEnvelope(tagRoot(2), .syncing);
    var buf: [32]ValidatorIndex = undefined;
    const full_att: AttestationData = .{
        .slot = 2,
        .index = 1,
        .beacon_block_root = tagRoot(2),
        .source = .{ .epoch = 0, .root = tagRoot(1) },
        .target = .{ .epoch = 0, .root = tagRoot(1) },
    };
    try store.onAttestationData(&full_att, range(&buf, 0, 17), false);
    const verdict = try store.onPayloadInvalid(tagRoot(2), tagRoot(2 +% 0x40), null, .from_block);
    try testing.expectEqual(store_mod.VerdictResult.applied, verdict);

    // The queued votes target the invalidated FULL node, so projected parent weight is 0 (<= 160%).
    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .parent_not_strong }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict discounts an attester slashed after their vote was applied" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    // 17 applied votes for parent -> > 160%, then validator 0 is slashed (not in head committee).
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 17));
    _ = try store.getHead();

    const slashed = [_]ValidatorIndex{0};
    const data_1: AttestationData = .{
        .slot = 1,
        .index = 0,
        .beacon_block_root = tagRoot(2),
        .source = .{ .epoch = 0, .root = tagRoot(1) },
        .target = .{ .epoch = 0, .root = tagRoot(1) },
    };
    const data_2: AttestationData = .{
        .slot = 1,
        .index = 0,
        .beacon_block_root = tagRoot(1),
        .source = .{ .epoch = 0, .root = tagRoot(1) },
        .target = .{ .epoch = 0, .root = tagRoot(1) },
    };
    try store.onAttesterSlashingData(&data_1, &slashed, &data_2, &slashed);

    // Parent drops from 17 to 16 (<= 160%).
    const decision = try proposer_head.predict(store, setup.head, 2, late_ms);
    try testing.expectEqual(proposer_head.Decision{ .keep = .parent_not_strong }, decision);

    try store.onTick(store.slotStartMs(3));
    try testing.expectEqual(decision, try proposer_head.decide(store, setup.head, 3, 0));
}

test "predict evaluates proposal_slot == current_slot before and after the reorg cutoff" {
    const cfg = gloasConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    var setup = try initGloasChain(&cfg, &provider, late_ms);
    defer setup.store.deinit();
    const store = &setup.store;

    var buf: [32]ValidatorIndex = undefined;
    try vote(store, 1, 2, tagRoot(1), range(&buf, 0, 17));

    const cutoff_ms = cfg.getSlotComponentDurationMs(cfg.forkSeq(3), cfg.chain.PROPOSER_REORG_CUTOFF_BPS);
    try testing.expectEqual(proposer_head.Decision{ .reorg = setup.parent }, try proposer_head.predict(store, setup.head, 3, cutoff_ms));
    try testing.expectEqual(proposer_head.Decision{ .keep = .not_proposing_on_time }, try proposer_head.predict(store, setup.head, 3, cutoff_ms + 1));
}

test "predict skips parent_not_strong pre-Gloas while still enforcing head_not_weak" {
    const cfg = fuluConfig();
    var provider: TestProvider = .{};
    const late_ms = cfg.chain.SLOT_DURATION_MS - 1;
    const anchor = makeSummary(.{ .tag = 1, .parent = 0, .slot = 0, .fork = .fulu });
    var store = try Store.initFromSummary(testing.allocator, &cfg, 0, anchor, 0, provider.stateProvider());
    defer store.deinit();

    try store.onTick(store.slotStartMs(1));
    try store.onBlockSummary(makeSummary(.{ .tag = 2, .parent = 1, .slot = 1, .fork = .fulu, .arrival_ms = 0 }));
    try store.onTick(store.slotStartMs(2));
    try store.onBlockSummary(makeSummary(.{ .tag = 3, .parent = 2, .slot = 2, .fork = .fulu, .arrival_ms = late_ms }));

    const parent = Store.pendingNode(store.blockIndex(tagRoot(2)).?);
    const head = Store.pendingNode(store.blockIndex(tagRoot(3)).?);

    // Zero parent votes: pre-Gloas skips parent_not_strong so weak head predicts reorg.
    try testing.expectEqual(proposer_head.Decision{ .reorg = parent }, try proposer_head.predict(&store, head, 2, late_ms));

    // Once >= 20% queued votes arrive for head, pre-Gloas still rejects with head_not_weak.
    var buf: [4]ValidatorIndex = undefined;
    try vote(&store, 2, 3, tagRoot(1), range(&buf, 0, 2));
    try testing.expectEqual(proposer_head.Decision{ .keep = .head_not_weak }, try proposer_head.predict(&store, head, 2, late_ms));
}
