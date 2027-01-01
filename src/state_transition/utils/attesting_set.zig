//! The attesting sets of EIP-8558 from Izar: a core of the highest ranked validators and an orbit
//! sampled from the others. The attesting set of an epoch takes the place of its active
//! validators for committees, total active balance, justification and rewards.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
const preset = @import("preset").preset;
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const c = @import("constants");
const ct = @import("consensus_types");
const BeaconConfig = @import("config").BeaconConfig;
const ChainConfig = @import("config").ChainConfig;
const BeaconState = @import("fork_types").BeaconState;
const shuffle = @import("swap_or_not_shuffle");
const getSeed = @import("seed.zig").getSeed;
const isActiveValidator = @import("validator.zig").isActiveValidator;

pub const AttestingSet = struct {
    epoch: u64,
    /// Sorted by validator index, like the orbit
    core: []u64,
    orbit: []u64,
    orbit_candidate_count: u64,

    pub fn deinit(self: *AttestingSet, allocator: Allocator) void {
        allocator.free(self.core);
        allocator.free(self.orbit);
    }

    /// The sorted validator indices of the core and the orbit.
    pub fn sortedIndices(self: *const AttestingSet, allocator: Allocator) ![]u32 {
        const indices = try allocator.alloc(u32, self.core.len + self.orbit.len);
        errdefer allocator.free(indices);
        for (self.core, 0..) |index, i| indices[i] = @intCast(index);
        for (self.orbit, self.core.len..) |index, i| indices[i] = @intCast(index);
        std.mem.sortUnstable(u32, indices, {}, std.sort.asc(u32));
        if (indices.len > 0) for (indices[1..], 0..) |index, i| {
            if (index == indices[i]) return error.DuplicateAttestingSetIndex;
        };
        return indices;
    }

    pub fn isInOrbit(self: *const AttestingSet, index: u64) bool {
        return std.sort.binarySearch(u64, self.orbit, index, orderU64) != null;
    }
};

fn orderU64(context: u64, item: u64) std.math.Order {
    return std.math.order(context, item);
}

/// Reads the attesting set of `epoch`, which the state holds for the previous, current and next
/// epochs.
pub fn readAttestingSet(allocator: Allocator, state: *BeaconState(.izar), epoch: u64) !AttestingSet {
    var sets = try state.inner.getReadonly("attesting_sets");
    var set = try sets.getReadonly(@intCast(epoch % preset.ATTESTING_SET_EPOCHS));
    if (try set.get("epoch") != epoch) return error.AttestingSetNotFound;

    var core_view = try set.getReadonly("core");
    const core = try core_view.getAll(allocator);
    errdefer allocator.free(core);
    var orbit_view = try set.getReadonly("orbit");
    const orbit = try orbit_view.getAll(allocator);
    return .{
        .epoch = epoch,
        .core = core,
        .orbit = orbit,
        .orbit_candidate_count = try set.get("orbit_candidate_count"),
    };
}

/// The core of the attesting set of `epoch`. Caller owns the slice.
pub fn readCore(allocator: Allocator, state: *BeaconState(.izar), epoch: u64) ![]u64 {
    const set = try readAttestingSet(allocator, state, epoch);
    allocator.free(set.orbit);
    return set.core;
}

/// The sorted validator indices of the attesting set of `epoch`: the active validator indices
/// from Izar. Caller owns the slice.
pub fn attestingSetIndices(allocator: Allocator, state: *BeaconState(.izar), epoch: u64) ![]u32 {
    var set = try readAttestingSet(allocator, state, epoch);
    defer set.deinit(allocator);
    return set.sortedIndices(allocator);
}

/// Effective balance increments of the core of `epoch`, at least 1.
pub fn coreBalanceIncrements(allocator: Allocator, state: *BeaconState(.izar), epoch: u64, effective_balance_increments: []const u16) !u64 {
    var set = try readAttestingSet(allocator, state, epoch);
    defer set.deinit(allocator);
    var total: u64 = 0;
    for (set.core) |index| {
        if (index >= effective_balance_increments.len) return error.InvalidAttestingSetIndex;
        total += effective_balance_increments[@intCast(index)];
    }
    return @max(1, total);
}

/// `get_core_rank`, lowest first: higher effective balance first, ties broken by a per-epoch hash
/// so tied validators rotate through the core.
pub const CoreRank = struct {
    balance_gap: u64,
    tie_breaker: u64,
    index: u64,

    pub fn compute(seed: *const [32]u8, index: u64, effective_balance: u64) CoreRank {
        var preimage: [40]u8 = undefined;
        preimage[0..32].* = seed.*;
        std.mem.writeInt(u64, preimage[32..40], index, .little);
        var digest: [32]u8 = undefined;
        Sha256.hash(&preimage, &digest, .{});
        return .{
            .balance_gap = preset.MAX_EFFECTIVE_BALANCE_IZAR - effective_balance,
            .tie_breaker = std.mem.readInt(u64, digest[0..8], .little),
            .index = index,
        };
    }

    pub fn lessThan(_: void, a: CoreRank, b: CoreRank) bool {
        if (a.balance_gap != b.balance_gap) return a.balance_gap < b.balance_gap;
        if (a.tie_breaker != b.tie_breaker) return a.tie_breaker < b.tie_breaker;
        return a.index < b.index;
    }
};

/// `compute_core_size`: the core steps from `CORE_SIZE` to `CORE_SIZE_MAX` in
/// `CORE_SIZE_CYCLE_EPOCHS` levels of `CORE_SIZE_HOLD_EPOCHS` epochs, then starts over. With a
/// single level its size is fixed.
pub fn computeCoreSize(chain: *const ChainConfig, epoch: u64) !u64 {
    const levels = chain.CORE_SIZE_CYCLE_EPOCHS;
    if (levels == 0 or chain.CORE_SIZE_HOLD_EPOCHS == 0) return error.InvalidCoreSizeCycle;
    if (levels == 1) return chain.CORE_SIZE;

    const min = chain.CORE_SIZE;
    const max = chain.CORE_SIZE_MAX;
    if (min > max or min % preset.SLOTS_PER_EPOCH != 0 or max % preset.SLOTS_PER_EPOCH != 0) return error.InvalidCoreSizeCycle;
    const level = (epoch / chain.CORE_SIZE_HOLD_EPOCHS) % levels;
    const span_per_slot = (max - min) / preset.SLOTS_PER_EPOCH;
    return min + span_per_slot * level / (levels - 1) * preset.SLOTS_PER_EPOCH;
}

/// Whether `epoch` is the first one of a level of the core size cycle, which ranks a new core.
pub fn isNewCoreLevel(chain: *const ChainConfig, epoch: u64) bool {
    return chain.CORE_SIZE_CYCLE_EPOCHS > 1 and epoch % chain.CORE_SIZE_HOLD_EPOCHS == 0;
}

/// `compute_ranked_core`: the highest ranked candidates of `epoch` that are not exiting, sorted by
/// validator index. `seed` is the orbit seed of `epoch` and the caller owns the returned slice.
pub fn computeRankedCore(
    allocator: Allocator,
    chain: *const ChainConfig,
    validators: []const ct.izar.Validator.Type,
    seed: *const [32]u8,
    epoch: u64,
) ![]u64 {
    var ranked: std.ArrayList(CoreRank) = .empty;
    defer ranked.deinit(allocator);
    for (validators, 0..) |*validator, index| {
        if (isAttestingCandidate(validator, epoch) and validator.exit_epoch == c.FAR_FUTURE_EPOCH) {
            try ranked.append(allocator, CoreRank.compute(seed, index, validator.effective_balance));
        }
    }
    std.mem.sortUnstable(CoreRank, ranked.items, {}, CoreRank.lessThan);

    const core = try allocator.alloc(u64, @intCast(@min(ranked.items.len, try computeCoreSize(chain, epoch))));
    for (ranked.items[0..core.len], core) |rank, *index| index.* = rank.index;
    std.mem.sortUnstable(u64, core, {}, std.sort.asc(u64));
    return core;
}

/// `compute_orbit_indices`: `min(ORBIT_SIZE, len(candidates))` of `candidates`, drawn uniformly
/// without replacement with `compute_shuffled_index`, sorted by index. `candidates` is in index
/// order and the caller owns the returned slice.
pub fn computeOrbitIndices(
    allocator: Allocator,
    orbit_size: u64,
    seed: *const [32]u8,
    candidates: []const u64,
) ![]u64 {
    const shuffled = try allocator.dupe(u64, candidates);
    defer allocator.free(shuffled);
    // `unshuffleList` leaves at position i the candidate at `compute_shuffled_index(i, n, seed)`
    try shuffle.unshuffleList(u64, shuffled, seed, preset.SHUFFLE_ROUND_COUNT);
    const count: usize = @intCast(@min(orbit_size, candidates.len));
    const orbit = try allocator.dupe(u64, shuffled[0..count]);
    std.mem.sortUnstable(u64, orbit, {}, std.sort.asc(u64));
    return orbit;
}

/// `get_attesting_candidates`: the active validators that are not slashed.
pub fn isAttestingCandidate(validator: *const ct.izar.Validator.Type, epoch: u64) bool {
    return isActiveValidator(validator, epoch) and !validator.slashed;
}

/// `initialize_attesting_sets`: an empty attesting set for the epoch before `epoch`, if any, and the sets of `epoch`
/// and the next, which share a core of the highest ranked candidates that are not exiting unless a new level of the
/// core size cycle starts in between.
pub fn initializeAttestingSets(allocator: Allocator, config: *const BeaconConfig, state: *BeaconState(.izar), epoch: u64) !void {
    var validators_view = try state.validators();
    try validators_view.commit();
    const validators = try validators_view.getAllReadonlyValues(allocator);
    defer allocator.free(validators);

    var sets = try state.inner.get("attesting_sets");
    if (epoch > GENESIS_EPOCH) {
        var previous: ct.izar.AttestingSet.Type = .{ .epoch = epoch - 1, .core = .empty, .orbit = .empty, .orbit_candidate_count = 0 };
        try sets.setValue(@intCast((epoch - 1) % preset.ATTESTING_SET_EPOCHS), &previous);
    }

    var seed: [32]u8 = undefined;
    var core: []u64 = &.{};
    defer allocator.free(core);
    var in_core = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);
    defer in_core.deinit(allocator);
    var orbit_candidates: std.ArrayList(u64) = .empty;
    defer orbit_candidates.deinit(allocator);
    for ([_]u64{ epoch, epoch + 1 }) |set_epoch| {
        try getSeed(.izar, state, set_epoch, c.DOMAIN_ORBIT, &seed);
        if (set_epoch == epoch or isNewCoreLevel(&config.chain, set_epoch)) {
            const ranked = try computeRankedCore(allocator, &config.chain, validators, &seed, set_epoch);
            allocator.free(core);
            core = ranked;
            in_core.unsetAll();
            for (core) |index| in_core.set(@intCast(index));
        }
        orbit_candidates.clearRetainingCapacity();
        for (validators, 0..) |*validator, index| {
            if (isAttestingCandidate(validator, set_epoch) and !in_core.isSet(index)) try orbit_candidates.append(allocator, index);
        }
        const orbit = try computeOrbitIndices(allocator, config.chain.ORBIT_SIZE, &seed, orbit_candidates.items);
        defer allocator.free(orbit);

        var set: ct.izar.AttestingSet.Type = .{
            .epoch = set_epoch,
            .core = .fromOwnedSlice(core),
            .orbit = .fromOwnedSlice(orbit),
            .orbit_candidate_count = orbit_candidates.items.len,
        };
        try sets.setValue(@intCast(set_epoch % preset.ATTESTING_SET_EPOCHS), &set);
    }
}

test {
    _ = @import("attesting_set_test.zig");
}
