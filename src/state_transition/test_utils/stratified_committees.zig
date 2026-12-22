//! The committees and payload timeliness committees of an Izar epoch as the spec of stratified core committees writes
//! them, with one `compute_shuffled_index` per member, to check the state transition against.

const std = @import("std");
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
const preset = @import("preset").preset;
const c = @import("constants");
const BeaconState = @import("fork_types").BeaconState;
const ComputeShuffledIndex = @import("swap_or_not_shuffle").ComputeShuffledIndex;
const EpochShuffling = @import("../utils/epoch_shuffling.zig").EpochShuffling;
const StratifiedSeeds = @import("../utils/epoch_shuffling.zig").StratifiedSeeds;
const attesting_set = @import("../utils/attesting_set.zig");
const AttestingSet = attesting_set.AttestingSet;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const getSeed = @import("../utils/seed.zig").getSeed;
const computePtcIndicesInto = @import("../utils/committee_indices.zig").computePtcIndicesInto;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const computePreviousEpoch = @import("../utils/epoch.zig").computePreviousEpoch;
const maxEffectiveBalanceAtFork = @import("../utils/validator.zig").maxEffectiveBalanceAtFork;

const slots_per_epoch = preset.SLOTS_PER_EPOCH;

pub const Ptc = [slots_per_epoch][preset.PTC_SIZE_IZAR]u64;

/// `sha256(seed + uint_to_bytes(value))`
pub fn hashWith(seed: *const [32]u8, value: u64) [32]u8 {
    var preimage: [40]u8 = undefined;
    preimage[0..32].* = seed.*;
    std.mem.writeInt(u64, preimage[32..40], value, .little);
    var digest: [32]u8 = undefined;
    Sha256.hash(&preimage, &digest, .{});
    return digest;
}

/// The seeds of the committees of `epoch` in `state`
pub fn seedsAt(state: *BeaconState(.izar), epoch: u64) !StratifiedSeeds {
    var seeds: StratifiedSeeds = undefined;
    try getSeed(.izar, state, epoch, c.DOMAIN_BEACON_ATTESTER, &seeds.attester);
    try getSeed(.izar, state, epoch, c.DOMAIN_ATTESTER_BAND, &seeds.band);
    return seeds;
}

/// `get_beacon_committee` for every committee of the epoch of an attesting set
pub const SpecCommittees = struct {
    allocator: Allocator,
    epoch: u64,
    committees_per_slot: usize,
    /// `core ++ orbit`, as stored
    members: []u32,
    /// The members in index order
    sorted: []u32,
    /// The committee `index` of the slot at `position` is `committees[position * committees_per_slot + index]`
    committees: [][]u32,

    pub fn init(allocator: Allocator, seeds: *const StratifiedSeeds, set: *const AttestingSet) !SpecCommittees {
        const members = try allocator.alloc(u32, set.core.len + set.orbit.len);
        errdefer allocator.free(members);
        for (set.core, 0..) |index, i| members[i] = @intCast(index);
        for (set.orbit, set.core.len..) |index, i| members[i] = @intCast(index);
        const sorted = try allocator.dupe(u32, members);
        errdefer allocator.free(sorted);
        std.mem.sortUnstable(u32, sorted, {}, std.sort.asc(u32));

        const count: usize = @max(1, @min(preset.MAX_COMMITTEES_PER_SLOT, members.len / slots_per_epoch / preset.TARGET_COMMITTEE_SIZE));
        const committees = try allocator.alloc([]u32, slots_per_epoch * count);
        var built: usize = 0;
        errdefer {
            for (committees[0..built]) |committee| allocator.free(committee);
            allocator.free(committees);
        }

        // `compute_shuffled_index(position, SLOTS_PER_EPOCH, sha256(band_seed + uint_to_bytes(band)))` for each band,
        // with the pivots of each band computed once
        const band_count = (members.len + slots_per_epoch - 1) / slots_per_epoch;
        const bands = try allocator.alloc(ComputeShuffledIndex, band_count);
        defer allocator.free(bands);
        for (bands, 0..) |*band, b| {
            const band_seed = hashWith(&seeds.band, b);
            band.* = try ComputeShuffledIndex.init(&band_seed, slots_per_epoch, preset.SHUFFLE_ROUND_COUNT);
        }

        var attesters: std.ArrayList(u32) = .empty;
        defer attesters.deinit(allocator);
        const start_slot = computeStartSlotAtEpoch(set.epoch);
        for (0..slots_per_epoch) |position| {
            // `compute_slot_attesters`: the member at its offset of every band, of a partial last band only if it
            // has one there
            attesters.clearRetainingCapacity();
            for (bands, 0..) |*band, b| {
                const offset = b * slots_per_epoch + band.get(@intCast(position));
                if (offset < members.len) try attesters.append(allocator, members[offset]);
            }

            // `compute_committee(attesters, sha256(attester_seed + uint_to_bytes(slot)), index, count)`
            const slot_seed = hashWith(&seeds.attester, start_slot + position);
            var shuffled: ?ComputeShuffledIndex = if (attesters.items.len > 0)
                try ComputeShuffledIndex.init(&slot_seed, @intCast(attesters.items.len), preset.SHUFFLE_ROUND_COUNT)
            else
                null;
            for (0..count) |index| {
                const start = attesters.items.len * index / count;
                const end = attesters.items.len * (index + 1) / count;
                const committee = try allocator.alloc(u32, end - start);
                for (committee, start..) |*member, i| member.* = attesters.items[shuffled.?.get(@intCast(i))];
                committees[built] = committee;
                built += 1;
            }
        }

        return .{
            .allocator = allocator,
            .epoch = set.epoch,
            .committees_per_slot = count,
            .members = members,
            .sorted = sorted,
            .committees = committees,
        };
    }

    pub fn deinit(self: *SpecCommittees) void {
        for (self.committees) |committee| self.allocator.free(committee);
        self.allocator.free(self.committees);
        self.allocator.free(self.sorted);
        self.allocator.free(self.members);
    }

    /// The committees of the slot at `position`
    pub fn slotCommittees(self: *const SpecCommittees, position: usize) []const []u32 {
        return self.committees[position * self.committees_per_slot ..][0..self.committees_per_slot];
    }

    /// Fails unless `shuffling` holds exactly these committees, in order, and the members in index order
    pub fn expectShuffling(self: *const SpecCommittees, shuffling: *const EpochShuffling) !void {
        errdefer std.debug.print("committees of epoch {d} differ\n", .{self.epoch});
        try std.testing.expectEqual(self.epoch, shuffling.epoch);
        try std.testing.expectEqual(self.committees_per_slot, shuffling.committees_per_slot);
        try std.testing.expectEqualSlices(u32, self.sorted, shuffling.active_indices);
        try std.testing.expectEqual(self.members.len, shuffling.shuffling.len);
        var slot_start: usize = 0;
        for (shuffling.committees, 0..) |slot_committees, position| {
            errdefer std.debug.print("slot at position {d}\n", .{position});
            try std.testing.expectEqual(slot_start, shuffling.slot_offsets[position]);
            for (self.slotCommittees(position), slot_committees) |expected, actual| {
                try std.testing.expectEqualSlices(u32, expected, actual);
                try std.testing.expectEqualSlices(u32, expected, shuffling.shuffling[slot_start..][0..expected.len]);
                slot_start += expected.len;
            }
            try std.testing.expectEqual(slot_start, shuffling.slot_offsets[position + 1]);
        }
        try std.testing.expectEqual(self.members.len, slot_start);
    }

    /// `compute_ptc` for every slot of the epoch, from the members of the committees of the slot, with the
    /// effective balance increments of every validator
    pub fn ptc(self: *const SpecCommittees, state: *BeaconState(.izar), increments: []const u16) !Ptc {
        var epoch_seed: [32]u8 = undefined;
        try getSeed(.izar, state, self.epoch, c.DOMAIN_PTC_ATTESTER, &epoch_seed);
        var slot_members: std.ArrayList(u32) = .empty;
        defer slot_members.deinit(self.allocator);
        var result: Ptc = undefined;
        for (&result, 0..) |*slot_ptc, position| {
            slot_members.clearRetainingCapacity();
            for (self.slotCommittees(position)) |committee| try slot_members.appendSlice(self.allocator, committee);
            const seed = hashWith(&epoch_seed, computeStartSlotAtEpoch(self.epoch) + position);
            var selected: [preset.PTC_SIZE_IZAR]u32 = undefined;
            try computePtcIndicesInto(&seed, slot_members.items, increments, @intCast(maxEffectiveBalanceAtFork(.izar)), preset.EFFECTIVE_BALANCE_INCREMENT, &selected);
            for (slot_ptc, selected) |*member, index| member.* = index;
        }
        return result;
    }
};

/// Checks an Izar state after each step of a transition against the spec computed one member at a time: the
/// shufflings of its epoch cache, those of an epoch cache built from the state alone, and the payload timeliness
/// committees of its window.
pub const TransitionChecker = struct {
    allocator: Allocator,
    /// The committees of each epoch, from the attesting set that the state held the first time
    committees: std.AutoHashMapUnmanaged(u64, SpecCommittees) = .empty,
    /// The payload timeliness committees of each epoch, from the effective balances when the window took them
    ptcs: std.AutoHashMapUnmanaged(u64, Ptc) = .empty,
    /// The window entries of earlier epochs come from before the transition
    first_ptc_epoch: u64,

    pub fn deinit(self: *TransitionChecker) void {
        var it = self.committees.valueIterator();
        while (it.next()) |committees| committees.deinit();
        self.committees.deinit(self.allocator);
        self.ptcs.deinit(self.allocator);
    }

    /// The committees of `epoch`, after checking that `state` still holds the same attesting set for it
    pub fn committeesAt(self: *TransitionChecker, state: *BeaconState(.izar), epoch: u64) !*const SpecCommittees {
        var set = try attesting_set.readAttestingSet(self.allocator, state, epoch);
        defer set.deinit(self.allocator);
        const entry = try self.committees.getOrPut(self.allocator, epoch);
        if (entry.found_existing) {
            var members: std.ArrayList(u32) = .empty;
            defer members.deinit(self.allocator);
            for (set.core) |index| try members.append(self.allocator, @intCast(index));
            for (set.orbit) |index| try members.append(self.allocator, @intCast(index));
            try std.testing.expectEqualSlices(u32, entry.value_ptr.members, members.items);
        } else {
            errdefer _ = self.committees.remove(epoch);
            entry.value_ptr.* = try SpecCommittees.init(self.allocator, &try seedsAt(state, epoch), &set);
        }
        return entry.value_ptr;
    }

    pub fn check(self: *TransitionChecker, cached: *CachedBeaconState) !void {
        const allocator = self.allocator;
        const state = cached.state.castToFork(.izar);
        const epoch_cache = cached.epoch_cache;
        const epoch = epoch_cache.epoch;
        errdefer std.debug.print("state of epoch {d}\n", .{epoch});
        const epochs = [_]u64{ computePreviousEpoch(epoch), epoch, epoch + 1 };

        const loaded = try EpochCache.createFromState(
            allocator,
            std.testing.io,
            cached.state,
            .{ .config = cached.config, .pubkey_cache = epoch_cache.pubkey_cache },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
        );
        defer loaded.deinit();
        inline for (.{ "transitioned", "loaded" }, .{ epoch_cache, loaded }) |name, cache| {
            errdefer std.debug.print("{s} epoch cache\n", .{name});
            const shufflings = [_]*const EpochShuffling{ cache.getPreviousShuffling(), cache.getCurrentShuffling(), cache.getNextEpochShuffling() };
            for (epochs, shufflings) |shuffling_epoch, shuffling| try (try self.committeesAt(state, shuffling_epoch)).expectShuffling(shuffling);
        }
        try std.testing.expectEqual(epoch_cache.total_active_balance_increments, loaded.total_active_balance_increments);

        const validators = try state.validatorsPtrSlice(allocator);
        defer allocator.free(validators);
        const increments = try allocator.alloc(u16, validators.len);
        defer allocator.free(increments);
        for (validators, increments) |validator, *increment| increment.* = @intCast(validator.effective_balance / preset.EFFECTIVE_BALANCE_INCREMENT);

        const window = try allocator.create(@import("consensus_types").izar.PtcWindow.Type);
        defer allocator.destroy(window);
        try state.inner.getValue(allocator, "ptc_window", window);
        for (epochs, 0..) |window_epoch, i| {
            if (window_epoch < self.first_ptc_epoch or (i == 0 and window_epoch == epoch)) continue;
            errdefer std.debug.print("payload timeliness committees of epoch {d}\n", .{window_epoch});
            const entry = try self.ptcs.getOrPut(allocator, window_epoch);
            if (!entry.found_existing) {
                errdefer _ = self.ptcs.remove(window_epoch);
                entry.value_ptr.* = try (try self.committeesAt(state, window_epoch)).ptc(state, increments);
            }
            for (entry.value_ptr, window[i * slots_per_epoch ..][0..slots_per_epoch]) |expected, actual| {
                try std.testing.expectEqualSlices(u64, &expected, &actual);
            }
        }
    }
};
