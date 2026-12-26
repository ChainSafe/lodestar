//! Spec "Proposer head and reorg helpers": `get_proposer_head` and the checks it combines.
//! Fulu drops the `is_shuffling_stable` check.

const std = @import("std");
const preset = @import("preset").preset;
const state_transition = @import("state_transition");
const computeEpochAtSlot = state_transition.computeEpochAtSlot;
const store_mod = @import("store.zig");
const head_mod = @import("head.zig");
const Store = store_mod.Store;
const ForkChoiceNode = store_mod.ForkChoiceNode;
const BlockIndex = store_mod.BlockIndex;
const NO_BLOCK = store_mod.NO_BLOCK;
const Slot = store_mod.Slot;
const Root = store_mod.Root;

pub const Error = error{ UnknownBlock, UnknownParent, ProposerBoostNotWornOff };

/// Why `get_proposer_head` keeps the head, in the order `decide` checks them.
pub const KeepReason = enum {
    head_timely,
    shuffling_not_stable,
    not_ffg_competitive,
    finalization_not_ok,
    parent_not_previous_slot,
    not_proposing_on_time,
    not_proposing_next_slot,
    proposer_boost_not_worn_off,
    head_not_weak,
    parent_not_strong,
};

pub const Decision = union(enum) {
    /// Build on the parent node: the head is reorged out.
    reorg: ForkChoiceNode,
    keep: KeepReason,
};

/// Spec `get_proposer_head`: the node to build on at `slot`, proposing at the store's time.
pub fn getProposerHead(store: *Store, head: ForkChoiceNode, slot: Slot) !ForkChoiceNode {
    if (std.mem.eql(u8, &store.proposer_boost_root, &store.blockRoot(head.block))) return error.ProposerBoostNotWornOff;
    return switch (try decide(store, head, slot, store.timeIntoSlotMs())) {
        .reorg => |parent_node| parent_node,
        .keep => head,
    };
}

/// `get_proposer_head` that also reports the first check that keeps the head.
/// - Proposes `time_into_slot_ms` into the current slot instead of ticking, so the store's
///   clock and head cache stay as they are.
/// - Where the spec asserts that the proposer boost has worn off, this returns it as a keep
///   reason like the others.
pub fn decide(store: *Store, head: ForkChoiceNode, slot: Slot, time_into_slot_ms: u64) !Decision {
    try head_mod.ensureComputed(store);
    const slots = store.blocks.items(.slot);
    const parent = store.blocks.items(.parent)[head.block];
    if (parent == NO_BLOCK) return error.UnknownParent;
    const parent_node: ForkChoiceNode = .{ .block = parent, .payload_status = store.blocks.items(.parent_payload_status)[head.block] };

    const current_time_ok = slots[head.block] + 1 == slot;
    const boost_worn_off = !std.mem.eql(u8, &store.proposer_boost_root, &store.blockRoot(head.block));
    if (current_time_ok and boost_worn_off and isProposerEquivocation(store, head.block) and try head_mod.isHeadWeak(store, head.block)) {
        return .{ .reorg = parent_node };
    }

    if (!isHeadLate(store, head.block)) return .{ .keep = .head_timely };
    if (!(store.config.forkSeq(slot).gte(.fulu) or isShufflingStable(slot))) return .{ .keep = .shuffling_not_stable };
    if (!isFfgCompetitive(store, head.block, parent)) return .{ .keep = .not_ffg_competitive };
    if (!isFinalizationOk(store, slot)) return .{ .keep = .finalization_not_ok };
    if (slots[parent] + 1 != slots[head.block]) return .{ .keep = .parent_not_previous_slot };
    if (!isProposingOnTime(store, time_into_slot_ms)) return .{ .keep = .not_proposing_on_time };
    if (!current_time_ok) return .{ .keep = .not_proposing_next_slot };
    if (!boost_worn_off) return .{ .keep = .proposer_boost_not_worn_off };
    if (!try head_mod.isHeadWeak(store, head.block)) return .{ .keep = .head_not_weak };
    if (!head_mod.isParentStrong(store, head.block)) return .{ .keep = .parent_not_strong };
    return .{ .reorg = parent_node };
}

/// Predict `get_proposer_head` before the slot ends, projecting queued votes with
/// `slot < head.slot + 1` onto `is_head_weak` and `is_parent_strong` without mutating
/// the store's clock, queue, or latest votes.
/// - `current_slot` is the caller's slot (`head.slot` during the head's slot, or `head.slot + 1`
///   if already in the proposal slot).
/// - Block-only checks run before any queue scan so timely non-equivocating heads return O(1).
pub fn predict(store: *Store, head: ForkChoiceNode, current_slot: Slot, time_into_slot_ms: u64) !Decision {
    const slots = store.blocks.items(.slot);
    const parent = store.blocks.items(.parent)[head.block];
    if (parent == NO_BLOCK) return error.UnknownParent;
    const parent_node: ForkChoiceNode = .{ .block = parent, .payload_status = store.blocks.items(.parent_payload_status)[head.block] };

    const proposal_slot = slots[head.block] + 1;
    const current_time_ok = slots[head.block] == current_slot or
        (proposal_slot == current_slot and isProposingOnTimeAtSlot(store, time_into_slot_ms, current_slot));

    var projected: ?head_mod.ProjectedReorgWeights = null;
    if (current_time_ok and isProposerEquivocation(store, head.block)) {
        try head_mod.ensureComputed(store);
        const weights = try head_mod.projectedReorgWeights(store, head.block, parent, proposal_slot);
        const head_threshold = store.committeeFraction(store.config.chain.REORG_HEAD_WEIGHT_THRESHOLD);
        if (weights.head_weight < head_threshold) return .{ .reorg = parent_node };
        projected = weights;
    }

    if (!isHeadLate(store, head.block)) return .{ .keep = .head_timely };
    if (!(store.config.forkSeq(proposal_slot).gte(.fulu) or isShufflingStable(proposal_slot))) return .{ .keep = .shuffling_not_stable };
    if (!isFfgCompetitive(store, head.block, parent)) return .{ .keep = .not_ffg_competitive };
    if (!isFinalizationOkForPrediction(store, proposal_slot)) return .{ .keep = .finalization_not_ok };
    if (slots[parent] + 1 != slots[head.block]) return .{ .keep = .parent_not_previous_slot };
    if (!current_time_ok) {
        return .{ .keep = if (proposal_slot == current_slot) .not_proposing_on_time else .not_proposing_next_slot };
    }

    const weights = projected orelse blk: {
        try head_mod.ensureComputed(store);
        break :blk try head_mod.projectedReorgWeights(store, head.block, parent, proposal_slot);
    };
    const head_threshold = store.committeeFraction(store.config.chain.REORG_HEAD_WEIGHT_THRESHOLD);
    if (weights.head_weight >= head_threshold) return .{ .keep = .head_not_weak };
    // Pre-Gloas aggregates are due at 6667 bps (same as prepareNextSlot), so non-proposing nodes
    // lack slot N's aggregates at prediction time; enforce the parent-strong gate from Gloas on
    // (aggregates due at 5000 bps).
    if (store.config.forkSeq(slots[head.block]).gte(.gloas)) {
        const parent_threshold = store.committeeFraction(store.config.chain.REORG_PARENT_WEIGHT_THRESHOLD);
        if (weights.parent_weight <= parent_threshold) return .{ .keep = .parent_not_strong };
    }
    return .{ .reorg = parent_node };
}

/// Spec `is_head_late`.
pub fn isHeadLate(store: *const Store, block: BlockIndex) bool {
    return !store.blocks.items(.timely)[block][store_mod.ATTESTATION_TIMELINESS_INDEX];
}

/// Spec `is_shuffling_stable`.
pub fn isShufflingStable(slot: Slot) bool {
    return slot % preset.SLOTS_PER_EPOCH != 0;
}

/// Spec `is_ffg_competitive`.
pub fn isFfgCompetitive(store: *const Store, block: BlockIndex, parent: BlockIndex) bool {
    const unrealized = store.blocks.items(.unrealized_justified_checkpoint);
    return store_mod.checkpointEql(unrealized[block], unrealized[parent]);
}

/// Spec `is_finalization_ok`.
pub fn isFinalizationOk(store: *const Store, slot: Slot) bool {
    const epochs_since_finalization = computeEpochAtSlot(slot) -| store.finalized_checkpoint.epoch;
    return epochs_since_finalization <= store.config.chain.REORG_MAX_EPOCHS_SINCE_FINALIZATION;
}

/// Mirrors `isFinalizationOk` at `proposal_slot`, accounting for the unrealized finalized
/// checkpoint pull-up that `on_tick` runs when crossing into a new epoch. Thresholds and weights
/// still use the current justified balances so they stay consistent with applied scores.
fn isFinalizationOkForPrediction(store: *const Store, proposal_slot: Slot) bool {
    const finalized_epoch = if (computeEpochAtSlot(proposal_slot) > store.currentEpoch())
        @max(store.finalized_checkpoint.epoch, store.unrealized_finalized_checkpoint.epoch)
    else
        store.finalized_checkpoint.epoch;
    const epochs_since_finalization = computeEpochAtSlot(proposal_slot) -| finalized_epoch;
    return epochs_since_finalization <= store.config.chain.REORG_MAX_EPOCHS_SINCE_FINALIZATION;
}

/// Spec `is_proposing_on_time`, at `time_into_slot_ms` instead of the store's time.
pub fn isProposingOnTime(store: *const Store, time_into_slot_ms: u64) bool {
    return time_into_slot_ms <= store.proposerReorgCutoffMs();
}

fn isProposingOnTimeAtSlot(store: *const Store, time_into_slot_ms: u64, slot: Slot) bool {
    const cutoff = store.config.getSlotComponentDurationMs(store.config.forkSeq(slot), store.config.chain.PROPOSER_REORG_CUTOFF_BPS);
    return time_into_slot_ms <= cutoff;
}

/// Spec `is_proposer_equivocation`.
pub fn isProposerEquivocation(store: *const Store, block: BlockIndex) bool {
    const slots = store.blocks.items(.slot);
    const proposers = store.blocks.items(.proposer_index);
    var matching: usize = 0;
    for (slots, proposers) |slot, proposer| {
        if (slot == slots[block] and proposer == proposers[block]) matching += 1;
    }
    return matching > 1;
}

test {
    _ = @import("proposer_head_test.zig");
}
