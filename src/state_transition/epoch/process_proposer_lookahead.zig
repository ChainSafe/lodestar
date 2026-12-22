const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const ssz = @import("consensus_types");
const preset = @import("preset").preset;
const c = @import("constants");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const EpochShufflingRc = @import("../utils/epoch_shuffling.zig").EpochShufflingRc;
const computeEpochShufflingForFork = @import("../utils/epoch_shuffling.zig").computeEpochShufflingForFork;
const ValidatorIndex = ssz.primitive.ValidatorIndex.Type;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const seed_utils = @import("../utils/seed.zig");
const getSeed = seed_utils.getSeed;
const computeProposers = seed_utils.computeProposers;
const FLAG_UNSLASHED = @import("../utils/attester_status.zig").FLAG_UNSLASHED;

/// Updates `proposer_lookahead` during epoch processing.
/// Shifts out the oldest epoch and appends the new epoch at the end.
/// Uses active indices from the epoch transition cache for the new epoch.
/// Before Izar only: the committees of Izar follow the attesting set, which `processAttestingSetUpdate` shuffles.
pub fn startProposerLookaheadShuffling(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    epoch_transition_cache: *EpochTransitionCache,
) !void {
    if (comptime fork.gte(.izar)) @compileError("the committees of Izar follow the attesting set, see processAttestingSetUpdate");
    const current_epoch = computeEpochAtSlot(try state.slot());
    const new_epoch = current_epoch + preset.MIN_SEED_LOOKAHEAD + 1;
    var seed: [32]u8 = undefined;
    try getSeed(fork, state, new_epoch, c.DOMAIN_BEACON_ATTESTER, &seed);
    try epoch_transition_cache.startShuffling(epoch_cache.allocator, io, seed, new_epoch);
}

pub fn processProposerLookahead(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    epoch_transition_cache: *EpochTransitionCache,
    diag: ?*Diagnostics,
) !void {
    var proposer_lookahead: [ssz.fulu.ProposerLookahead.length]u64 = undefined;
    try state.proposerLookaheadInto(&proposer_lookahead);

    const lookahead_epochs = preset.MIN_SEED_LOOKAHEAD + 1;
    const last_epoch_start = (lookahead_epochs - 1) * preset.SLOTS_PER_EPOCH;

    // Shift out proposers in the first epoch
    @memmove(
        proposer_lookahead[0..last_epoch_start],
        proposer_lookahead[preset.SLOTS_PER_EPOCH..],
    );

    // Fill in the last epoch with new proposer indices
    // The new epoch is current_epoch + MIN_SEED_LOOKAHEAD + 1 = current_epoch + 2
    const current_epoch = computeEpochAtSlot(try state.slot());
    const new_epoch = current_epoch + preset.MIN_SEED_LOOKAHEAD + 1;

    // Active indices for the new epoch come from the epoch transition cache
    // (computed during beforeProcessEpoch for current_epoch + 2)
    const active_indices = epoch_transition_cache.next_shuffling_active_indices;
    const effective_balance_increments = epoch_cache.getEffectiveBalanceIncrements();

    var seed: [32]u8 = undefined;
    try getSeed(fork, state, new_epoch, c.DOMAIN_BEACON_PROPOSER, &seed);

    const eligible_proposers = epoch_transition_cache.index_scratch;
    var eligible_len: usize = 0;
    if (comptime fork.gte(.gloas)) {
        std.debug.assert(eligible_proposers.len >= active_indices.len);
        for (active_indices) |index| {
            if (epoch_transition_cache.flags[index] & FLAG_UNSLASHED != 0) {
                eligible_proposers[eligible_len] = index;
                eligible_len += 1;
            }
        }
    }

    try computeProposers(
        fork,
        io,
        seed,
        new_epoch,
        if (comptime fork.gte(.gloas)) eligible_proposers[0..eligible_len] else active_indices,
        effective_balance_increments,
        proposer_lookahead[last_epoch_start..],
        diag,
    );

    try state.setProposerLookahead(&proposer_lookahead);

    // From Izar processAttestingSetUpdate computes the shuffling of the new epoch from its attesting set
    if (comptime fork.gte(.izar)) return;

    // Selection needs the unshuffled active indices, not the shuffle result, so join last to let
    // them overlap.
    const next_shuffling = blk: {
        if (epoch_transition_cache.shuffling_job != null) {
            break :blk try epoch_transition_cache.joinShuffling(diag);
        }
        const shuffling_active_indices = try epoch_cache.allocator.alloc(u32, active_indices.len);
        errdefer epoch_cache.allocator.free(shuffling_active_indices);
        @memmove(shuffling_active_indices, active_indices);
        break :blk try computeEpochShufflingForFork(
            fork,
            epoch_cache.allocator,
            io,
            state,
            shuffling_active_indices,
            new_epoch,
        );
    };
    const next_shuffling_rc = blk: {
        errdefer next_shuffling.deinit();
        break :blk try EpochShufflingRc.create(epoch_cache.allocator, next_shuffling);
    };
    epoch_transition_cache.next_shuffling = next_shuffling_rc;
}

test {
    _ = @import("process_proposer_lookahead_test.zig");
}
