const std = @import("std");
const Checkpoint = @import("consensus_types").phase0.Checkpoint.Type;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const processJustificationAndFinalization = @import("../epoch/process_justification_and_finalization.zig").processJustificationAndFinalization;
const computeJustificationAndFinalization = @import("../epoch/process_justification_and_finalization.zig").computeJustificationAndFinalization;
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const c = @import("constants");
const attesting_set = @import("./attesting_set.zig");
const BeaconState = @import("fork_types").BeaconState;
const buildSlashingsCacheIfNeeded = @import("../cache/slashings_cache.zig").buildFromStateIfNeeded;

const TIMELY_TARGET = 1 << c.TIMELY_TARGET_FLAG_INDEX;

pub const UnrealizedCheckpoints = struct {
    justified_checkpoint: Checkpoint,
    finalized_checkpoint: Checkpoint,
};
const Node = @import("persistent_merkle_tree").Node;

/// Compute on-the-fly justified / finalized checkpoints.
///   - For phase0, we need to create the cache through beforeProcessEpoch
///   - For other forks, use the progressive balances inside EpochCache
pub fn computeUnrealizedCheckpoints(allocator: std.mem.Allocator, io: std.Io, cached_state: *CachedBeaconState) !UnrealizedCheckpoints {
    // For phase0, we need to create the cache through beforeProcessEpoch
    if (cached_state.state.forkSeq() == .phase0) {
        // Clone state to mutate below         true = do not transfer cache
        const cloned_state = try cached_state.clone(allocator, .{ .transfer_cache = false });
        defer allocator.destroy(cloned_state);
        defer cloned_state.deinit();

        var epoch_transition_cache = try EpochTransitionCache.init(
            allocator,
            io,
            cloned_state.config,
            cloned_state.epoch_cache,
            cloned_state.state,
        );
        defer epoch_transition_cache.deinit();

        switch (cloned_state.state.forkSeq()) {
            inline else => |fork| {
                try processJustificationAndFinalization(
                    fork,
                    cloned_state.state.castToFork(fork),
                    &epoch_transition_cache,
                    null,
                );
            },
        }

        var justified: Checkpoint = undefined;
        try cloned_state.state.currentJustifiedCheckpoint(&justified);
        var finalized: Checkpoint = undefined;
        try cloned_state.state.finalizedCheckpoint(&finalized);

        return .{
            .justified_checkpoint = justified,
            .finalized_checkpoint = finalized,
        };
    }

    // For other forks, use the progressive balances inside EpochCache
    const epoch_cache = cached_state.epoch_cache;
    const current_epoch = epoch_cache.epoch;

    // same logic to processJustificationAndFinalization
    if (current_epoch <= GENESIS_EPOCH + 1) {
        var justified: Checkpoint = undefined;
        try cached_state.state.currentJustifiedCheckpoint(&justified);
        var finalized: Checkpoint = undefined;
        try cached_state.state.finalizedCheckpoint(&finalized);
        return .{
            .justified_checkpoint = justified,
            .finalized_checkpoint = finalized,
        };
    }

    var total_active_balance = epoch_cache.total_active_balance_increments;
    // minimum of total progressive unslashed balance should be 1
    var previous_epoch_target_balance = @max(epoch_cache.previous_target_unslashed_balance_increments, 1);
    var current_epoch_target_balance = @max(epoch_cache.current_target_unslashed_balance_increments, 1);

    // [Modified in PQ:EIP8558] Epoch processing justifies on the core only (`IzarEpochData`), while the
    // progressive balances count the whole attesting set, orbit included. Weigh the same balances here.
    if (cached_state.state.forkSeq() == .izar) {
        const balances = try computeIzarCoreBalances(allocator, cached_state, cached_state.state.castToFork(.izar), current_epoch);
        total_active_balance = balances.current_core;
        previous_epoch_target_balance = balances.previous_core_target;
        current_epoch_target_balance = balances.current_core_target;
    }

    const result = switch (cached_state.state.forkSeq()) {
        inline else => |fork| try computeJustificationAndFinalization(
            fork,
            cached_state.state.castToFork(fork),
            total_active_balance,
            previous_epoch_target_balance,
            current_epoch_target_balance,
            null,
        ),
    };

    return .{
        .justified_checkpoint = result.current_justified_checkpoint,
        .finalized_checkpoint = result.finalized_checkpoint,
    };
}

/// The balances `processJustificationAndFinalization` weighs from Izar, in effective balance increments,
/// each at least 1: the current epoch's core and its unslashed target voters, and the unslashed target
/// voters of the previous epoch's core.
const CoreBalances = struct {
    current_core: u64,
    previous_core_target: u64,
    current_core_target: u64,
};

fn computeIzarCoreBalances(
    allocator: std.mem.Allocator,
    cached_state: *CachedBeaconState,
    state: *BeaconState(.izar),
    current_epoch: u64,
) !CoreBalances {
    const previous_epoch = if (current_epoch == GENESIS_EPOCH) GENESIS_EPOCH else current_epoch - 1;

    var current_set = try attesting_set.readAttestingSet(allocator, state, current_epoch);
    defer current_set.deinit(allocator);
    // Same as `IzarEpochData`: a state that no longer holds the previous epoch's set has no previous votes
    var previous_set: ?attesting_set.AttestingSet = attesting_set.readAttestingSet(allocator, state, previous_epoch) catch |err| switch (err) {
        error.AttestingSetNotFound => if (previous_epoch != current_epoch) null else return err,
        else => return err,
    };
    defer if (previous_set) |*set| set.deinit(allocator);

    var previous_participation_view = try state.previousEpochParticipation();
    const previous_participation = try previous_participation_view.getAll(allocator);
    defer allocator.free(previous_participation);
    var current_participation_view = try state.currentEpochParticipation();
    const current_participation = try current_participation_view.getAll(allocator);
    defer allocator.free(current_participation);

    // The cache is empty on a state that has not processed a block since it was loaded
    try buildSlashingsCacheIfNeeded(allocator, state, &cached_state.slashings_cache);

    return sumCoreBalances(
        if (previous_set) |set| set.core else &[_]u64{},
        current_set.core,
        previous_participation,
        current_participation,
        cached_state.epoch_cache.effective_balance_increments.get().items,
        &cached_state.slashings_cache,
    );
}

/// `is_slashed` is anything with `isSlashed(index) bool`, e.g. the `SlashingsCache`.
fn sumCoreBalances(
    previous_core: []const u64,
    current_core: []const u64,
    previous_participation: []const u8,
    current_participation: []const u8,
    effective_balance_increments: []const u16,
    is_slashed: anytype,
) !CoreBalances {
    var current_core_balance: u64 = 0;
    var current_core_target: u64 = 0;
    for (current_core) |index| {
        if (index >= effective_balance_increments.len or index >= current_participation.len) return error.InvalidAttestingSetIndex;
        const increment = effective_balance_increments[@intCast(index)];
        current_core_balance += increment;
        if (current_participation[@intCast(index)] & TIMELY_TARGET != 0 and !is_slashed.isSlashed(index)) {
            current_core_target += increment;
        }
    }
    var previous_core_target: u64 = 0;
    for (previous_core) |index| {
        if (index >= effective_balance_increments.len or index >= previous_participation.len) return error.InvalidAttestingSetIndex;
        if (previous_participation[@intCast(index)] & TIMELY_TARGET != 0 and !is_slashed.isSlashed(index)) {
            previous_core_target += effective_balance_increments[@intCast(index)];
        }
    }
    return .{
        .current_core = @max(1, current_core_balance),
        .previous_core_target = @max(1, previous_core_target),
        .current_core_target = @max(1, current_core_target),
    };
}

const TestSlashed = struct {
    slashed: []const u64,
    pub fn isSlashed(self: TestSlashed, index: u64) bool {
        return std.mem.indexOfScalar(u64, self.slashed, index) != null;
    }
};

test "sumCoreBalances weighs only the core, like epoch processing at Izar" {
    const target: u8 = TIMELY_TARGET;
    const no_slashed = TestSlashed{ .slashed = &.{} };

    // Validators 0-3 are the core of both epochs, 4-5 the orbit (not passed in): their target votes must not count
    const increments = [_]u16{ 32, 32, 32, 32, 32, 32 };
    // previous epoch: core 0 and 1 voted target, orbit 4 and 5 too
    const previous_participation = [_]u8{ target, target, 0, 0, target, target };
    // current epoch: core 0, 1, 2 voted target, but 2 is slashed; orbit 4 and 5 voted
    const current_participation = [_]u8{ target, target, target, 0, target, target };
    const core = [_]u64{ 0, 1, 2, 3 };

    const balances = try sumCoreBalances(&core, &core, &previous_participation, &current_participation, &increments, TestSlashed{ .slashed = &.{2} });
    try std.testing.expectEqual(@as(u64, 4 * 32), balances.current_core);
    try std.testing.expectEqual(@as(u64, 2 * 32), balances.previous_core_target);
    try std.testing.expectEqual(@as(u64, 2 * 32), balances.current_core_target);
    // 2/4 of the core is below 2/3, although 4/6 of the attesting set voted target in both epochs
    try std.testing.expect(balances.current_core_target * 3 < balances.current_core * 2);

    // Each balance is at least 1
    const empty = [_]u64{};
    const zeros = [_]u8{ 0, 0 };
    const two = [_]u16{ 32, 32 };
    try std.testing.expectEqual(
        CoreBalances{ .current_core = 1, .previous_core_target = 1, .current_core_target = 1 },
        try sumCoreBalances(&empty, &empty, &zeros, &zeros, &two, no_slashed),
    );

    // An index outside the registry is rejected
    const out_of_range = [_]u64{2};
    try std.testing.expectError(error.InvalidAttestingSetIndex, sumCoreBalances(&empty, &out_of_range, &zeros, &zeros, &two, no_slashed));
}
