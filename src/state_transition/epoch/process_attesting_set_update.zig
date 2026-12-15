const std = @import("std");
const Allocator = std.mem.Allocator;
const preset = @import("preset").preset;
const c = @import("constants");
const ct = @import("consensus_types");
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const EpochShufflingRc = @import("../utils/epoch_shuffling.zig").EpochShufflingRc;
const computeEpochShufflingForFork = @import("../utils/epoch_shuffling.zig").computeEpochShufflingForFork;
const getSeed = @import("../utils/seed.zig").getSeed;
const getBalanceChurnLimit = @import("../utils/validator.zig").getBalanceChurnLimit;
const isActiveValidator = @import("../utils/validator.zig").isActiveValidator;
const isInInactivityLeak = @import("inactivity_leak.zig").isInInactivityLeak;
const attesting_set = @import("../utils/attesting_set.zig");
const CoreRank = attesting_set.CoreRank;

const Validator = ct.izar.Validator.Type;

/// `process_attesting_set_update`: fixes the attesting set of the epoch after next, and the
/// shuffling of that epoch, which the committees and the payload timeliness committees of the
/// lookahead read.
pub fn processAttestingSetUpdate(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(.izar),
    cache: *EpochTransitionCache,
) !void {
    const current_epoch = epoch_cache.epoch;
    const epoch = current_epoch + preset.MIN_SEED_LOOKAHEAD + 1;

    var validators_view = try state.validators();
    try validators_view.commit();
    const validators = try validators_view.getAllReadonlyValues(allocator);
    defer allocator.free(validators);

    var seed: [32]u8 = undefined;
    try getSeed(.izar, state, epoch, c.DOMAIN_ORBIT, &seed);

    const core = try computeCoreIndicesAndUpdateChurn(allocator, config, state, validators, &seed, current_epoch, epoch);
    defer allocator.free(core);

    var in_core = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);
    defer in_core.deinit(allocator);
    for (core) |index| in_core.set(@intCast(index));

    var orbit_candidates: std.ArrayList(u64) = .empty;
    defer orbit_candidates.deinit(allocator);
    for (validators, 0..) |*validator, index| {
        if (isAttestingCandidate(validator, epoch) and !in_core.isSet(index)) try orbit_candidates.append(allocator, index);
    }
    const orbit = try attesting_set.computeOrbitIndices(allocator, config.chain.ORBIT_SIZE, &seed, orbit_candidates.items);
    defer allocator.free(orbit);

    var value: ct.izar.AttestingSet.Type = .{
        .epoch = epoch,
        .core = .fromOwnedSlice(core),
        .orbit = .fromOwnedSlice(orbit),
        .orbit_candidate_count = orbit_candidates.items.len,
    };
    var sets = try state.inner.get("attesting_sets");
    try sets.setValue(@intCast(epoch % preset.ATTESTING_SET_EPOCHS), &value);

    const set: attesting_set.AttestingSet = .{
        .epoch = epoch,
        .core = core,
        .orbit = orbit,
        .orbit_candidate_count = value.orbit_candidate_count,
    };
    const indices = try set.sortedIndices(epoch_cache.allocator);
    const shuffling = blk: {
        errdefer epoch_cache.allocator.free(indices);
        break :blk try computeEpochShufflingForFork(.izar, epoch_cache.allocator, io, state, indices, epoch);
    };
    const shuffling_rc = blk: {
        errdefer shuffling.deinit();
        break :blk try EpochShufflingRc.create(epoch_cache.allocator, shuffling);
    };
    if (cache.next_shuffling) |previous| previous.unref();
    cache.next_shuffling = shuffling_rc;
}

/// `get_attesting_candidates`: the active validators that are not slashed.
pub fn isAttestingCandidate(validator: *const Validator, epoch: u64) bool {
    return isActiveValidator(validator, epoch) and !validator.slashed;
}

/// `compute_core_indices_and_update_churn`: updates `state.core_entry_balance` and returns the
/// core of `epoch` in rank order. Caller owns the slice.
fn computeCoreIndicesAndUpdateChurn(
    allocator: Allocator,
    config: *const BeaconConfig,
    state: *BeaconState(.izar),
    validators: []const Validator,
    seed: *const [32]u8,
    current_epoch: u64,
    epoch: u64,
) ![]u64 {
    var previous = try attesting_set.readAttestingSet(allocator, state, epoch - 1);
    defer previous.deinit(allocator);

    // Core validators stay while active, slashed ones until their exit epoch
    var in_core = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);
    defer in_core.deinit(allocator);
    var core_count: usize = 0;
    for (previous.core) |index| {
        if (index >= validators.len) return error.InvalidAttestingSetIndex;
        if (isActiveValidator(&validators[@intCast(index)], epoch)) {
            in_core.set(@intCast(index));
            core_count += 1;
        }
    }

    // During an inactivity leak no validator enters a non-empty core
    if (isInInactivityLeak(current_epoch, try state.finalizedEpoch()) and core_count > 0) {
        const core = try allocator.alloc(u64, core_count);
        var i: usize = 0;
        for (previous.core) |index| {
            if (in_core.isSet(@intCast(index))) {
                core[i] = index;
                i += 1;
            }
        }
        return core;
    }

    var budget = try state.inner.get("core_entry_balance") + try coreEntryChurnLimit(allocator, config, state, validators, current_epoch);

    // The target core is the top of the core and the non-exiting candidates
    var eligible: std.ArrayList(CoreRank) = .empty;
    defer eligible.deinit(allocator);
    for (validators, 0..) |*validator, index| {
        const is_entrant = isAttestingCandidate(validator, epoch) and validator.exit_epoch == c.FAR_FUTURE_EPOCH;
        if (in_core.isSet(index) or is_entrant) {
            try eligible.append(allocator, CoreRank.compute(seed, index, validator.effective_balance));
        }
    }
    std.mem.sortUnstable(CoreRank, eligible.items, {}, CoreRank.lessThan);
    const target = eligible.items[0..@min(eligible.items.len, @as(usize, @intCast(config.chain.CORE_SIZE)))];

    var staying: std.ArrayList(CoreRank) = .empty;
    defer staying.deinit(allocator);
    for (eligible.items) |rank| {
        if (in_core.isSet(@intCast(rank.index))) try staying.append(allocator, rank);
    }
    // `staying` keeps rank order: it is filtered from the sorted eligible validators

    // Target validators outside the core enter in rank order while the budget lasts
    var entrant_count: usize = 0;
    for (target) |rank| {
        if (!in_core.isSet(@intCast(rank.index))) entrant_count += 1;
    }
    var admitted: std.ArrayList(CoreRank) = .empty;
    defer admitted.deinit(allocator);
    for (target) |rank| {
        if (in_core.isSet(@intCast(rank.index))) continue;
        // Each entrant takes a free seat or displaces the lowest-ranked core validator, which
        // counts twice
        var cost = validators[@intCast(rank.index)].effective_balance;
        const displaces = staying.items.len + admitted.items.len >= config.chain.CORE_SIZE;
        if (displaces) cost += 2 * validators[@intCast(staying.items[staying.items.len - 1].index)].effective_balance;
        if (cost > budget) break;
        if (displaces) _ = staying.pop();
        try admitted.append(allocator, rank);
        budget -= cost;
    }

    // The leftover budget is kept only while an entrant waits
    try state.inner.set("core_entry_balance", if (admitted.items.len < entrant_count) budget else 0);

    const core = try allocator.alloc(u64, staying.items.len + admitted.items.len);
    errdefer allocator.free(core);
    var ranks = try allocator.alloc(CoreRank, core.len);
    defer allocator.free(ranks);
    @memcpy(ranks[0..staying.items.len], staying.items);
    @memcpy(ranks[staying.items.len..], admitted.items);
    std.mem.sortUnstable(CoreRank, ranks, {}, CoreRank.lessThan);
    for (ranks, core) |rank, *index| index.* = rank.index;
    return core;
}

/// `get_core_entry_churn_limit`, the exit churn limit of the current epoch's attesting set, with
/// the effective balances this epoch transition has set.
fn coreEntryChurnLimit(
    allocator: Allocator,
    config: *const BeaconConfig,
    state: *BeaconState(.izar),
    validators: []const Validator,
    current_epoch: u64,
) !u64 {
    var current = try attesting_set.readAttestingSet(allocator, state, current_epoch);
    defer current.deinit(allocator);
    var total_increments: u64 = 0;
    for ([_][]const u64{ current.core, current.orbit }) |indices| {
        for (indices) |index| {
            if (index >= validators.len) return error.InvalidAttestingSetIndex;
            total_increments += validators[@intCast(index)].effective_balance / preset.EFFECTIVE_BALANCE_INCREMENT;
        }
    }
    return getBalanceChurnLimit(@max(1, total_increments), config.chain.CHURN_LIMIT_QUOTIENT_GLOAS, config.chain.MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA);
}
