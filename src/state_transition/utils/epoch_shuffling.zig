const std = @import("std");
const Allocator = std.mem.Allocator;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const BeaconState = @import("fork_types").BeaconState;
const ForkSeq = @import("config").ForkSeq;
const getSeed = @import("./seed.zig").getSeed;
const c = @import("constants");
const unshuffleListParallel = @import("swap_or_not_shuffle").unshuffleListParallel;
const Epoch = types.primitive.Epoch.Type;
const computeStartSlotAtEpoch = @import("./epoch.zig").computeStartSlotAtEpoch;
const getBlockRootAtSlot = @import("./block_root.zig").getBlockRootAtSlot;
const AnchorCheckpoint = @import("../AnchorCheckpoint.zig");
const RefCount = @import("./ref_count.zig").RefCount;

pub const EpochShufflingRc = RefCount(*EpochShuffling);

const Committee = []const u32;
const SlotCommittees = []const Committee;
const EpochCommittees = [preset.SLOTS_PER_EPOCH]SlotCommittees;

/// EpochCache is the only consumer of this cache but an instance of EpochShuffling is shared across EpochCache instances
/// no EpochCache instance takes the ownership of shuffling
/// instead of that, we count on reference counting to deallocate the memory, see RefCount() utility
pub const EpochShuffling = struct {
    allocator: Allocator,

    epoch: Epoch,
    // EpochShuffling takes ownership of all properties below
    active_indices: []const u32,

    shuffling: []const u32,

    /// All committees of the epoch, slot-major. Each committee is a slice of `shuffling`.
    all_committees: []const Committee,

    /// `committees[slot]` is a subrange of `all_committees`
    committees: EpochCommittees,

    committees_per_slot: usize,

    /// Takes ownership of `active_indices` on success; the caller retains ownership on failure.
    pub fn init(allocator: Allocator, io: std.Io, seed: [32]u8, epoch: Epoch, active_indices: []const u32) !*EpochShuffling {
        if (active_indices.len > std.math.maxInt(u32)) return error.InvalidActiveIndicesLength;

        const shuffling = try allocator.dupe(u32, active_indices);
        errdefer allocator.free(shuffling);
        try unshuffleListParallel(u32, io, shuffling, seed[0..], preset.SHUFFLE_ROUND_COUNT);

        const committees_per_slot = computeCommitteeCount(active_indices.len);
        const all_committees = try buildCommitteesFromShuffling(allocator, shuffling, committees_per_slot);
        errdefer allocator.free(all_committees);

        var committees: EpochCommittees = undefined;
        for (&committees, 0..) |*slot_committees, slot| {
            slot_committees.* = all_committees[slot * committees_per_slot ..][0..committees_per_slot];
        }

        const epoch_shuffling_ptr = try allocator.create(EpochShuffling);
        epoch_shuffling_ptr.* = EpochShuffling{
            .allocator = allocator,
            .epoch = epoch,
            .active_indices = active_indices,
            .shuffling = shuffling,
            .all_committees = all_committees,
            .committees = committees,
            .committees_per_slot = committees_per_slot,
        };

        return epoch_shuffling_ptr;
    }

    pub fn deinit(self: *EpochShuffling) void {
        self.allocator.free(self.all_committees);
        self.allocator.free(self.active_indices);
        self.allocator.free(self.shuffling);
        self.allocator.destroy(self);
    }

    /// Spec `compute_committee` boundaries for every committee of the epoch, slot-major.
    fn buildCommitteesFromShuffling(allocator: Allocator, shuffling: []const u32, committees_per_slot: usize) ![]const Committee {
        const active_validator_count = shuffling.len;
        const committee_count = committees_per_slot * preset.SLOTS_PER_EPOCH;

        const all_committees = try allocator.alloc(Committee, committee_count);
        for (all_committees, 0..) |*committee, index| {
            const start_offset = @divFloor(active_validator_count * index, committee_count);
            const end_offset = @divFloor(active_validator_count * (index + 1), committee_count);
            committee.* = shuffling[start_offset..end_offset];
        }
        return all_committees;
    }
};

test EpochShuffling {
    const validator_count_arr = comptime [_]usize{ 256, 2_000_000 };
    inline for (validator_count_arr) |validator_count| {
        const allocator = std.testing.allocator;
        const seed: [32]u8 = @as([32]u8, @splat(0));
        const active_indices = try allocator.alloc(u32, validator_count);
        // active_indices is transferred to EpochShuffling so no need to free it here
        for (0..validator_count) |i| {
            active_indices[i] = @intCast(i);
        }

        var epoch_shuffling = try EpochShuffling.init(allocator, std.testing.io, seed, 0, active_indices);
        defer epoch_shuffling.deinit();
    }
}

/// Takes ownership of `active_indices` on success; the caller retains ownership on failure.
pub fn computeEpochShuffling(allocator: Allocator, io: std.Io, state: *AnyBeaconState, active_indices: []u32, epoch: Epoch) !*EpochShuffling {
    return switch (state.forkSeq()) {
        inline else => |f| computeEpochShufflingForFork(f, allocator, io, state.castToFork(f), active_indices, epoch),
    };
}

/// Takes ownership of `active_indices` on success; the caller retains ownership on failure.
pub fn computeEpochShufflingForFork(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    state: *BeaconState(fork),
    active_indices: []u32,
    epoch: Epoch,
) !*EpochShuffling {
    var seed = @as([32]u8, @splat(0));
    try getSeed(fork, state, epoch, c.DOMAIN_BEACON_ATTESTER, &seed);
    return EpochShuffling.init(allocator, io, seed, epoch, active_indices);
}

fn computeCommitteeCount(active_validator_count: usize) usize {
    const validators_per_slot = @divFloor(active_validator_count, preset.SLOTS_PER_EPOCH);
    const committees_per_slot = @divFloor(validators_per_slot, preset.TARGET_COMMITTEE_SIZE);
    return @max(1, @min(preset.MAX_COMMITTEES_PER_SLOT, committees_per_slot));
}

test computeCommitteeCount {
    const committee_count = computeCommitteeCount(2_000_000);
    try std.testing.expectEqual(preset.MAX_COMMITTEES_PER_SLOT, committee_count);
    try std.testing.expectEqual(1, computeCommitteeCount(0));
}

/// Calculate the decision root for a given epoch.
pub fn calculateDecisionRoot(state: *AnyBeaconState, epoch: Epoch) ![32]u8 {
    const pivot_slot = if (try isIzarUpgradeEpoch(state, epoch))
        computeStartSlotAtEpoch(epoch) - 1
    else
        computeStartSlotAtEpoch(epoch -| 1) -| 1;
    const block_root = switch (state.forkSeq()) {
        inline else => |f| try getBlockRootAtSlot(f, state.castToFork(f), pivot_slot, null),
    };

    return block_root.*;
}

/// The Izar upgrade draws the committees, proposers and PTCs of its epoch from the state at the end of the epoch
/// before, so their decision root is the last block of that epoch, not of the epoch before it. An Izar genesis has no
/// such epoch.
fn isIzarUpgradeEpoch(state: *AnyBeaconState, epoch: Epoch) !bool {
    if (state.forkSeq() != .izar) return false;
    var fork = try state.fork();
    const fork_epoch = try fork.get("epoch");
    return fork_epoch > 0 and epoch == fork_epoch;
}

/// Get the shuffling decision block root for the given epoch of given state.
pub fn calculateShufflingDecisionRoot(state: *AnyBeaconState, epoch: Epoch) ![32]u8 {
    const slot = try state.slot();

    if (slot > c.GENESIS_SLOT) {
        return try calculateDecisionRoot(state, epoch);
    }

    const anchor = try AnchorCheckpoint.fromState(state);
    return anchor.checkpoint.root;
}

test {
    _ = @import("epoch_shuffling_test.zig");
}
