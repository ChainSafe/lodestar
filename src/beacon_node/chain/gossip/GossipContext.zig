//! What gossip workers validate against, built by the chain thread from its head state and
//! published through a `Publisher`. Workers never touch the node pool or a `BeaconState`.
//!
//! Immutable once published. The epoch cache's shufflings and sync committee cache are shared
//! by reference count rather than copied; the epoch cache replaces them with new ones instead of
//! changing them in place, so a published one never changes under a worker.

const std = @import("std");
const consensus_types = @import("consensus_types");
const preset = @import("preset").preset;
const state_transition = @import("state_transition");
const CachedBeaconState = state_transition.CachedBeaconState;
const EpochShufflingRc = state_transition.EpochShufflingRc;
const EpochShuffling = @typeInfo(@FieldType(EpochShufflingRc, "instance")).pointer.child;
const SyncCommitteeCacheRc = state_transition.SyncCommitteeCacheRc;
const Projection = @import("Projection.zig");
const SeenCaches = @import("SeenCaches.zig");

const GossipContext = @This();

pub const proposer_lookahead_len = consensus_types.fulu.ProposerLookahead.length;

allocator: std.mem.Allocator,
/// Slot of the head state.
slot: u64,
/// Epoch of the head state, the state epoch for signature domains.
epoch: u64,
previous_shuffling: *EpochShufflingRc,
current_shuffling: *EpochShufflingRc,
previous_decision_root: [32]u8,
current_decision_root: [32]u8,
next_decision_root: [32]u8,
sync_committee: *SyncCommitteeCacheRc,
/// Proposers of `epoch` and the epochs after it, as in the state.
proposer_lookahead: [proposer_lookahead_len]u64,
projection: Projection,
seen_previous: *SeenCaches,
seen_current: *SeenCaches,

/// Chain thread only. Takes ownership of `projection` on success. `seen_previous` and
/// `seen_current` are the caches of the previous and current epoch.
pub fn create(
    allocator: std.mem.Allocator,
    head: *CachedBeaconState,
    projection: Projection,
    seen_previous: *SeenCaches,
    seen_current: *SeenCaches,
) !*GossipContext {
    const epoch_cache = head.epoch_cache;
    std.debug.assert(seen_current.epoch == epoch_cache.epoch);
    std.debug.assert(seen_previous.epoch + 1 == epoch_cache.epoch);

    var proposer_lookahead: [proposer_lookahead_len]u64 = undefined;
    try head.state.proposerLookaheadInto(&proposer_lookahead);
    const slot = try head.state.slot();

    const self = try allocator.create(GossipContext);
    self.* = .{
        .allocator = allocator,
        .slot = slot,
        .epoch = epoch_cache.epoch,
        .previous_shuffling = epoch_cache.previous_shuffling.ref(),
        .current_shuffling = epoch_cache.current_shuffling.ref(),
        .previous_decision_root = epoch_cache.previous_decision_root,
        .current_decision_root = epoch_cache.current_decision_root,
        .next_decision_root = epoch_cache.next_decision_root,
        .sync_committee = epoch_cache.current_sync_committee_indexed.ref(),
        .proposer_lookahead = proposer_lookahead,
        .projection = projection,
        .seen_previous = seen_previous.ref(),
        .seen_current = seen_current.ref(),
    };
    return self;
}

/// Chain thread only.
pub fn deinit(self: *GossipContext) void {
    self.previous_shuffling.unref();
    self.current_shuffling.unref();
    self.sync_committee.unref();
    self.seen_previous.unref();
    self.seen_current.unref();
    self.projection.deinit(self.allocator);
    self.allocator.destroy(self);
}

pub fn seen(self: *const GossipContext, epoch: u64) ?*SeenCaches {
    if (epoch == self.epoch) return self.seen_current;
    if (epoch + 1 == self.epoch) return self.seen_previous;
    return null;
}

pub fn decisionRoot(self: *const GossipContext, epoch: u64) ?[32]u8 {
    if (epoch == self.epoch) return self.current_decision_root;
    if (epoch + 1 == self.epoch) return self.previous_decision_root;
    return null;
}

/// The root the proposers of `epoch` in the lookahead depend on.
pub fn proposerDecisionRoot(self: *const GossipContext, epoch: u64) ?[32]u8 {
    if (epoch == self.epoch) return self.current_decision_root;
    if (epoch == self.epoch + 1) return self.next_decision_root;
    return null;
}

pub fn shuffling(self: *const GossipContext, epoch: u64) ?*const EpochShuffling {
    if (epoch == self.epoch) return self.current_shuffling.get();
    if (epoch + 1 == self.epoch) return self.previous_shuffling.get();
    return null;
}

pub fn proposerAt(self: *const GossipContext, slot: u64) ?u64 {
    const epoch = slot / preset.SLOTS_PER_EPOCH;
    if (epoch < self.epoch) return null;
    const index = (epoch - self.epoch) * preset.SLOTS_PER_EPOCH + slot % preset.SLOTS_PER_EPOCH;
    if (index >= proposer_lookahead_len) return null;
    return self.proposer_lookahead[@intCast(index)];
}
