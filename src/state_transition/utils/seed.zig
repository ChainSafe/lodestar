const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const Allocator = std.mem.Allocator;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const Sha256 = std.crypto.hash.sha2.Sha256;
const Epoch = types.primitive.Epoch.Type;
const DomainType = types.primitive.DomainType.Type;
const c = @import("constants");
const EPOCHS_PER_HISTORICAL_VECTOR = preset.EPOCHS_PER_HISTORICAL_VECTOR;
const MIN_SEED_LOOKAHEAD = preset.MIN_SEED_LOOKAHEAD;
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const EffectiveBalanceIncrements = @import("../cache/effective_balance_increments.zig").EffectiveBalanceIncrements;
const computeStartSlotAtEpoch = @import("./epoch.zig").computeStartSlotAtEpoch;
const computeEpochAtSlot = @import("./epoch.zig").computeEpochAtSlot;
const EpochShuffling = @import("./epoch_shuffling.zig").EpochShuffling;
const committee_indices = @import("./committee_indices.zig");
const CommitteeIndicesError = committee_indices.CommitteeIndicesError;
const computeProposerIndex = committee_indices.computeProposerIndex;
const computePtcIndicesInto = committee_indices.computePtcIndicesInto;
const computeSyncCommitteeIndicesInto = committee_indices.computeSyncCommitteeIndicesInto;
const maxEffectiveBalanceAtFork = @import("./validator.zig").maxEffectiveBalanceAtFork;

fn ProposerSlots(comptime fork_seq: ForkSeq) type {
    return struct {
        epoch_seed: [32]u8,
        start_slot: u64,
        active_indices: []const u32,
        effective_balance_increments: []const u16,
        out: []ValidatorIndex,
        errors: []?CommitteeIndicesError,

        // Runs on several threads at once and writes only slot `i` of `out` and `errors`.
        fn computeSlot(self: *const @This(), i: usize) void {
            // epoch_seed is 32 bytes, slot is 8 bytes
            var buffer: [40]u8 = @as([(32 + 8)]u8, @splat(0));
            @memcpy(buffer[0..32], self.epoch_seed[0..]);
            std.mem.writeInt(u64, buffer[32..][0..8], self.start_slot + i, .little);

            var seed: [32]u8 = undefined;
            Sha256.hash(buffer[0..], &seed, .{});

            self.out[i] = computeProposerIndex(
                &seed,
                self.active_indices,
                self.effective_balance_increments,
                if (comptime fork_seq.gte(.electra)) .two else .one,
                comptime maxEffectiveBalanceAtFork(fork_seq),
                preset.EFFECTIVE_BALANCE_INCREMENT,
                preset.SHUFFLE_ROUND_COUNT,
            ) catch |err| {
                self.errors[i] = err;
                return;
            };
        }
    };
}

/// Computes the proposer of every slot of `epoch` into `out`, one task per slot on `io`.
pub fn computeProposers(
    comptime fork_seq: ForkSeq,
    io: std.Io,
    epoch_seed: [32]u8,
    epoch: Epoch,
    active_indices: []const u32,
    effective_balance_increments: EffectiveBalanceIncrements,
    out: []ValidatorIndex,
    diag: ?*Diagnostics,
) !void {
    std.debug.assert(out.len == preset.SLOTS_PER_EPOCH);
    var errors: [preset.SLOTS_PER_EPOCH]?CommitteeIndicesError = @splat(null);
    const slots: ProposerSlots(fork_seq) = .{
        .epoch_seed = epoch_seed,
        .start_slot = computeStartSlotAtEpoch(epoch),
        .active_indices = active_indices,
        .effective_balance_increments = effective_balance_increments.items,
        .out = out,
        .errors = &errors,
    };
    var group: std.Io.Group = .init;
    for (0..preset.SLOTS_PER_EPOCH) |i| group.async(io, ProposerSlots(fork_seq).computeSlot, .{ &slots, i });
    try group.await(io);
    for (errors, 0..) |maybe_err, i| {
        if (maybe_err) |err| {
            Diagnostics.fallback(
                diag,
                "operation=select_proposer slot={d} active_validators={d} rounds={d}",
                .{ slots.start_slot + i, active_indices.len, preset.SHUFFLE_ROUND_COUNT },
            );
            return err;
        }
    }
}

pub fn getNextSyncCommitteeIndices(comptime fork: ForkSeq, allocator: Allocator, io: std.Io, state: *BeaconState(fork), active_indices: []const u32, effective_balance_increments: EffectiveBalanceIncrements, out: *[preset.SYNC_COMMITTEE_SIZE]ValidatorIndex, diag: ?*Diagnostics) !void {
    const epoch = computeEpochAtSlot(try state.slot()) + 1;
    errdefer Diagnostics.fallback(
        diag,
        "operation=select_sync_committee epoch={d} active_validators={d} rounds={d}",
        .{ epoch, active_indices.len, preset.SHUFFLE_ROUND_COUNT },
    );
    var seed: [32]u8 = undefined;
    try getSeed(fork, state, epoch, c.DOMAIN_SYNC_COMMITTEE, &seed);
    var indices: [preset.SYNC_COMMITTEE_SIZE]u32 = undefined;
    try computeSyncCommitteeIndicesInto(
        allocator,
        io,
        &seed,
        active_indices,
        effective_balance_increments.items,
        if (comptime fork.gte(.electra)) .two else .one,
        comptime maxEffectiveBalanceAtFork(fork),
        preset.EFFECTIVE_BALANCE_INCREMENT,
        preset.SHUFFLE_ROUND_COUNT,
        &indices,
    );
    for (indices, out) |index, *dest| dest.* = index;
}

pub fn getRandaoMix(comptime fork: ForkSeq, state: *BeaconState(fork), epoch: Epoch) !*const [32]u8 {
    var randao_mixes = try state.randaoMixes();
    return try randao_mixes.getFieldRoot(epoch % EPOCHS_PER_HISTORICAL_VECTOR);
}

pub fn getSeed(comptime fork: ForkSeq, state: *BeaconState(fork), epoch: Epoch, domain_type: DomainType, out: *[32]u8) !void {
    const mix = try getRandaoMix(fork, state, epoch + EPOCHS_PER_HISTORICAL_VECTOR - MIN_SEED_LOOKAHEAD - 1);
    var epoch_buf: [8]u8 = undefined;
    std.mem.writeInt(u64, &epoch_buf, epoch, .little);
    var buffer = @as([(types.primitive.DomainType.length + 8 + types.primitive.Bytes32.length)]u8, @splat(0));
    @memmove(buffer[0..domain_type.len], domain_type[0..]);
    @memmove(buffer[domain_type.len..(domain_type.len + 8)], epoch_buf[0..]);
    @memmove(buffer[(domain_type.len + 8)..], mix[0..]);
    Sha256.hash(buffer[0..], out, .{});
}

/// [Modified in PQ:EIP8530] Izar draws `PTC_SIZE_PQ` members.
pub fn ptcSize(comptime fork: ForkSeq) usize {
    return if (comptime fork.gte(.izar)) preset.PTC_SIZE_PQ else preset.PTC_SIZE;
}

fn PtcSlots(comptime ptc_size: usize) type {
    return struct {
        const Self = @This();

        epoch_seed: [32]u8,
        start_slot: u64,
        shuffling: []const u32,
        effective_balance_increments: []const u16,
        max_effective_balance: i64,
        out: *[preset.SLOTS_PER_EPOCH][ptc_size]ValidatorIndex,
        errors: *[preset.SLOTS_PER_EPOCH]?CommitteeIndicesError,

        fn computeSlot(self: *const Self, i: usize) void {
            var seed_input: [40]u8 = undefined;
            @memcpy(seed_input[0..32], &self.epoch_seed);
            std.mem.writeInt(u64, seed_input[32..][0..8], self.start_slot + i, .little);
            var seed: [32]u8 = undefined;
            Sha256.hash(&seed_input, &seed, .{});
            // EpochShuffling partitions one contiguous array, so the slot slice needs no copy.
            const start = self.shuffling.len * i / preset.SLOTS_PER_EPOCH;
            const end = self.shuffling.len * (i + 1) / preset.SLOTS_PER_EPOCH;
            var committee: [ptc_size]u32 = undefined;
            computePtcIndicesInto(
                &seed,
                self.shuffling[start..end],
                self.effective_balance_increments,
                self.max_effective_balance,
                preset.EFFECTIVE_BALANCE_INCREMENT,
                &committee,
            ) catch |err| {
                self.errors[i] = err;
                return;
            };
            for (committee, &self.out[i]) |index, *dest| dest.* = index;
        }
    };
}

/// Computes the payload timeliness committee of every slot of `epoch`, one task per slot on `io`.
pub fn computePayloadTimelinessCommitteesForEpoch(
    comptime fork: ForkSeq,
    io: std.Io,
    state: *BeaconState(fork),
    epoch: Epoch,
    shuffling: *const EpochShuffling,
    effective_balance_increments: []const u16,
) ![preset.SLOTS_PER_EPOCH][ptcSize(fork)]ValidatorIndex {
    var epoch_seed: [32]u8 = undefined;
    try getSeed(fork, state, epoch, c.DOMAIN_PTC_ATTESTER, &epoch_seed);
    var result: [preset.SLOTS_PER_EPOCH][ptcSize(fork)]ValidatorIndex = undefined;
    var errors: [preset.SLOTS_PER_EPOCH]?CommitteeIndicesError = @splat(null);
    const Slots = PtcSlots(ptcSize(fork));
    const slots: Slots = .{
        .epoch_seed = epoch_seed,
        .start_slot = computeStartSlotAtEpoch(epoch),
        .shuffling = shuffling.shuffling,
        .effective_balance_increments = effective_balance_increments,
        .max_effective_balance = comptime maxEffectiveBalanceAtFork(fork),
        .out = &result,
        .errors = &errors,
    };
    var group: std.Io.Group = .init;
    for (0..preset.SLOTS_PER_EPOCH) |i| group.async(io, Slots.computeSlot, .{ &slots, i });
    try group.await(io);
    for (errors) |maybe_err| if (maybe_err) |err| return err;
    return result;
}

test "proposer selection reports the first failed slot after joining workers" {
    var diag: Diagnostics = .{};
    var out: [preset.SLOTS_PER_EPOCH]ValidatorIndex = undefined;
    try std.testing.expectError(error.EmptyActiveIndices, computeProposers(.phase0, std.testing.io, @splat(0), 2, &.{}, .empty, &out, &diag));

    var expected_buf: [128]u8 = undefined;
    const expected = try std.fmt.bufPrint(&expected_buf, "EmptyActiveIndices operation=select_proposer slot={d} active_validators=0 rounds={d}", .{ 2 * preset.SLOTS_PER_EPOCH, preset.SHUFFLE_ROUND_COUNT });
    var actual_buf: [128]u8 = undefined;
    var actual = std.Io.Writer.fixed(&actual_buf);
    try diag.write(error.EmptyActiveIndices, &actual);
    try std.testing.expectEqualStrings(expected, actual.buffered());
}
