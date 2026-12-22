//! Tests for `epoch_shuffling.zig`.

const std = @import("std");
const Sha256 = std.crypto.hash.sha2.Sha256;
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const active_preset = @import("preset").active_preset;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const EpochShuffling = @import("epoch_shuffling.zig").EpochShuffling;
const StratifiedSeeds = @import("epoch_shuffling.zig").StratifiedSeeds;
const computeEpochShuffling = @import("epoch_shuffling.zig").computeEpochShuffling;
const computeAttestingSetShufflingAtEpoch = @import("epoch_shuffling.zig").computeAttestingSetShufflingAtEpoch;
const AttestingSet = @import("attesting_set.zig").AttestingSet;
const computePayloadTimelinessCommitteesForEpoch = @import("seed.zig").computePayloadTimelinessCommitteesForEpoch;
const computePtcIndicesInto = @import("committee_indices.zig").computePtcIndicesInto;
const computeStartSlotAtEpoch = @import("epoch.zig").computeStartSlotAtEpoch;
const maxEffectiveBalanceAtFork = @import("validator.zig").maxEffectiveBalanceAtFork;
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const innerShuffleList = @import("swap_or_not_shuffle").innerShuffleList;
const pairs_per_task = @import("swap_or_not_shuffle").pairs_per_task;
const ComputeShuffledIndex = @import("swap_or_not_shuffle").ComputeShuffledIndex;

test "memory_safety: computeEpochShuffling retains caller ownership on allocation failure" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const input = try allocator.dupe(u32, &.{ 1, 7, 42 });
    defer allocator.free(input);

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });
    try std.testing.expectError(
        error.OutOfMemory,
        computeEpochShuffling(failing.allocator(), std.testing.io, test_state.cached_state.state, input, test_state.cached_state.epoch_cache.epoch),
    );
    try std.testing.expect(failing.has_induced_failure);
    try std.testing.expectEqualSlices(u32, &.{ 1, 7, 42 }, input);
}

test "EpochShuffling matches u64 shuffling near the u32 index limit" {
    const allocator = std.testing.allocator;
    for ([_]usize{ 0, 1, 2, 3, 31, 255, 256, 257, 4097 }) |count| {
        for ([_]u8{ 0, 1, 255 }) |seed_byte| {
            const input = try allocator.alloc(u32, count);
            defer allocator.free(input);
            for (input, 0..) |*index, i| index.* = std.math.maxInt(u32) - @as(u32, @intCast(i * 17));
            const seed = @as([32]u8, @splat(seed_byte));

            const expected = try allocator.alloc(u64, input.len);
            defer allocator.free(expected);
            for (input, expected) |index, *dest| dest.* = index;
            try innerShuffleList(u64, expected, &seed, preset.SHUFFLE_ROUND_COUNT, false);

            const actual = blk: {
                const active_indices = try allocator.dupe(u32, input);
                errdefer allocator.free(active_indices);
                break :blk try EpochShuffling.init(allocator, std.testing.io, seed, 42, active_indices);
            };
            defer actual.deinit();

            try std.testing.expectEqualSlices(u32, input, actual.active_indices);
            for (expected, actual.shuffling) |want, actual_index| try std.testing.expectEqual(want, actual_index);
            var offset: usize = 0;
            for (actual.committees) |committees| {
                for (committees) |committee| {
                    for (expected[offset..][0..committee.len], committee) |want, actual_index| try std.testing.expectEqual(want, actual_index);
                    offset += committee.len;
                }
            }
            try std.testing.expectEqual(count, offset);
        }
    }
}

test "EpochShuffling committees match spec compute_committee and share one committee buffer" {
    const allocator = std.testing.allocator;
    for ([_]usize{ 0, 1, 31, 256, 4097 }) |count| {
        const active_indices = try allocator.alloc(u32, count);
        for (active_indices, 0..) |*index, i| index.* = @intCast(i);
        const shuffling = EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(3)), 0, active_indices) catch |err| {
            allocator.free(active_indices);
            return err;
        };
        defer shuffling.deinit();

        const committees_per_slot = shuffling.committees_per_slot;
        const committee_count = committees_per_slot * preset.SLOTS_PER_EPOCH;
        try std.testing.expectEqual(committee_count, shuffling.all_committees.len);
        for (shuffling.committees, 0..) |slot_committees, slot| {
            try std.testing.expectEqual(committees_per_slot, slot_committees.len);
            try std.testing.expectEqual(shuffling.all_committees[slot * committees_per_slot ..].ptr, slot_committees.ptr);
            for (slot_committees, 0..) |committee, committee_index| {
                const index = slot * committees_per_slot + committee_index;
                const start = count * index / committee_count;
                const end = count * (index + 1) / committee_count;
                try std.testing.expectEqual(shuffling.shuffling[start..].ptr, committee.ptr);
                try std.testing.expectEqual(end - start, committee.len);
            }
        }
    }
}

test "EpochShuffling slices multiple committees per slot up to MAX_COMMITTEES_PER_SLOT" {
    const allocator = std.testing.allocator;
    const per_committee = preset.SLOTS_PER_EPOCH * preset.TARGET_COMMITTEE_SIZE;
    const counts = [_]usize{
        2 * per_committee + 7,
        3 * per_committee - 1,
        preset.MAX_COMMITTEES_PER_SLOT * per_committee + 13,
    };
    const expected_committees_per_slot = [_]usize{ 2, 2, preset.MAX_COMMITTEES_PER_SLOT };
    for (counts, expected_committees_per_slot) |count, expected_per_slot| {
        const active_indices = try allocator.alloc(u32, count);
        for (active_indices, 0..) |*index, i| index.* = @intCast(i);
        const shuffling = EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(9)), 0, active_indices) catch |err| {
            allocator.free(active_indices);
            return err;
        };
        defer shuffling.deinit();

        try std.testing.expectEqual(expected_per_slot, shuffling.committees_per_slot);
        const committee_count: u64 = expected_per_slot * preset.SLOTS_PER_EPOCH;
        var expected_start: usize = 0;
        for (shuffling.committees, 0..) |slot_committees, slot| {
            try std.testing.expectEqual(expected_per_slot, slot_committees.len);
            for (slot_committees, 0..) |committee, committee_index| {
                const index: u64 = slot * expected_per_slot + committee_index;
                const start: usize = @intCast(@as(u64, count) * index / committee_count);
                const end: usize = @intCast(@as(u64, count) * (index + 1) / committee_count);
                try std.testing.expectEqual(expected_start, start);
                try std.testing.expectEqualSlices(u32, shuffling.shuffling[start..end], committee);
                expected_start = end;
            }
        }
        try std.testing.expectEqual(count, expected_start);
    }
}

test "memory_safety: EpochShuffling.init frees output when committee allocation fails" {
    const allocator = std.testing.allocator;
    const active_indices = try allocator.dupe(u32, &.{ 1, 7, std.math.maxInt(u32) });
    defer allocator.free(active_indices);

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 1 });
    try std.testing.expectError(
        error.OutOfMemory,
        EpochShuffling.init(failing.allocator(), std.testing.io, @as([32]u8, @splat(0)), 0, active_indices),
    );
    try std.testing.expect(failing.has_induced_failure);
    try std.testing.expectEqual(failing.allocated_bytes, failing.freed_bytes);
    try std.testing.expectEqualSlices(u32, &.{ 1, 7, std.math.maxInt(u32) }, active_indices);
}

test "memory_safety: EpochShuffling.init should free partial allocations on OOM" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator) !void {
            const active_indices = try allocator.alloc(u32, 256);
            errdefer allocator.free(active_indices);
            for (active_indices, 0..) |*index, i| index.* = @intCast(i);

            const shuffling = try EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(0)), 0, active_indices);
            defer shuffling.deinit();
        }
    }.run, .{});
}

// Waits for the cancel request and re-arms it, so the first round still waiting on its tasks
// returns error.Canceled.
fn initAfterCancelRequest(allocator: std.mem.Allocator, io: std.Io, active_indices: []const u32) !*EpochShuffling {
    while (true) io.checkCancel() catch break;
    io.recancel();
    return EpochShuffling.init(allocator, io, @as([32]u8, @splat(0)), 0, active_indices);
}

test "memory_safety: EpochShuffling.init frees the shuffle output when canceled" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;
    // Long enough that every round splits into tasks. Awaiting them is the only cancelation point.
    const active_indices = try allocator.alloc(u32, 8 * pairs_per_task);
    for (active_indices, 0..) |*index, i| index.* = @intCast(i);

    var future = io.concurrent(initAfterCancelRequest, .{ allocator, io, active_indices }) catch {
        allocator.free(active_indices);
        return error.SkipZigTest;
    };
    const shuffling = future.cancel(io) catch |err| {
        allocator.free(active_indices);
        return try std.testing.expectEqual(error.Canceled, err);
    };
    // No round was still waiting on its tasks, so nothing observed the cancel.
    shuffling.deinit();
    return error.SkipZigTest;
}

const slots_per_epoch = preset.SLOTS_PER_EPOCH;
const strat_epoch = 10;
const strat_registry = 10_000;

/// The attesting sets of the stratified committee tests, as `gen_fixtures.py` builds them for the pyspec: the core in a
/// rank order unlike index order, the orbit the lowest indices outside it
fn stratifiedSet(allocator: std.mem.Allocator, core_size: usize, orbit_size: usize) !AttestingSet {
    const core = try allocator.alloc(u64, core_size);
    errdefer allocator.free(core);
    var in_core = try std.DynamicBitSetUnmanaged.initEmpty(allocator, strat_registry);
    defer in_core.deinit(allocator);
    for (core, 0..) |*index, i| {
        index.* = (i * 7919 + 17) % strat_registry;
        in_core.set(@intCast(index.*));
    }
    const orbit = try allocator.alloc(u64, orbit_size);
    errdefer allocator.free(orbit);
    var next: u64 = 0;
    for (orbit) |*index| {
        while (in_core.isSet(@intCast(next))) next += 1;
        index.* = next;
        next += 1;
    }
    return .{ .epoch = strat_epoch, .core = core, .orbit = orbit, .orbit_candidate_count = orbit_size };
}

fn stratifiedIncrements() [strat_registry]u16 {
    var increments: [strat_registry]u16 = undefined;
    for (&increments, 0..) |*increment, i| increment.* = @intCast(32 * (1 + (i * 37) % 256));
    return increments;
}

fn hashWith(seed: *const [32]u8, value: u64) [32]u8 {
    var preimage: [40]u8 = undefined;
    preimage[0..32].* = seed.*;
    std.mem.writeInt(u64, preimage[32..40], value, .little);
    var digest: [32]u8 = undefined;
    Sha256.hash(&preimage, &digest, .{});
    return digest;
}

/// `compute_slot_attesters` with one `compute_shuffled_index` per band, as the spec writes it
fn specSlotAttesters(allocator: std.mem.Allocator, band_seed: *const [32]u8, members: []const u32, position: usize) ![]u32 {
    var attesters: std.ArrayList(u32) = .empty;
    errdefer attesters.deinit(allocator);
    var start: usize = 0;
    while (start < members.len) : (start += slots_per_epoch) {
        const seed = hashWith(band_seed, start / slots_per_epoch);
        var band = try ComputeShuffledIndex.init(&seed, slots_per_epoch, preset.SHUFFLE_ROUND_COUNT);
        const offset = band.get(@intCast(position));
        if (start + offset < members.len) try attesters.append(allocator, members[start + offset]);
    }
    return attesters.toOwnedSlice(allocator);
}

/// `compute_committee(attesters, sha256(attester_seed + uint_to_bytes(slot)), index, count)`, one
/// `compute_shuffled_index` per member
fn specCommittee(allocator: std.mem.Allocator, attester_seed: *const [32]u8, slot: u64, attesters: []const u32, index: usize, count: usize) ![]u32 {
    const start = attesters.len * index / count;
    const end = attesters.len * (index + 1) / count;
    const committee = try allocator.alloc(u32, end - start);
    if (committee.len == 0) return committee;
    const seed = hashWith(attester_seed, slot);
    var shuffled = try ComputeShuffledIndex.init(&seed, @intCast(attesters.len), preset.SHUFFLE_ROUND_COUNT);
    for (committee, start..) |*member, i| member.* = attesters[shuffled.get(@intCast(i))];
    return committee;
}

test "stratified committees match get_beacon_committee computed one member at a time" {
    const allocator = std.testing.allocator;
    const two_committees = 2 * slots_per_epoch * preset.TARGET_COMMITTEE_SIZE;
    const cases = [_][2]usize{
        .{ 7168, 1024 },
        // One core exit halves the committee count on mainnet
        .{ 7167, 1024 },
        .{ 7168, 1023 },
        .{ two_committees - 2, 1 },
        .{ two_committees - 2, 2 },
        // Partial bands, one across the core and the orbit
        .{ 3 * slots_per_epoch + 5, slots_per_epoch - 3 },
        // A core smaller than one band
        .{ slots_per_epoch - 3, slots_per_epoch + 1 },
        .{ 2 * slots_per_epoch + 1, 0 },
        // Some slots have no members
        .{ slots_per_epoch - 5, 0 },
        .{ 0, 0 },
    };
    const seeds: StratifiedSeeds = .{ .attester = @splat(0x31), .band = @splat(0x62) };
    for (cases) |case| {
        var set = try stratifiedSet(allocator, case[0], case[1]);
        defer set.deinit(allocator);
        const shuffling = try EpochShuffling.initStratified(allocator, std.testing.io, seeds, &set);
        defer shuffling.deinit();

        const members = try allocator.alloc(u32, case[0] + case[1]);
        defer allocator.free(members);
        for (set.core, 0..) |index, i| members[i] = @intCast(index);
        for (set.orbit, set.core.len..) |index, i| members[i] = @intCast(index);

        const sorted = try allocator.dupe(u32, members);
        defer allocator.free(sorted);
        std.mem.sortUnstable(u32, sorted, {}, std.sort.asc(u32));
        try std.testing.expectEqualSlices(u32, sorted, shuffling.active_indices);
        try std.testing.expectEqual(members.len, shuffling.shuffling.len);

        const count = @max(1, @min(preset.MAX_COMMITTEES_PER_SLOT, members.len / slots_per_epoch / preset.TARGET_COMMITTEE_SIZE));
        try std.testing.expectEqual(count, shuffling.committees_per_slot);
        if (active_preset == .mainnet and case[1] == 1024) try std.testing.expectEqual(@as(usize, if (case[0] == 7168) 2 else 1), count);

        for (shuffling.committees, 0..) |slot_committees, position| {
            const attesters = try specSlotAttesters(allocator, &seeds.band, members, position);
            defer allocator.free(attesters);
            var slot_members: std.ArrayList(u32) = .empty;
            defer slot_members.deinit(allocator);
            const slot = computeStartSlotAtEpoch(strat_epoch) + position;
            for (slot_committees, 0..) |committee, index| {
                const expected = try specCommittee(allocator, &seeds.attester, slot, attesters, index, count);
                defer allocator.free(expected);
                try std.testing.expectEqualSlices(u32, expected, committee);
                try slot_members.appendSlice(allocator, committee);
            }
            try std.testing.expectEqualSlices(u32, slot_members.items, shuffling.slotMembers(position));
        }
    }
}

test "memory_safety: EpochShuffling.initStratified frees partial allocations on OOM" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator) !void {
            var set = try stratifiedSet(allocator, 3 * slots_per_epoch + 5, slots_per_epoch - 3);
            defer set.deinit(allocator);
            const shuffling = try EpochShuffling.initStratified(allocator, std.testing.io, .{ .attester = @splat(1), .band = @splat(2) }, &set);
            defer shuffling.deinit();
        }
    }.run, .{});
}

fn initIzarState(allocator: std.mem.Allocator, pool: *Node.Pool, mix: *const [32]u8) !AnyBeaconState {
    var state = try AnyBeaconState.fromValue(allocator, pool, .izar, &ct.izar.BeaconState.default_value);
    errdefer state.deinit();
    const izar = state.castToFork(.izar);
    try izar.setSlot(computeStartSlotAtEpoch(strat_epoch));
    try izar.setRandaoMix(strat_epoch + preset.EPOCHS_PER_HISTORICAL_VECTOR - preset.MIN_SEED_LOOKAHEAD - 1, mix);
    return state;
}

fn setAttestingSet(state: *AnyBeaconState, set: *const AttestingSet) !void {
    const value: ct.izar.AttestingSet.Type = .{
        .epoch = set.epoch,
        .core = .fromOwnedSlice(set.core),
        .orbit = .fromOwnedSlice(set.orbit),
        .orbit_candidate_count = set.orbit_candidate_count,
    };
    var sets = try state.castToFork(.izar).inner.get("attesting_sets");
    try sets.setValue(@intCast(set.epoch % preset.ATTESTING_SET_EPOCHS), &value);
}

test "the payload timeliness committee of a slot draws from the members of its committees when slots differ in size" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    var state = try initIzarState(allocator, &pool, &@as([32]u8, @splat(0x5a)));
    defer state.deinit();
    const increments = stratifiedIncrements();

    // Slots of one flat shuffle would start elsewhere in some case
    var moved = false;
    for ([_][2]usize{ .{ 7167, 1023 }, .{ 7168, 1025 }, .{ 3 * slots_per_epoch + 5, slots_per_epoch - 3 } }) |case| {
        var set = try stratifiedSet(allocator, case[0], case[1]);
        defer set.deinit(allocator);
        try setAttestingSet(&state, &set);
        const shuffling = try computeAttestingSetShufflingAtEpoch(allocator, std.testing.io, state.castToFork(.izar), strat_epoch);
        defer shuffling.deinit();

        for (0..slots_per_epoch) |position| moved = moved or shuffling.slot_offsets[position] != shuffling.shuffling.len * position / slots_per_epoch;

        const ptc = try computePayloadTimelinessCommitteesForEpoch(.izar, std.testing.io, state.castToFork(.izar), strat_epoch, shuffling, &increments);
        var ptc_seed: [32]u8 = undefined;
        try @import("seed.zig").getSeed(.izar, state.castToFork(.izar), strat_epoch, @import("constants").DOMAIN_PTC_ATTESTER, &ptc_seed);
        for (shuffling.committees, 0..) |slot_committees, position| {
            var slot_members: std.ArrayList(u32) = .empty;
            defer slot_members.deinit(allocator);
            for (slot_committees) |committee| try slot_members.appendSlice(allocator, committee);
            var expected: [preset.PTC_SIZE_IZAR]u32 = undefined;
            const seed = hashWith(&ptc_seed, computeStartSlotAtEpoch(strat_epoch) + position);
            try computePtcIndicesInto(&seed, slot_members.items, &increments, @intCast(maxEffectiveBalanceAtFork(.izar)), preset.EFFECTIVE_BALANCE_INCREMENT, &expected);
            for (expected, ptc[position]) |want, actual| try std.testing.expectEqual(@as(u64, want), actual);
        }
    }
    try std.testing.expect(moved);
}

const PyspecCase = struct {
    name: []const u8,
    core: usize,
    orbit: usize,
    committees: []const u8,
    ptc: []const u8,
};

/// Digests of `gen_fixtures.py` over the pyspec of consensus-specs#54 at fa60cfeff, one case per RANDAO mix
/// `sha256(uint_to_bytes(uint64(case number)))`
const pyspec_cases: []const PyspecCase = switch (active_preset) {
    .mainnet => &.{
        .{ .name = "full", .core = 7168, .orbit = 1024, .committees = "2c00306849164b800c8f5f5293837055e628b38e6fa70c59be505c892a65c717", .ptc = "f894846f918c2dbdee4f472f3edd2aad559908ee44d490c46a364c5d6cc1cbc9" },
        .{ .name = "core_short", .core = 7167, .orbit = 1024, .committees = "5d0047931dfebd9b3120c338b38e4a02fe7c42130a2071c097c5a59432c89383", .ptc = "de1696639cca124c4516c7e574731f342cd55ec38fccf502d1e93fedf15486be" },
        .{ .name = "orbit_short", .core = 7168, .orbit = 1023, .committees = "87dfe50f0e6c31e54de378018bcf8728dd48f3c2199743bf77b96897e60410f3", .ptc = "231e38d0b9a99081f77dc058a36dc0ec2d7d6c430d0b0d8f490182801bbbf3d0" },
        .{ .name = "two_committees_uneven", .core = 7168, .orbit = 1025, .committees = "7494c3dbc53298c51d25d248355bd8b68f75eb5e2e8aa69c03eba61e7ecb8db6", .ptc = "70181d2468060f363df0bcd28aef2ba492722d603b3b36c244eeb25db2dadd29" },
        .{ .name = "partial_bands", .core = 70, .orbit = 9, .committees = "5763a8b2e42b168c074e6a640184d9ec5570b26ffd17c139fc5525cb819bb0d5", .ptc = "46b69228a488fd1e8fdbd26b7517b617f8691788fdb4ac64f1a2f75c6d43fd4d" },
        .{ .name = "core_below_band", .core = 20, .orbit = 50, .committees = "8361cec03298831d1cfc43dc1e585238522922fadafafcc919d11fa5fb787f2f", .ptc = "45f83c5a3fc7ceda26b9b5a9c0c25a7fdf56a58314500da428146b18f1507ed8" },
        .{ .name = "empty_orbit", .core = 100, .orbit = 0, .committees = "be3ca8dc3932232794fd0be0ba3901a116be3f2a24e5ebfcb4102a28430db1cb", .ptc = "6b8540b59e2c957bd78e1bb46d2c2f2ded525d9ab4bb3d4dbc1688b0f87854b0" },
    },
    .minimal => &.{
        .{ .name = "full", .core = 7168, .orbit = 1024, .committees = "c77f92d698b1089417a595d58ff11280f394e6f841ac4b0f33e5572afee1a24e", .ptc = "ea0db577040e97d289356ce936504fc4f05c090a25851e63e008d54898a7eee6" },
        .{ .name = "core_short", .core = 7167, .orbit = 1024, .committees = "954a28e4b94b2e7ff6fdebcf0e42b5bed25d715d990b1e033980ed84641c0679", .ptc = "bfe6e0a4fa608bbbf1950c2bfd48e474c9cd5bf1cf4644af8f87265362bb0817" },
        .{ .name = "orbit_short", .core = 7168, .orbit = 1023, .committees = "1da4cb5f592b4e540f157b61eb463314171d9bb8d5890d6beda7dd84dfe693ab", .ptc = "1d09164c4fdabb49fd9c33956058da9a1c1611976698ba9fd62c839649403d9d" },
        .{ .name = "partial_bands", .core = 21, .orbit = 5, .committees = "bbd43bc05fa6887f0726f06ee690d2387cf0e724e26ab7de6090e99ce23bc443", .ptc = "99e1ef433c2e3aa8bf98ef2c6b1301a7ea87533a8cb9ff5d90d56a11ae099139" },
        .{ .name = "core_below_band", .core = 5, .orbit = 12, .committees = "90230325f20c09e7771c3980492fe8e000a871656507c0cba3677a4f7fc24282", .ptc = "96ef5567cb7122f1ad44bb88f0bd7baf629f1e744f2b97e1afc535ceaea843f1" },
        .{ .name = "committee_count_2", .core = 60, .orbit = 35, .committees = "07b526c4539263edf95eede0339fa78560ec07fcb77e8a54357fa3ca4f460a24", .ptc = "4431f9e142db8f9e7c8ae79e2328b77b4dcb7bc146c58a87897200abc142b3a1" },
        .{ .name = "committee_count_3", .core = 60, .orbit = 36, .committees = "91a37f45862030eb5e0cfb64c4a933cdb3a8dbc9d17e2181856d74201706bf71", .ptc = "536e6e53f83eb3db72b06e964d9d902133bfca38ac9210b56b5266af17a79a9d" },
        .{ .name = "empty_orbit", .core = 100, .orbit = 0, .committees = "50280662fb046df9898d988d3d284595dd0ad721de6e944fda5992d4d99adfb8", .ptc = "cdf4ce5f6dcc766ecfed27bf8d8bc272b59b2c7e3986f196f3c067ba50bc496f" },
    },
    else => &.{},
};

fn committeesDigest(shuffling: *const EpochShuffling) [32]u8 {
    var hasher = Sha256.init(.{});
    for (shuffling.committees) |slot_committees| {
        for (slot_committees) |committee| {
            var buffer: [8]u8 = undefined;
            std.mem.writeInt(u64, &buffer, committee.len, .little);
            hasher.update(&buffer);
            for (committee) |index| {
                std.mem.writeInt(u64, &buffer, index, .little);
                hasher.update(&buffer);
            }
        }
    }
    return hasher.finalResult();
}

test "stratified committees and payload timeliness committees match the pyspec" {
    if (pyspec_cases.len == 0) return error.SkipZigTest;
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();
    const increments = stratifiedIncrements();
    for (pyspec_cases, 0..) |case, case_number| {
        var mix_preimage: [8]u8 = undefined;
        std.mem.writeInt(u64, &mix_preimage, case_number, .little);
        var mix: [32]u8 = undefined;
        Sha256.hash(&mix_preimage, &mix, .{});
        var state = try initIzarState(allocator, &pool, &mix);
        defer state.deinit();
        errdefer std.debug.print("pyspec case {s}\n", .{case.name});
        var set = try stratifiedSet(allocator, case.core, case.orbit);
        defer set.deinit(allocator);
        try setAttestingSet(&state, &set);

        const shuffling = try computeAttestingSetShufflingAtEpoch(allocator, std.testing.io, state.castToFork(.izar), strat_epoch);
        defer shuffling.deinit();
        const committees = committeesDigest(shuffling);
        try std.testing.expectEqualStrings(case.committees, &std.fmt.bytesToHex(committees, .lower));

        const ptc = try computePayloadTimelinessCommitteesForEpoch(.izar, std.testing.io, state.castToFork(.izar), strat_epoch, shuffling, &increments);
        var hasher = Sha256.init(.{});
        for (ptc) |slot_ptc| {
            for (slot_ptc) |index| {
                var buffer: [8]u8 = undefined;
                std.mem.writeInt(u64, &buffer, index, .little);
                hasher.update(&buffer);
            }
        }
        try std.testing.expectEqualStrings(case.ptc, &std.fmt.bytesToHex(hasher.finalResult(), .lower));
    }
}
