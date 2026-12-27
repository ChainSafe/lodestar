const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");
const Tree = tree.Tree;
const SPE = tree.SPE;
const t = tree.t;
const chain = tree.config.chain;

const prefix = "fork_choice.gloas_boost.";
const max_increments = tree.preset.MAX_EFFECTIVE_BALANCE_ELECTRA / tree.unit;
const attestation_due_ms = slotComponentMs(chain.ATTESTATION_DUE_BPS_GLOAS);
const ptc_due_ms = slotComponentMs(chain.PAYLOAD_ATTESTATION_DUE_BPS);
const reorg_cutoff_ms = slotComponentMs(chain.PROPOSER_REORG_CUTOFF_BPS);

/// Spec `get_slot_component_duration_ms`.
fn slotComponentMs(basis_points: u64) u64 {
    return (basis_points * tree.slot_ms + 5_000) / 10_000;
}

pub const properties = .{
    p.property(
        prefix ++ "firstTimelyBlock",
        "Spec `record_block_timeliness`, `update_proposer_boost_root`, `on_tick_per_slot`. The boost goes to the first block of the current slot that arrives before the attestation deadline, stays with it for the rest of the slot and is cleared at the next slot tick.",
        "Two sibling blocks on the anchor, each from the current or the previous slot, each arriving at any millisecond of the current slot, the second not before the first. Both share the head's shuffling dependent root.",
        firstTimelyBlock,
    ),
    p.property(
        prefix ++ "sameDependentRoot",
        "Spec `update_proposer_boost_root`, `get_shuffling_dependent_root`, `on_block`. A timely first block gets the boost exactly when its shuffling dependent root equals that of the head computed before the block is added.",
        "Two branches from the anchor, each one block that starts at the dependent slot or one slot later. One vote for either branch, or no vote, and then the second branch is the head by root. The new block arrives at the start of its slot, on the anchor or on either branch.",
        sameDependentRoot,
    ),
    p.property(
        prefix ++ "dependentSlotBeforeStore",
        "Lodestar, no spec text. While the shuffling dependent slot is older than the store's first block, a timely block is imported without the boost. The spec's ancestor lookup fails here, so the spec gives no boost result.",
        "One block on the anchor, at the first or last slot after the anchor in its epoch, or the first or last slot of the next epoch. The block arrives at the start of its slot. The anchor is at an epoch start, not at genesis.",
        dependentSlotBeforeStore,
    ),
    p.property(
        prefix ++ "committeeFraction",
        "Spec `calculate_committee_fraction`, `get_proposer_score`. The proposer score and the reorg threshold are the balance of the active, unslashed validators in Gwei, divided by SLOTS_PER_EPOCH, times the configured percentage, divided by 100.",
        "Four validators with 0..2048 increments each. One of them may be inactive or slashed, the others are active and unslashed. Those that count have at least one increment in total. Mainnet percentages.",
        committeeFraction,
    ),
    p.property(
        prefix ++ "weightAddsBoostOnce",
        "Spec `get_weight`. The weight of a node is its attestation score, plus the proposer score once if the boosted block is or builds on the node. Empty and full nodes of the previous slot weigh 0.",
        "Every node of a tree with the anchor, block 1 two slots ago, its child 2 one slot ago and boosted block 3 on either. Block 1 builds on a full node, block 2 on an empty node, block 3 on either. Four votes on four different nodes, one with 0..2048 increments, the others with 512, 128 and 32. All payloads delivered but the last. No equivocating blocks.",
        weightAddsBoostOnce,
    ),
    p.property(
        prefix ++ "weakBelowThreshold",
        "Spec `is_head_weak`, `should_apply_proposer_boost`. With an equivocating sibling of its parent, a block keeps the boost exactly when the votes for the parent reach the reorg threshold. A parent exactly at the threshold is not weak.",
        "Parent and timely sibling from the same proposer in the previous slot. One vote for the parent. The voter and one validator without a vote have 0..2048 increments each, another without a vote has 32.",
        weakBelowThreshold,
    ),
    p.property(
        prefix ++ "equivocatorsCountForParent",
        "Spec `is_head_weak`. The justified balance of every equivocating validator in the parent's slot committees counts toward the reorg threshold, whether it voted or not. An equivocating validator outside them loses its vote and adds nothing to the parent's weight.",
        "Parent and timely sibling from the same proposer in the previous slot. Validators 0 and 1 vote for the parent, 1 and 3 are in the committees of the parent's state. Any of 0, 1 and 3 equivocates. They have 1, 2 and 4 increments, and validator 2 has 0..2048 without a vote. All validators are active and unslashed.",
        equivocatorsCountForParent,
    ),
    p.property(
        prefix ++ "excludedEquivocatorCounts",
        "Spec `is_head_weak`, `get_attestation_score`. The vote of a committee member that is inactive or slashed in the justified state does not count toward the reorg threshold, but once the member equivocates its justified balance does.",
        "Parent and timely sibling from the same proposer in the previous slot. Validators 0 and 1 vote for the parent with 1 and 2 increments. Validator 1 is in the committees, is inactive or slashed in the justified state and may equivocate. Validator 2 has 0..2048 increments and validator 3 has 4, both without a vote.",
        excludedEquivocatorCounts,
    ),
    p.property(
        prefix ++ "zeroedEquivocatorBalance",
        "Lodestar, departs from spec `is_head_weak`. An equivocating committee member whose justified balance arrives as zero counts toward the reorg threshold with its effective balance in the parent's own state. The spec asks for its effective balance in the justified state.",
        "Parent and timely sibling from the same proposer in the previous slot, no votes. Validator 3 is in the committees, equivocates, has a justified balance of zero and 0..2048 increments in the parent's state. Validator 2 has 0..2048 increments, two others have 32.",
        zeroedEquivocatorBalance,
    ),
    p.property(
        prefix ++ "equivocationWithholdsBoost",
        "Spec `should_apply_proposer_boost`, `record_block_timeliness`. The boost on a weak parent is withheld exactly when another block of the parent's proposer from the previous slot arrived in that slot before the payload attestation deadline. A parent from an older slot never loses the boost.",
        "No votes, so a parent from the previous slot is weak. Parent and second block each one or two slots before the boosted block, same or different proposer. The second block arrives at any millisecond of its slot or of the next slot.",
        equivocationWithholdsBoost,
    ),
    p.property(
        prefix ++ "boostDecidesHead",
        "Spec `get_head`, `get_weight`, `should_apply_proposer_boost`. The head follows the votes plus the boost when the parent is not weak, and the votes alone when the parent is weak and its proposer equivocated in time.",
        "Parent P and sibling P2 from the same proposer in the previous slot, one vote each, boosted block C on P. Each voter has 0..2048 increments, two validators without a vote have 2048.",
        boostDecidesHead,
    ),
    p.property(
        prefix ++ "lateWeakHeadIsReorged",
        "Spec `get_proposer_head`, `is_head_late`, `is_parent_strong`, `is_proposing_on_time`. The next proposer builds on the parent node of a weak head when the head missed the attestation deadline, the votes for the parent and its descendants are above the parent threshold and the proposal is not after the reorg cutoff. Otherwise it builds on the head.",
        "Head in the previous slot on the full node of a parent one slot older, no other blocks after the anchor. The head arrives at any millisecond of its slot, the proposal is at any millisecond of the next one. One vote for each block, with 0..2048 increments for the parent and 1 for the head, so the head is always weak. A validator without a vote has 1900.",
        lateWeakHeadIsReorged,
    ),
    p.property(
        prefix ++ "reorgConditions",
        "Spec `get_proposer_head`, `is_ffg_competitive`, `is_finalization_ok`, `is_proposer_equivocation`. A late, weak head with a strong parent is kept when its unrealized justified checkpoint differs from its parent's, finality is more than two epochs old, the parent is not one slot older or the proposal is not for the next slot. If the head's proposer equivocated, only a head that is not weak or a proposal for another slot keeps it.",
        "Head on the empty node of a parent that has a vote, proposal at the start of its slot. At most one condition fails: one of the four above, the head's lateness or its weakness. With or without a second block from the head's proposer and slot.",
        reorgConditions,
    ),
};

/// Validators outside `validators` keep the balance the caller gave them.
fn symbolicBalances(comptime validators: []const usize) u64 {
    const amounts = p.array("increments", u32, validators.len);
    for (amounts, validators) |amount, validator| {
        p.assume(amount <= max_increments);
        tree.increments[validator] = @intCast(amount);
    }
    return totalBalance();
}

/// Hides the value range from the compiler. The arithmetic below then compiles to the same
/// instructions as in the store, so Z3 compares equal terms.
fn unknownRange(value: anytype) @TypeOf(value) {
    var copy = value;
    return @as(*volatile @TypeOf(value), &copy).*;
}

fn totalBalance() u64 {
    var total: u64 = 0;
    for (tree.increments, Registry.excluded) |increment, excluded| total += if (excluded) 0 else unknownRange(increment);
    return unknownRange(total) * tree.unit;
}

fn fraction(total_balance: u64, percent: u64) u64 {
    return ((unknownRange(total_balance) / SPE) * percent) / 100;
}

fn gwei(validator: u64) u64 {
    return @as(u64, unknownRange(tree.increments[@intCast(validator)])) * tree.unit;
}

fn slotStart(slot: u64) u64 {
    return slot * tree.slot_ms;
}

fn expectBoost(comptime label: []const u8, tr: *const Tree, expected: ?u8) void {
    const root: tree.Root = if (expected) |block| tree.rootOf(block) else @splat(0);
    p.equal(label, root[0], tr.store.proposer_boost_root[0]);
}

/// A justified state with inactive or slashed validators, and committees that depend on the block
/// whose state they are read from. `gloas_tree.zig` has neither.
const Registry = struct {
    var excluded: [tree.validator_count]bool = @splat(false);
    /// The native binding passes excluded validators as zero balances instead of marking them.
    var zeroed = false;
    var parent_state_increments: u16 = 0;

    const parent: u8 = 1;

    fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: tree.Checkpoint) anyerror!fc.JustifiedBalances {
        const values = try allocator.dupe(u16, &tree.increments);
        errdefer allocator.free(values);
        var active = try std.bit_set.Dynamic.initFull(allocator, values.len);
        if (zeroed) {
            for (values, excluded) |*value, is_excluded| value.* = if (is_excluded) 0 else value.*;
        } else {
            for (excluded, 0..) |is_excluded, validator| active.setValue(validator, !is_excluded);
        }
        return .{ .effective_balance_increments = values, .active_unslashed = active };
    }

    fn slotCommitteeMembers(_: *anyopaque, allocator: std.mem.Allocator, root: tree.Root, slot: u64, out: *std.ArrayList(u64)) anyerror!void {
        const from_parent_state = std.mem.eql(u8, &root, &tree.rootOf(parent));
        for (0..tree.validator_count) |validator| {
            if (tree.inSlotCommittee(slot, validator) == from_parent_state) try out.append(allocator, validator);
        }
    }

    fn stateBalanceIncrements(_: *anyopaque, _: std.mem.Allocator, root: tree.Root, _: []const u64, out: []u16) anyerror!void {
        const from_parent_state = std.mem.eql(u8, &root, &tree.rootOf(parent));
        @memset(out, if (from_parent_state) parent_state_increments else 0);
    }

    const vtable: fc.StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
        .stateBalanceIncrements = stateBalanceIncrements,
    };

    /// `Tree.init` with this provider.
    fn initTree() Tree {
        var tr: Tree = .init();
        const root = tree.rootOf(0);
        tr.store = tree.Store.initFromSummary(tr.store.allocator, &tree.config, 0, .{
            .root = root,
            .parent_root = @splat(0),
            .slot = tree.anchor_slot,
            .proposer_index = 0,
            .state_root = root,
            .fork = tree.config.forkSeq(tree.anchor_slot),
            .justified_checkpoint = tr.anchor,
            .finalized_checkpoint = tr.anchor,
            .unrealized_justified_checkpoint = tr.anchor,
            .unrealized_finalized_checkpoint = tr.anchor,
            .payload_block_hash = tree.hashOf(0),
            .bid_parent_block_hash = tree.base_hash,
            .execution_status = .syncing,
        }, tree.anchor_slot, .{ .ctx = &excluded, .vtable = &vtable }) catch unreachable;
        return tr;
    }
};

const Boosted = enum { first, second, none };

fn firstTimelyBlock() Boosted {
    var tr: Tree = .init();
    tr.tick(slotStart(t));
    var expected: ?u8 = null;
    var earliest_ms: u32 = 0;
    inline for ([_][]const u8{ "first", "second" }) |name| {
        const arrival_ms = p.symbol(name ++ "_arrival_ms", u32);
        const from_previous_slot = p.symbol(name ++ "_from_previous_slot", u32);
        p.assume(arrival_ms >= earliest_ms and arrival_ms < tree.slot_ms and from_previous_slot <= 1);
        earliest_ms = arrival_ms;
        tr.tick(slotStart(t) + arrival_ms);
        const block = tr.add(.{ .parent = 0, .slot = if (from_previous_slot == 1) t - 1 else t, .full = false });
        if (expected == null and from_previous_slot == 0 and arrival_ms < attestation_due_ms) expected = block;
        expectBoost("boost after import", &tr, expected);
    }
    tr.tick(slotStart(t + 1) - 1);
    expectBoost("boost kept within the slot", &tr, expected);
    tr.tick(slotStart(t + 1));
    expectBoost("boost cleared at the next slot", &tr, null);
    const block = expected orelse return .none;
    return if (block == 1) .first else .second;
}

const DependentRoot = enum { head_branch, split_after_dependent_slot, different, different_and_new_head };

fn sameDependentRoot() DependentRoot {
    const dependent_slot = t - SPE - 1;
    tree.increments = @splat(32);
    var tr: Tree = .init();
    tr.tick(slotStart(t - 1));
    const after = p.array("starts_after_dependent_slot", u32, 2);
    p.assume(after[0] <= 1 and after[1] <= 1);
    var dependent_blocks: [3]u8 = .{ 0, 1, 2 };
    for (after, 1..) |late, block| {
        _ = tr.add(.{ .parent = 0, .slot = if (late == 1) dependent_slot + 1 else dependent_slot, .full = false });
        if (late == 1) dependent_blocks[block] = 0;
    }

    const voted: u8 = @intCast(tree.choose("voted_branch_or_none", 3));
    if (voted != 0) tr.vote(0, voted, t - 1, false);
    const head = if (voted != 0) voted else 2;
    tr.tick(slotStart(t));
    p.equal("head before the block", head, tr.head().block);

    const parent: u8 = @intCast(tree.choose("parent", 3));
    const block = tr.add(.{ .parent = parent, .slot = t, .full = false });
    const same = dependent_blocks[parent] == dependent_blocks[head];
    expectBoost("boost needs the head's dependent root", &tr, if (same) block else null);
    if (parent == head) return .head_branch;
    if (same) return .split_after_dependent_slot;
    // The new block has the greatest root, so without votes it is the head once it is added.
    return if (voted == 0 and parent == 0) .different_and_new_head else .different;
}

fn dependentSlotBeforeStore() void {
    const offset = p.symbol("slots_after_anchor", u32);
    p.assume(offset == 1 or offset == SPE - 1 or offset == SPE or offset == 2 * SPE - 1);
    switch (offset) {
        inline 1, SPE - 1, SPE, 2 * SPE - 1 => |slots| checkUnknownDependentRoot(slots),
        else => unreachable,
    }
}

noinline fn checkUnknownDependentRoot(offset: u64) void {
    var tr: Tree = .init();
    tr.tick(slotStart(tree.anchor_slot + offset));
    const block = tr.add(.{ .parent = 0, .slot = tree.anchor_slot + offset, .full = false });
    p.equal("imported block is the head", block, tr.head().block);
    expectBoost("no boost without a known dependent root", &tr, null);
}

fn committeeFraction() void {
    Registry.excluded[3] = tree.choose("one_inactive_or_slashed", 2) == 1;
    const total = symbolicBalances(&.{ 0, 1, 2, 3 });
    // Spec `get_total_balance` returns one increment for an empty total, the store returns zero.
    p.assume(total != 0);
    const tr = Registry.initTree();
    p.equal("proposer score", fraction(total, chain.PROPOSER_SCORE_BOOST), tr.store.proposerScore());
    p.equal("reorg threshold", fraction(total, chain.REORG_HEAD_WEIGHT_THRESHOLD), tr.store.committeeFraction(chain.REORG_HEAD_WEIGHT_THRESHOLD));
}

const BoostPath = enum { through_empty, through_full, previous_slot_parent };

fn weightAddsBoostOnce() BoostPath {
    tree.increments = .{ 0, 512, 128, 32 };
    const total = symbolicBalances(&.{0});
    var tr: Tree = .init();
    tr.tick(slotStart(t - 1));
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .slot = t - 2, .full = true });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .slot = t - 1, .full = false });
    tr.deliver(2);
    tr.vote(0, 1, t - 1, true);
    tr.vote(1, 2, t - 1, false);
    tr.vote(2, 1, t - 2, false);
    tr.vote(3, 0, t - 1, true);
    const supported = [_]tree.Node{ Tree.node(1, .full), Tree.node(2, .pending), Tree.node(1, .pending), Tree.node(0, .full) };
    tr.tick(slotStart(t));
    const boosted_on_full = tree.choose("boosted_on_full", 2) == 1;
    const parent: u8 = @intCast(1 + tree.choose("boosted_on_block_2", 2));
    const boosted = Tree.node(tr.add(.{ .parent = parent, .slot = t, .full = boosted_on_full }), .pending);

    for (0..tr.count) |block| {
        for ([_]@FieldType(tree.Node, "payload_status"){ .pending, .empty, .full }) |status| {
            const of = Tree.node(@intCast(block), status);
            var expected: u64 = 0;
            for (supported, 0..) |node, validator| {
                if (tr.descends(node, of)) expected += gwei(validator);
            }
            if (tr.descends(boosted, of)) expected += fraction(total, chain.PROPOSER_SCORE_BOOST);
            if (status != .pending and tr.slots[block] == t - 1) expected = 0;
            p.equal("weight", expected, tr.weight(of));
        }
    }
    if (parent == 2) return .previous_slot_parent;
    return if (boosted_on_full) .through_full else .through_empty;
}

const Siblings = struct { tr: Tree, parent: u8, second: u8 };

/// Two blocks from one proposer in the previous slot, so the boost on a child of the first
/// depends only on whether the first is weak.
fn equivocatingSiblings(initial: Tree, votes: []const struct { validator: u64, block: u8 }) Siblings {
    var tr = initial;
    tr.tick(slotStart(t - 1));
    const parent = tr.add(.{ .parent = 0, .slot = t - 1, .full = false, .proposer = 7 });
    const second = tr.add(.{ .parent = 0, .slot = t - 1, .full = false, .proposer = 7 });
    for (votes) |vote| tr.vote(vote.validator, vote.block, t - 1, false);
    tr.tick(slotStart(t));
    return .{ .tr = tr, .parent = parent, .second = second };
}

const ParentWeight = enum { weak, at_threshold, above_threshold };

fn weakBelowThreshold() ParentWeight {
    tree.increments = .{ 0, 0, 0, 32 };
    const total = symbolicBalances(&.{ 0, 2 });
    var s = equivocatingSiblings(.init(), &.{.{ .validator = 0, .block = 1 }});
    const block = s.tr.add(.{ .parent = s.parent, .slot = t, .full = false });
    expectBoost("boosted block", &s.tr, block);

    const votes = gwei(0);
    const threshold = fraction(total, chain.REORG_HEAD_WEIGHT_THRESHOLD);
    const weak = votes < threshold;
    p.equal("boost", if (weak) 0 else fraction(total, chain.PROPOSER_SCORE_BOOST), s.tr.weight(Tree.node(block, .pending)));
    if (weak) return .weak;
    return if (votes == threshold) .at_threshold else .above_threshold;
}

const EquivocatorWeight = enum { weak, not_weak_by_votes, not_weak_by_equivocators };

fn equivocatorsCountForParent() EquivocatorWeight {
    // Every subset of 1, 2 and 4 has its own sum, and the total moves the threshold across all of them.
    tree.increments = .{ 1, 2, 0, 4 };
    const total = symbolicBalances(&.{2});
    var s = equivocatingSiblings(Registry.initTree(), &.{ .{ .validator = 0, .block = 1 }, .{ .validator = 1, .block = 1 } });
    const block = s.tr.add(.{ .parent = s.parent, .slot = t, .full = false });
    expectBoost("boosted block", &s.tr, block);

    const equivocates = p.array("equivocates", u32, 3);
    var votes = gwei(0) + gwei(1);
    var equivocating: u64 = 0;
    for ([_]u64{ 0, 1, 3 }, equivocates) |validator, flag| {
        p.assume(flag <= 1);
        if (flag == 0) continue;
        s.tr.slash(validator);
        if (validator <= 1) votes -= gwei(validator);
        if (tree.inSlotCommittee(t - 1, validator)) equivocating += gwei(validator);
    }
    return expectParentWeight(&s, block, total, votes, equivocating);
}

fn excludedEquivocatorCounts() EquivocatorWeight {
    tree.increments = .{ 1, 2, 0, 4 };
    Registry.excluded[1] = true;
    const total = symbolicBalances(&.{2});
    var s = equivocatingSiblings(Registry.initTree(), &.{ .{ .validator = 0, .block = 1 }, .{ .validator = 1, .block = 1 } });
    const block = s.tr.add(.{ .parent = s.parent, .slot = t, .full = false });
    expectBoost("boosted block", &s.tr, block);

    const equivocates = tree.choose("validator_1_equivocates", 2) == 1;
    if (equivocates) s.tr.slash(1);
    return expectParentWeight(&s, block, total, gwei(0), if (equivocates) gwei(1) else 0);
}

fn expectParentWeight(s: *Siblings, block: u8, total: u64, votes: u64, equivocating: u64) EquivocatorWeight {
    const threshold = fraction(total, chain.REORG_HEAD_WEIGHT_THRESHOLD);
    const score = fraction(total, chain.PROPOSER_SCORE_BOOST);
    const weak = votes + equivocating < threshold;
    p.equal("weight of the boosted block", if (weak) 0 else score, s.tr.weight(Tree.node(block, .pending)));
    p.equal("weight of its parent", if (weak) votes else votes + score, s.tr.weight(Tree.node(s.parent, .pending)));
    if (weak) return .weak;
    return if (votes >= threshold) .not_weak_by_votes else .not_weak_by_equivocators;
}

const ZeroedEquivocator = enum { weak, not_weak };

fn zeroedEquivocatorBalance() ZeroedEquivocator {
    tree.increments = .{ 32, 32, 0, 32 };
    Registry.zeroed = true;
    Registry.excluded[3] = true;
    const total = symbolicBalances(&.{2});
    const state_increments = p.symbol("parent_state_increments", u32);
    p.assume(state_increments <= max_increments);
    Registry.parent_state_increments = @intCast(state_increments);
    var s = equivocatingSiblings(Registry.initTree(), &.{});
    s.tr.slash(3);
    const block = s.tr.add(.{ .parent = s.parent, .slot = t, .full = false });
    expectBoost("boosted block", &s.tr, block);

    const weak = @as(u64, state_increments) * tree.unit < fraction(total, chain.REORG_HEAD_WEIGHT_THRESHOLD);
    p.equal("boost", if (weak) 0 else fraction(total, chain.PROPOSER_SCORE_BOOST), s.tr.weight(Tree.node(block, .pending)));
    return if (weak) .weak else .not_weak;
}

const Equivocation = enum { parent_from_older_slot, other_proposer, other_slot, after_deadline, in_next_slot, withheld };

fn equivocationWithholdsBoost() Equivocation {
    const older = p.array("two_slots_before", u32, 2);
    const arrives_next_slot = p.symbol("second_arrives_in_next_slot", u32);
    p.assume(older[0] <= 1 and older[1] <= 1 and arrives_next_slot <= 1);
    const parent_slot = if (older[0] == 1) t - 2 else t - 1;
    const second_slot = if (older[1] == 1) t - 2 else t - 1;
    const arrival_slot = if (arrives_next_slot == 1) second_slot + 1 else second_slot;
    const other_proposer = p.symbol("other_proposer", u32);
    const arrival_ms = p.symbol("second_arrival_ms", u32);
    p.assume(other_proposer <= 1 and arrival_ms < tree.slot_ms);
    tree.increments = @splat(32);
    const total = tree.validator_count * 32 * tree.unit;

    var tr: Tree = .init();
    var parent: u8 = undefined;
    var block: u8 = undefined;
    for ([_]u64{ t - 2, t - 1, t }) |slot| {
        tr.tick(slotStart(slot));
        if (slot == parent_slot) parent = tr.add(.{ .parent = 0, .slot = slot, .full = false, .proposer = 7 });
        if (slot == t) block = tr.add(.{ .parent = parent, .slot = t, .full = false });
        if (slot == arrival_slot) {
            tr.tick(slotStart(slot) + arrival_ms);
            _ = tr.add(.{ .parent = 0, .slot = second_slot, .full = false, .proposer = 7 + @as(u64, other_proposer) });
        }
    }
    expectBoost("boosted block", &tr, block);

    const outcome: Equivocation = if (older[0] == 1)
        .parent_from_older_slot
    else if (other_proposer == 1)
        .other_proposer
    else if (older[1] == 1)
        .other_slot
    else if (arrives_next_slot == 1)
        .in_next_slot
    else if (arrival_ms >= ptc_due_ms)
        .after_deadline
    else
        .withheld;
    const score = if (outcome == .withheld) 0 else fraction(total, chain.PROPOSER_SCORE_BOOST);
    p.equal("weight of the boosted block", score, tr.weight(Tree.node(block, .pending)));
    p.equal("weight of its parent", score, tr.weight(Tree.node(parent, .pending)));
    return outcome;
}

const Head = enum { applied_child, applied_sibling, withheld_child, withheld_sibling, withheld_changes_head };

fn boostDecidesHead() Head {
    tree.increments = @splat(2048);
    const total = symbolicBalances(&.{ 0, 1 });
    var s = equivocatingSiblings(.init(), &.{ .{ .validator = 0, .block = 1 }, .{ .validator = 1, .block = 2 } });
    const child = s.tr.add(.{ .parent = s.parent, .slot = t, .full = false });
    expectBoost("boosted block", &s.tr, child);

    const score = fraction(total, chain.PROPOSER_SCORE_BOOST);
    const applied = gwei(0) >= fraction(total, chain.REORG_HEAD_WEIGHT_THRESHOLD);
    const parent_weight = if (applied) gwei(0) + score else gwei(0);
    // The sibling has the greater root, so it wins a tie.
    const child_wins = parent_weight > gwei(1);
    p.equal("head", if (child_wins) child else s.second, s.tr.head().block);
    p.equal("parent weight", parent_weight, s.tr.weight(Tree.node(s.parent, .pending)));
    p.equal("sibling weight", gwei(1), s.tr.weight(Tree.node(s.second, .pending)));
    if (applied) return if (child_wins) .applied_child else .applied_sibling;
    if (child_wins) return .withheld_child;
    return if (gwei(0) + score > gwei(1)) .withheld_changes_head else .withheld_sibling;
}

fn expectProposerHead(tr: *Tree, head: tree.Node, slot: u64, reorg: bool) void {
    const expected = if (reorg) tr.parentNode(@intCast(head.block)) else head;
    const actual = fc.proposer_head.getProposerHead(&tr.store, head, slot) catch unreachable;
    p.equal("block to build on", expected.block, actual.block);
    p.equal("payload status to build on", @backingInt(expected.payload_status), @backingInt(actual.payload_status));
}

const LateHead = enum { reorged, head_on_time, parent_at_threshold, parent_below_threshold, proposal_after_cutoff };

fn lateWeakHeadIsReorged() LateHead {
    // With 1900 increments elsewhere, 100 increments of votes are exactly the parent threshold.
    tree.increments = .{ 0, 1, 1900, 0 };
    const total = symbolicBalances(&.{0});
    const arrival_ms = p.symbol("head_arrival_ms", u32);
    const proposal_ms = p.symbol("proposal_ms", u32);
    p.assume(arrival_ms < tree.slot_ms and proposal_ms < tree.slot_ms);

    var tr: Tree = .init();
    tr.tick(slotStart(t - 2));
    const parent = tr.add(.{ .parent = 0, .slot = t - 2, .full = false });
    tr.deliver(parent);
    tr.tick(slotStart(t - 1));
    tr.vote(0, parent, t - 2, false);
    tr.tick(slotStart(t - 1) + arrival_ms);
    const head = tr.add(.{ .parent = parent, .slot = t - 1, .full = true });
    tr.tick(slotStart(t));
    tr.vote(1, head, t - 1, false);
    tr.tick(slotStart(t) + proposal_ms);

    const late = arrival_ms >= attestation_due_ms;
    const on_time = proposal_ms <= reorg_cutoff_ms;
    const parent_votes = gwei(0) + gwei(1);
    const parent_threshold = fraction(total, chain.REORG_PARENT_WEIGHT_THRESHOLD);
    expectProposerHead(&tr, Tree.node(head, .empty), t, late and on_time and parent_votes > parent_threshold);
    if (!late) return .head_on_time;
    if (!on_time) return .proposal_after_cutoff;
    if (parent_votes == parent_threshold) return .parent_at_threshold;
    return if (parent_votes < parent_threshold) .parent_below_threshold else .reorged;
}

const FailedCondition = enum(u32) { none, late, ffg_competitive, finalization, parent_slot, proposal_slot, weak };
const Reorg = enum { reorged, kept, reorged_by_equivocation, kept_despite_equivocation };

fn reorgConditions() Reorg {
    const failed: FailedCondition = @fromBackingInt(@intCast(tree.choose("failed_condition", @typeInfo(FailedCondition).@"enum".field_names.len)));
    const equivocation = tree.choose("proposer_equivocates", 2) == 1;
    tree.increments = @splat(32);
    // Finality is two epochs old at `t`, which is still allowed.
    const slot = if (failed == .finalization) t + SPE else t;
    const parent_slot = if (failed == .parent_slot) slot - 3 else slot - 2;

    var tr: Tree = .init();
    tr.tick(slotStart(parent_slot));
    const parent = tr.add(.{ .parent = 0, .slot = parent_slot, .full = false });
    tr.tick(slotStart(slot - 1));
    tr.vote(0, parent, parent_slot, false);
    if (failed != .late) tr.tick(slotStart(slot - 1) + attestation_due_ms);
    const newer: tree.Checkpoint = .{ .epoch = slot / SPE - 1, .root = tree.rootOf(0) };
    const head = tr.add(.{ .parent = parent, .slot = slot - 1, .full = false, .proposer = 7, .unrealized_justified = if (failed == .ffg_competitive) newer else null });
    if (equivocation) _ = tr.add(.{ .parent = parent, .slot = slot - 1, .full = false, .proposer = 7 });
    tr.tick(slotStart(slot));
    if (failed == .weak) tr.vote(1, head, slot - 1, false);
    const proposal_slot = if (failed == .proposal_slot) slot + 1 else slot;
    tr.tick(slotStart(proposal_slot));

    const by_equivocation = equivocation and failed != .weak and failed != .proposal_slot;
    expectProposerHead(&tr, Tree.node(head, .empty), proposal_slot, failed == .none or by_equivocation);
    if (failed == .none) return .reorged;
    if (by_equivocation) return .reorged_by_equivocation;
    return if (equivocation) .kept_despite_equivocation else .kept;
}
