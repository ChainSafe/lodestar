const std = @import("std");
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const BeaconState = @import("fork_types").BeaconState;
const ForkSeq = @import("config").ForkSeq;
const getSeed = @import("./seed.zig").getSeed;
const c = @import("constants");
const unshuffleList = @import("swap_or_not_shuffle").unshuffleList;
const unshuffleListParallel = @import("swap_or_not_shuffle").unshuffleListParallel;
const Epoch = types.primitive.Epoch.Type;
const computeStartSlotAtEpoch = @import("./epoch.zig").computeStartSlotAtEpoch;
const attesting_set = @import("./attesting_set.zig");
const AttestingSet = attesting_set.AttestingSet;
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

    /// The committees of the epoch, slot-major
    shuffling: []const u32,

    /// `shuffling[slot_offsets[slot]..slot_offsets[slot + 1]]` holds the committees of `slot` in order
    slot_offsets: SlotOffsets,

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

        var slot_offsets: SlotOffsets = undefined;
        for (&slot_offsets, 0..) |*offset, slot| offset.* = shuffling.len * slot / preset.SLOTS_PER_EPOCH;

        const committees_per_slot = computeCommitteeCount(active_indices.len);
        const all_committees = try buildCommitteesFromShuffling(allocator, shuffling, committees_per_slot);
        errdefer allocator.free(all_committees);

        return create(allocator, epoch, active_indices, shuffling, slot_offsets, all_committees, committees_per_slot);
    }

    /// [New in PQ:EIP8558] The committees of `get_beacon_committee` from the attesting set: each band of
    /// `SLOTS_PER_EPOCH` consecutive members of `core ++ orbit`, the core in its stored rank order, gives one member to
    /// each slot by a permutation of its own, and each slot shuffles its members and splits them into its committees.
    /// Slot sizes differ when the attesting set is not a multiple of `SLOTS_PER_EPOCH`. The caller keeps `set`.
    pub fn initStratified(allocator: Allocator, io: std.Io, seeds: StratifiedSeeds, set: *const AttestingSet) !*EpochShuffling {
        const active_indices = try set.sortedIndices(allocator);
        errdefer allocator.free(active_indices);
        if (active_indices.len > std.math.maxInt(u32)) return error.InvalidActiveIndicesLength;

        const shuffling = try allocator.alloc(u32, active_indices.len);
        errdefer allocator.free(shuffling);
        const slot_offsets = try dealSlotAttesters(allocator, io, seeds, set, shuffling);

        const committees_per_slot = computeCommitteeCount(active_indices.len);
        const all_committees = try buildSlotCommittees(allocator, shuffling, &slot_offsets, committees_per_slot);
        errdefer allocator.free(all_committees);

        return create(allocator, set.epoch, active_indices, shuffling, slot_offsets, all_committees, committees_per_slot);
    }

    fn create(
        allocator: Allocator,
        epoch: Epoch,
        active_indices: []const u32,
        shuffling: []const u32,
        slot_offsets: SlotOffsets,
        all_committees: []const Committee,
        committees_per_slot: usize,
    ) !*EpochShuffling {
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
            .slot_offsets = slot_offsets,
            .all_committees = all_committees,
            .committees = committees,
            .committees_per_slot = committees_per_slot,
        };

        return epoch_shuffling_ptr;
    }

    /// The members of the committees of the slot at `position` in the epoch, in committee order
    pub fn slotMembers(self: *const EpochShuffling, position: usize) []const u32 {
        return self.shuffling[self.slot_offsets[position]..self.slot_offsets[position + 1]];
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

    /// Spec `compute_committee` boundaries within each slot, for committees drawn per slot.
    fn buildSlotCommittees(allocator: Allocator, shuffling: []const u32, slot_offsets: *const SlotOffsets, committees_per_slot: usize) ![]const Committee {
        const all_committees = try allocator.alloc(Committee, committees_per_slot * preset.SLOTS_PER_EPOCH);
        for (0..preset.SLOTS_PER_EPOCH) |slot| {
            const members = shuffling[slot_offsets[slot]..slot_offsets[slot + 1]];
            for (all_committees[slot * committees_per_slot ..][0..committees_per_slot], 0..) |*committee, index| {
                committee.* = members[members.len * index / committees_per_slot .. members.len * (index + 1) / committees_per_slot];
            }
        }
        return all_committees;
    }
};

const SlotOffsets = [preset.SLOTS_PER_EPOCH + 1]usize;

pub const StratifiedSeeds = struct {
    /// `get_seed(state, epoch, DOMAIN_BEACON_ATTESTER)`, which each slot hashes with its slot to shuffle its members
    attester: [32]u8,
    /// `get_seed(state, epoch, DOMAIN_ATTESTER_BAND)`, which each band hashes with its number to deal its members
    band: [32]u8,
};

const bands_per_task = 16;

/// `sha256(seed + uint_to_bytes(value))`
fn hashSeed(seed: *const [32]u8, value: u64) [32]u8 {
    var preimage: [40]u8 = undefined;
    preimage[0..32].* = seed.*;
    std.mem.writeInt(u64, preimage[32..40], value, .little);
    var digest: [32]u8 = undefined;
    Sha256.hash(&preimage, &digest, .{});
    return digest;
}

/// `compute_slot_attesters` for every slot of `set.epoch`, each slot shuffled as in `compute_committee`, into `out`
/// slot-major. Returns where each slot starts in `out`.
fn dealSlotAttesters(allocator: Allocator, io: std.Io, seeds: StratifiedSeeds, set: *const AttestingSet, out: []u32) !SlotOffsets {
    const slots = preset.SLOTS_PER_EPOCH;
    std.debug.assert(out.len == set.core.len + set.orbit.len);
    const members = try allocator.alloc(u32, out.len);
    defer allocator.free(members);
    for (set.core, 0..) |index, i| members[i] = @intCast(index);
    for (set.orbit, set.core.len..) |index, i| members[i] = @intCast(index);

    const band_count = (members.len + slots - 1) / slots;
    const band_offsets = try allocator.alloc(u32, band_count * slots);
    defer allocator.free(band_offsets);
    var band_group: std.Io.Group = .init;
    var first_band: usize = 0;
    while (first_band < band_count) : (first_band += bands_per_task) {
        const last_band = @min(band_count, first_band + bands_per_task);
        band_group.async(io, computeBandOffsets, .{ &seeds.band, first_band, band_offsets[first_band * slots .. last_band * slots] });
    }
    try band_group.await(io);

    // A full band gives every slot one member, a partial last band only the slots whose offset falls inside it
    const full_bands = members.len / slots;
    const last_band_size = members.len % slots;
    var slot_offsets: SlotOffsets = undefined;
    slot_offsets[0] = 0;
    for (0..slots) |position| {
        const in_last_band = last_band_size > 0 and band_offsets[full_bands * slots + position] < last_band_size;
        slot_offsets[position + 1] = slot_offsets[position] + full_bands + @intFromBool(in_last_band);
    }
    std.debug.assert(slot_offsets[slots] == members.len);

    const deal: SlotDeal = .{
        .attester_seed = seeds.attester,
        .start_slot = computeStartSlotAtEpoch(set.epoch),
        .members = members,
        .band_offsets = band_offsets,
        .slot_offsets = &slot_offsets,
        .out = out,
    };
    var slot_group: std.Io.Group = .init;
    for (0..slots) |position| slot_group.async(io, SlotDeal.run, .{ &deal, position });
    try slot_group.await(io);
    return slot_offsets;
}

/// `compute_shuffled_index(position, SLOTS_PER_EPOCH, band_seed)` for every position of the bands from `first_band`:
/// the offset in its band of the member that the slot at `position` takes.
fn computeBandOffsets(band_seed: *const [32]u8, first_band: usize, out: []u32) void {
    const slots = preset.SLOTS_PER_EPOCH;
    for (0..out.len / slots) |i| {
        const offsets = out[i * slots ..][0..slots];
        for (offsets, 0..) |*offset, position| offset.* = @intCast(position);
        const seed = hashSeed(band_seed, first_band + i);
        // A 32-byte seed and the preset's rounds leave the shuffle nothing to reject
        unshuffleList(u32, offsets, &seed, preset.SHUFFLE_ROUND_COUNT) catch unreachable;
    }
}

const SlotDeal = struct {
    attester_seed: [32]u8,
    start_slot: u64,
    members: []const u32,
    band_offsets: []const u32,
    slot_offsets: *const SlotOffsets,
    out: []u32,

    // Runs on several threads at once and writes only the slot at `position` of `out`.
    fn run(self: *const SlotDeal, position: usize) void {
        const slots = preset.SLOTS_PER_EPOCH;
        const slot_members = self.out[self.slot_offsets[position]..self.slot_offsets[position + 1]];
        var count: usize = 0;
        var band_start: usize = 0;
        while (band_start < self.members.len) : (band_start += slots) {
            const offset = band_start + self.band_offsets[band_start + position];
            if (offset >= self.members.len) continue;
            slot_members[count] = self.members[offset];
            count += 1;
        }
        std.debug.assert(count == slot_members.len);
        const seed = hashSeed(&self.attester_seed, self.start_slot + position);
        // A 32-byte seed, at most `maxInt(u32)` members and the preset's rounds leave the shuffle nothing to reject
        unshuffleList(u32, slot_members, &seed, preset.SHUFFLE_ROUND_COUNT) catch unreachable;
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
        // The committees of Izar follow the attesting set, see `computeAttestingSetShuffling`
        .izar => error.ShufflingNeedsAttestingSet,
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
    if (comptime fork.gte(.izar)) @compileError("the committees of Izar follow the attesting set, see computeAttestingSetShuffling");
    var seed = @as([32]u8, @splat(0));
    try getSeed(fork, state, epoch, c.DOMAIN_BEACON_ATTESTER, &seed);
    return EpochShuffling.init(allocator, io, seed, epoch, active_indices);
}

/// The committees of the epoch of `set`. The caller keeps `set`.
pub fn computeAttestingSetShuffling(allocator: Allocator, io: std.Io, state: *BeaconState(.izar), set: *const AttestingSet) !*EpochShuffling {
    var seeds: StratifiedSeeds = undefined;
    try getSeed(.izar, state, set.epoch, c.DOMAIN_BEACON_ATTESTER, &seeds.attester);
    try getSeed(.izar, state, set.epoch, c.DOMAIN_ATTESTER_BAND, &seeds.band);
    return EpochShuffling.initStratified(allocator, io, seeds, set);
}

/// The committees of `epoch` from the attesting set that `state` holds for it.
pub fn computeAttestingSetShufflingAtEpoch(allocator: Allocator, io: std.Io, state: *BeaconState(.izar), epoch: Epoch) !*EpochShuffling {
    var set = try attesting_set.readAttestingSet(allocator, state, epoch);
    defer set.deinit(allocator);
    return computeAttestingSetShuffling(allocator, io, state, &set);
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
