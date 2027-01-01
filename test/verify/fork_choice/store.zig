const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const attestation = @import("state_transition").attestation;
const symbolicData = @import("../state_transition/attester_slashing.zig").symbolicData;
const Store = fc.Store;
const Root = fc.store.Root;
const config = @import("config").mainnet.config;
const preset = @import("preset").preset;
const unit = preset.EFFECTIVE_BALANCE_INCREMENT;
const gloas_start = config.chain.GLOAS_FORK_EPOCH * preset.SLOTS_PER_EPOCH;
const start = config.chain.ELECTRA_FORK_EPOCH * preset.SLOTS_PER_EPOCH;

pub const properties = .{
    p.property(
        "fork_choice.store.getHead",
        "After queued votes take effect, the heavier sibling wins, ties favor the greater root and an equivocator loses all weight.",
        "Electra, two fixed sibling roots, two voters with 0..2048 increments each, tick then slash the left voter",
        getHead,
    ),
    p.property(
        "fork_choice.store.onAttesterSlashingData",
        "Fork choice agrees with state transition on slashability and flags exactly the common signers of a slashable pair.",
        "all attestation data pairs, all nonempty subsets of two signers, no signature checks",
        onAttesterSlashingData,
    ),
    p.property(
        "fork_choice.store.payloadVote",
        "Index 0 supports the pending node in the block slot and the empty node later. A full vote requires index 1, a later slot and delivery.",
        "Gloas anchor, every slot in its epoch and u64 index, before or after delivery",
        payloadVote,
    ),
    p.property(
        "fork_choice.store.onPayloadInvalid",
        "Invalidating a payload excludes all blocks sharing it and their descendants from head selection.",
        "Electra, two equally weighted siblings, shared or distinct payloads, either invalidated, one left descendant",
        onPayloadInvalid,
    ),
    p.property(
        "fork_choice.store.prune",
        "Pruning keeps only the finalized subtree. Applied and queued votes keep their slots and count only for surviving blocks.",
        "Electra, six block summaries, either branch finalized, 0..2048 increments per voter, all placements of one applied and one queued vote",
        prune,
    ),
};

fn checkpoint(slot: u64) fc.Checkpoint {
    return .{ .root = @splat(1), .epoch = slot / preset.SLOTS_PER_EPOCH };
}

fn summary(tag: u8, parent: u8, payload: u8, slot: u64) fc.store.BlockSummary {
    const target = checkpoint(slot);
    return .{
        .root = @splat(tag),
        .parent_root = @splat(parent),
        .slot = slot,
        .proposer_index = 0,
        .state_root = @splat(tag),
        .fork = config.forkSeq(slot),
        .justified_checkpoint = target,
        .finalized_checkpoint = target,
        .unrealized_justified_checkpoint = target,
        .unrealized_finalized_checkpoint = target,
        .payload_block_hash = @splat(payload),
        .execution_status = if (tag == 1 and config.forkSeq(slot).lt(.gloas)) .valid else .syncing,
    };
}

fn vote(tag: u8, slot: u64) fc.store.AttestationData {
    const target = checkpoint(slot);
    const source = fc.Checkpoint{ .root = @splat(9), .epoch = target.epoch - 1 };
    return .{ .slot = slot, .index = 0, .beacon_block_root = @splat(tag), .source = source, .target = target };
}

fn balances(ctx: *anyopaque, allocator: std.mem.Allocator, _: fc.Checkpoint) anyerror!fc.JustifiedBalances {
    const increments: *const [2]u16 = @ptrCast(@alignCast(ctx));
    const values = try allocator.dupe(u16, increments);
    errdefer allocator.free(values);
    return .{ .effective_balance_increments = values, .active_unslashed = try std.bit_set.Dynamic.initFull(allocator, values.len) };
}

fn committee(_: *anyopaque, _: std.mem.Allocator, _: Root, _: u64, _: *std.ArrayList(u64)) anyerror!void {
    unreachable;
}

fn init(allocator: std.mem.Allocator, increments: *[2]u16, comptime anchor: u64) Store {
    return Store.initFromSummary(allocator, &config, 0, summary(1, 0, 11, anchor), anchor, .{
        .ctx = increments,
        .vtable = &.{ .justifiedBalances = balances, .slotCommitteeMembers = committee },
    }) catch unreachable;
}

fn getHead() enum { heavier_equivocator, heavier_honest, tie } {
    const a = p.symbol("equivocator", u32);
    const b = p.symbol("honest", u32);
    p.assume(a <= preset.MAX_EFFECTIVE_BALANCE_ELECTRA / unit);
    p.assume(b <= preset.MAX_EFFECTIVE_BALANCE_ELECTRA / unit);
    var increments = [2]u16{ @intCast(a), @intCast(b) };
    var buf: [32 * 1024]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var store = init(fba.allocator(), &increments, start);
    defer store.deinit();

    const slot = start + 1;
    store.onTick(store.slotStartMs(slot)) catch unreachable;
    store.onBlockSummary(summary(3, 1, 13, slot)) catch unreachable;
    store.onBlockSummary(summary(2, 1, 12, slot)) catch unreachable;
    const left = Store.pendingNode(2);
    const right = Store.pendingNode(1);
    store.onAttestationData(&vote(2, slot), &.{0}, false) catch unreachable;
    store.onAttestationData(&vote(3, slot), &.{1}, false) catch unreachable;
    p.equal("queued", 2, store.queuedVoteCount());
    p.expect("votes pending", store.latestMessage(0) == null and store.latestMessage(1) == null);

    store.onTick(store.slotStartMs(slot + 1)) catch unreachable;
    p.equal("drained", 0, store.queuedVoteCount());
    const winner = store.getHead() catch unreachable;
    p.equal("greater balance, then greater root", if (a > b) left.block else right.block, winner.block);
    p.equal("pending head", fc.PayloadStatus.pending, winner.payload_status);
    const weight_a = @as(u64, a) * unit;
    const weight_b = @as(u64, b) * unit;
    p.equal("left", weight_a, store.getWeight(left) catch unreachable);
    p.equal("right", weight_b, store.getWeight(right) catch unreachable);
    p.equal("both votes reach parent", weight_a + weight_b, store.getWeight(Store.pendingNode(0)) catch unreachable);

    store.onAttesterSlashingData(&vote(2, slot), &.{0}, &vote(3, slot), &.{ 0, 1 }) catch unreachable;
    p.expect("only common signer equivocates", store.isEquivocating(0) and !store.isEquivocating(1));
    p.equal("head after slashing", right.block, (store.getHead() catch unreachable).block);
    p.equal("slashed weight", 0, store.getWeight(left) catch unreachable);
    p.equal("other vote", weight_b, store.getWeight(right) catch unreachable);
    p.equal("parent after slashing", weight_b, store.getWeight(Store.pendingNode(0)) catch unreachable);
    if (a == b) return .tie;
    return if (a > b) .heavier_equivocator else .heavier_honest;
}

fn signers(mask: u32) []const u64 {
    return switch (mask) {
        1 => &.{0},
        2 => &.{1},
        3 => &.{ 0, 1 },
        else => unreachable,
    };
}

fn onAttesterSlashingData() enum { rejected, disjoint, one, both } {
    const a = symbolicData("a");
    const b = symbolicData("b");
    const first = p.symbol("first", u32);
    const second = p.symbol("second", u32);
    p.assume(first >= 1 and first <= 3 and second >= 1 and second <= 3);

    var increments = [2]u16{ 32, 32 };
    var buf: [32 * 1024]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var store = init(fba.allocator(), &increments, start);
    defer store.deinit();
    _ = store.getHead() catch unreachable;

    const slashable = attestation.isSlashableAttestationData(&a, &b);
    if (store.onAttesterSlashingData(&a, signers(first), &b, signers(second))) |_| {
        p.expect("accept only slashable data", slashable);
    } else |err| {
        p.equal("rejection reason", error.NotSlashableAttestationData, err);
        p.expect("reject only non-slashable data", !slashable);
    }
    const common = if (slashable) first & second else 0;
    p.equal("first signer", common & 1 != 0, store.isEquivocating(0));
    p.equal("second signer", common & 2 != 0, store.isEquivocating(1));
    if (!slashable) p.expect("rejection preserves cache", !store.head_cache.dirty);
    if (common != 0) p.expect("invalidate on new equivocation", store.head_cache.dirty);
    if (!slashable) return .rejected;
    return if (common == 0) .disjoint else if (common == 3) .both else .one;
}

const VoteCase = enum { invalid_index, same_slot_full, missing_payload, pending, empty, full };

fn payloadVote() VoteCase {
    const offset = p.symbol("offset", u64);
    const index = p.symbol("index", u64);
    const delivered = p.symbol("delivered", u32);
    p.assume(offset < preset.SLOTS_PER_EPOCH and delivered <= 1);
    var increments = [2]u16{ 32, 32 };
    var buf: [32 * 1024]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var store = init(fba.allocator(), &increments, gloas_start);
    defer store.deinit();
    store.onTick(store.slotStartMs(gloas_start + preset.SLOTS_PER_EPOCH)) catch unreachable;
    if (delivered == 1) store.onExecutionPayloadEnvelope(@splat(1), .syncing) catch unreachable;

    // Split every eligible key before the store hashes it. Invalid indices
    // stay symbolic and must be rejected before a vote is interned.
    return switch (offset) {
        inline 0...preset.SLOTS_PER_EPOCH - 1 => |i| switch (index) {
            inline 0, 1 => |k| checkPayloadVote(&store, i, k, delivered),
            else => checkPayloadVote(&store, i, index, delivered),
        },
        else => unreachable,
    };
}

noinline fn checkPayloadVote(store: *Store, offset: u64, index: u64, delivered: u32) VoteCase {
    var data = vote(1, gloas_start + offset);
    data.index = index;
    const before = store.distinct_votes.len();
    const accepted = index == 0 or (index == 1 and offset != 0 and delivered == 1);
    store.onAttestationData(&data, &.{0}, false) catch |err| {
        p.expect("rejected vote is ineligible", !accepted);
        p.expect("no vote after rejection", store.latestMessage(0) == null);
        p.equal("no rejected vote queued", 0, store.queuedVoteCount());
        p.equal("no rejected vote interned", before, store.distinct_votes.len());
        if (index > 1) {
            p.equal("reject index", error.InvalidAttestationIndex, err);
            return .invalid_index;
        }
        if (offset == 0) {
            p.equal("reject same slot", error.SameSlotFullVote, err);
            return .same_slot_full;
        }
        p.equal("reject missing payload", error.AttestationPayloadNotVerified, err);
        return .missing_payload;
    };
    p.expect("eligible vote", accepted);
    const expected: fc.PayloadStatus = if (offset == 0) .pending else if (index == 0) .empty else .full;
    const message = store.latestMessage(0).?;
    p.equal("stored slot", data.slot, message.slot);
    p.equal("stored block", 0, message.block);
    p.equal("payload present", index == 1, message.payload_present);
    const id = store.latest_votes.items[0];
    p.equal("supported node", fc.store.nodeId(.{ .block = 0, .payload_status = expected }), store.distinct_votes.nodes.items[id]);
    return if (offset == 0) .pending else if (index == 0) .empty else .full;
}

fn onPayloadInvalid() enum { shared, left, right } {
    const same = p.symbol("shared", u32);
    const target = p.symbol("target", u32);
    p.assume(same <= 1 and target <= 1);
    var increments = [2]u16{ 32, 32 };
    var buf: [32 * 1024]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var store = init(fba.allocator(), &increments, start);
    defer store.deinit();

    const first = summary(2, 1, 12, start + 1);
    const second = if (same == 1) summary(3, 1, 12, start + 1) else summary(3, 1, 13, start + 1);
    const child = summary(4, 2, 14, start + 2);
    store.onTick(store.slotStartMs(start + 3)) catch unreachable;
    store.onBlockSummary(first) catch unreachable;
    store.onBlockSummary(second) catch unreachable;
    store.onBlockSummary(child) catch unreachable;
    store.onAttestationData(&vote(4, child.slot), &.{0}, false) catch unreachable;
    store.onAttestationData(&vote(3, second.slot), &.{1}, false) catch unreachable;
    p.equal("tie before verdict", 2, (store.getHead() catch unreachable).block);
    const judged = if (target == 0) first else second;
    const valid: Root = @splat(11);
    p.equal("verdict applied", fc.store.VerdictResult.applied, store.onPayloadInvalid(judged.root, judged.payload_block_hash, valid, .from_block) catch unreachable);

    const bad_left = same == 1 or target == 0;
    const bad_right = same == 1 or target == 1;
    const expected: u32 = if (same == 1) 0 else if (bad_left) 2 else 3;
    p.equal("head excludes invalid subtrees", expected, (store.getHead() catch unreachable).block);
    p.equal("left verdict", if (bad_left) fc.ExecutionStatus.invalid else .syncing, store.ownPayloadStatus(1));
    p.equal("right verdict", if (bad_right) fc.ExecutionStatus.invalid else .syncing, store.ownPayloadStatus(2));
    p.equal("descendant inherits verdict", if (bad_left) fc.ExecutionStatus.invalid else .syncing, store.executionStatus(Store.pendingNode(3)) catch unreachable);
    p.equal("valid anchor", fc.ExecutionStatus.valid, store.ownPayloadStatus(0));
    p.equal("surviving weight", if (same == 1) @as(u64, 0) else 32 * unit, store.getWeight(Store.pendingNode(0)) catch unreachable);
    p.equal("idempotent verdict", fc.store.VerdictResult.already_applied, store.onPayloadInvalid(judged.root, judged.payload_block_hash, valid, .from_block) catch unreachable);
    p.equal("conflicting verdict rejected", fc.store.VerdictResult.contradiction, store.onPayloadValid(judged.payload_block_hash));
    p.equal("head stable after conflict", expected, (store.getHead() catch unreachable).block);
    if (same == 1) return .shared;
    return if (bad_left) .left else .right;
}

const RetainedVotes = enum { neither, applied, queued, both };

fn prune() RetainedVotes {
    const finalized = p.symbol("finalized", u32);
    const votes = p.symbol("votes", u32);
    p.assume(finalized < 2 and votes < 4);
    const amounts = p.array("balances", u32, 2);
    inline for (amounts) |amount| p.assume(amount <= preset.MAX_EFFECTIVE_BALANCE_ELECTRA / unit);
    var increments = [2]u16{ @intCast(amounts[0]), @intCast(amounts[1]) };
    var buf: [32 * 1024]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var store = init(fba.allocator(), &increments, start);
    defer store.deinit();

    // Skipped epoch boundaries make the siblings and their children the next two checkpoints.
    const now = start + 3 * preset.SLOTS_PER_EPOCH + 2;
    store.onTick(store.slotStartMs(now)) catch unreachable;
    inline for (0..2) |i| {
        store.onBlockSummary(summary(2 + i, 1, 12 + i, start + 1)) catch unreachable;
        var tip = summary(4 + i, 2 + i, 14 + i, start + preset.SLOTS_PER_EPOCH + 1);
        tip.justified_checkpoint = checkpoint(start);
        tip.finalized_checkpoint = checkpoint(start);
        tip.unrealized_justified_checkpoint = checkpoint(start);
        tip.unrealized_finalized_checkpoint = checkpoint(start);
        store.onBlockSummary(tip) catch unreachable;
    }
    inline for (0..2) |i| {
        const tag: u8 = if (votes & (1 << i) == 0) 4 else 5;
        var data = vote(tag, now - 1 + i);
        data.target.root = @splat(tag);
        data.source = checkpoint(start);
        store.onAttestationData(&data, &.{i}, false) catch unreachable;
    }
    p.equal("one pending", 1, store.queuedVoteCount());
    // Keep the block roots concrete when the store hashes them.
    return switch (finalized) {
        inline 0, 1 => |branch| checkPruned(&store, now, branch, votes, increments),
        else => unreachable,
    };
}

noinline fn checkPruned(store: *Store, now: u64, comptime branch: u8, votes: u32, increments: [2]u16) RetainedVotes {
    const kept = 2 + branch;
    const dropped = 2 + (branch ^ 1);
    var block = summary(6, kept + 2, 16, now);
    block.justified_checkpoint = .{ .root = @splat(kept + 2), .epoch = start / preset.SLOTS_PER_EPOCH + 2 };
    block.finalized_checkpoint = .{ .root = @splat(kept), .epoch = start / preset.SLOTS_PER_EPOCH + 1 };
    block.unrealized_justified_checkpoint = block.justified_checkpoint;
    block.unrealized_finalized_checkpoint = block.finalized_checkpoint;
    store.onBlockSummary(block) catch unreachable;

    const retained = [_]bool{ votes & 1 == branch, votes >> 1 == branch };
    const applied: u64 = if (retained[0]) @as(u64, increments[0]) * unit else 0;
    const queued: u64 = if (retained[1]) @as(u64, increments[1]) * unit else 0;

    // Total weight includes any proposer boost. Compare the vote contribution separately.
    const justified = store.blockIndex(block.justified_checkpoint.root).?;
    const before = store.getWeight(Store.pendingNode(justified)) catch unreachable;
    p.equal("dropped anchor and other branch", 3, store.prune() catch unreachable);
    p.equal("survivors", 3, store.blockCount());
    p.equal("finalized", 0, store.blockIndex(block.finalized_checkpoint.root));
    p.equal("justified", 1, store.blockIndex(block.justified_checkpoint.root));
    p.equal("latest", 2, store.blockIndex(block.root));
    p.equal("old anchor removed", null, store.blockIndex(@splat(1)));
    p.equal("other checkpoint removed", null, store.blockIndex(@splat(dropped)));
    p.equal("other tip removed", null, store.blockIndex(@splat(dropped + 2)));
    p.equal("preserve total weight", before, store.getWeight(Store.pendingNode(1)) catch unreachable);
    p.equal("applied vote only", applied, fc.head.attestationScore(store, Store.pendingNode(1)));
    p.expect("no early application", store.latestMessage(1) == null);
    p.equal("still pending", 1, store.queuedVoteCount());

    store.onTick(store.slotStartMs(now + 1)) catch unreachable;
    p.equal("queue drained", 0, store.queuedVoteCount());
    inline for (retained, 0..) |live, i| {
        const message = store.latestMessage(i).?;
        p.equal(std.fmt.comptimePrint("slot {d}", .{i}), now - 1 + i, message.slot);
        p.equal(std.fmt.comptimePrint("block {d}", .{i}), if (live) @as(u32, 1) else fc.store.NO_BLOCK, message.block);
    }
    p.equal("head", 2, (store.getHead() catch unreachable).block);
    p.equal("boost expired", 0, store.getWeight(Store.pendingNode(2)) catch unreachable);
    p.equal("justified weight", applied + queued, store.getWeight(Store.pendingNode(1)) catch unreachable);
    p.equal("finalized weight", applied + queued, store.getWeight(Store.pendingNode(0)) catch unreachable);
    p.equal("idempotent", 0, store.prune() catch unreachable);
    if (retained[0]) return if (retained[1]) .both else .applied;
    return if (retained[1]) .queued else .neither;
}
