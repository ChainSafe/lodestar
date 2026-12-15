//! The attesting sets of EIP-8558 from Izar: a core of the highest ranked validators and an orbit
//! sampled from the others. The attesting set of an epoch takes the place of its active
//! validators for committees, total active balance, justification and rewards.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
const preset = @import("preset").preset;
const c = @import("constants");
const BeaconState = @import("fork_types").BeaconState;
const shuffle = @import("swap_or_not_shuffle");

pub const AttestingSet = struct {
    epoch: u64,
    /// In core rank order, best first
    core: []u64,
    /// Sorted by validator index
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
        for (indices[1..], 0..) |index, i| {
            if (index == indices[i]) return error.DuplicateAttestingSetIndex;
        }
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

/// The sorted validator indices of the attesting set of `epoch`: the active validator indices
/// from Izar. Caller owns the slice.
pub fn attestingSetIndices(allocator: Allocator, state: *BeaconState(.izar), epoch: u64) ![]u32 {
    var set = try readAttestingSet(allocator, state, epoch);
    defer set.deinit(allocator);
    return set.sortedIndices(allocator);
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
            .balance_gap = preset.MAX_EFFECTIVE_BALANCE_ELECTRA - effective_balance,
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

test {
    _ = @import("attesting_set_test.zig");
}
