//! Tests for `process_attestation_altair.zig`.

const std = @import("std");
const ct = @import("consensus_types");
const c = @import("constants");
const config = @import("config");
const preset = @import("preset").preset;
const active_preset = @import("preset").active_preset;
const xmss = @import("xmss");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const generateElectraState = @import("../test_utils/generate_state.zig").generateElectraState;
const state_transition = @import("../root.zig");
const getBlockRootAtSlot = state_transition.getBlockRootAtSlot;
const computeSigningRoot = state_transition.computeSigningRoot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const pq = @import("../utils/pq.zig");
const altair = @import("process_attestation_altair.zig");
const AttestationSignatureStats = altair.AttestationSignatureStats;

test "processAttestationsAltair should set Gloas participation past the unfolded chunks" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 850_000,
    });
    defer pool.deinit();

    // Gloas participation keeps its first 21 chunks (672 validators) unfolded, and each chunked
    // leaf after them holds 64 chunks (2048 validators), so 4096 validators reach the second leaf.
    const validator_count = 4096;
    const second_leaf_start = (21 + 64) * 32;
    const chain_config = if (active_preset == .mainnet)
        config.mainnet.chain_config
    else
        config.minimal.chain_config;
    const electra_state = try generateElectraState(allocator, &pool, chain_config, validator_count);
    var test_state = blk: {
        errdefer {
            electra_state.deinit();
            allocator.destroy(electra_state);
        }
        var fork_view = try electra_state.fork();
        const next_epoch = (try electra_state.slot()) / preset.SLOTS_PER_EPOCH + 1;
        break :blk try TestCachedBeaconState.initFromStateWithConfig(
            allocator,
            &pool,
            electra_state,
            .electra,
            try fork_view.get("epoch"),
            .{ .FULU_FORK_EPOCH = next_epoch, .GLOAS_FORK_EPOCH = next_epoch },
        );
    };
    defer test_state.deinit();
    const cached = test_state.cached_state;

    const gloas_epoch = cached.config.chain.GLOAS_FORK_EPOCH;
    const epoch_start_slot = gloas_epoch * preset.SLOTS_PER_EPOCH;
    const attestation_slot = epoch_start_slot + 1;
    try state_transition.processSlots(
        allocator,
        std.testing.io,
        cached,
        attestation_slot + preset.MIN_ATTESTATION_INCLUSION_DELAY,
        null,
        null,
    );
    const state = try cached.state.tryCastToFork(.gloas);

    var source: ct.phase0.Checkpoint.Type = undefined;
    try cached.state.currentJustifiedCheckpoint(&source);
    var attestation: ct.gloas.Attestation.Type = .{
        .aggregation_bits = .empty,
        .data = .{
            .slot = attestation_slot,
            .index = 0,
            .beacon_block_root = (try getBlockRootAtSlot(.gloas, state, attestation_slot, null)).*,
            .source = source,
            .target = .{
                .epoch = gloas_epoch,
                .root = (try getBlockRootAtSlot(.gloas, state, epoch_start_slot, null)).*,
            },
        },
        .signature = std.mem.zeroes(ct.primitive.BLSSignature.Type),
        .committee_bits = .empty,
    };
    defer attestation.aggregation_bits.deinit(allocator);
    var is_attester: [validator_count]bool = @splat(false);
    const epoch_cache = cached.epoch_cache;
    for (0..try epoch_cache.getCommitteeCountPerSlot(gloas_epoch, null)) |committee_index| {
        try attestation.committee_bits.set(committee_index, true);
        const committee = try epoch_cache.getBeaconCommittee(attestation_slot, committee_index, null);
        for (committee) |validator_index| {
            const bit_len = attestation.aggregation_bits.bit_len;
            try attestation.aggregation_bits.set(allocator, bit_len, true);
            is_attester[validator_index] = true;
        }
    }
    const late_attester = std.mem.findScalar(bool, is_attester[second_leaf_start..], true);
    try std.testing.expect(late_attester != null);

    // A clone shares participation nodes, so editing the state must leave the clone unchanged.
    var original = try cached.state.clone(.{ .transfer_cache = false });
    defer original.deinit();

    try altair.processAttestationsAltair(
        .gloas,
        allocator,
        std.testing.io,
        cached.config,
        cached.epoch_cache,
        state,
        &cached.proposer_rewards,
        &cached.slashings_cache,
        &.{attestation},
        null,
        false,
        null,
        null,
    );
    try cached.state.commit();

    const participation = try state.currentEpochParticipation();
    const values = try participation.getAll(allocator);
    defer allocator.free(values);
    const first_attester = std.mem.findScalar(bool, &is_attester, true).?;
    const flags = values[first_attester];
    const source_and_target = (1 << c.TIMELY_SOURCE_FLAG_INDEX) | (1 << c.TIMELY_TARGET_FLAG_INDEX);
    try std.testing.expectEqual(source_and_target, flags & source_and_target);
    var expected: ct.gloas.EpochParticipation.Type = .empty;
    defer expected.deinit(allocator);
    for (is_attester) |attester| try expected.append(allocator, if (attester) flags else 0);
    try std.testing.expectEqualSlices(u8, expected.items, values);
    var expected_root: [32]u8 = undefined;
    try ct.gloas.EpochParticipation.value.hashTreeRoot(&expected, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, try participation.hashTreeRoot());

    const original_participation = try original.castToFork(.gloas).currentEpochParticipation();
    const original_values = try original_participation.getAll(allocator);
    defer allocator.free(original_values);
    for (original_values) |value| try std.testing.expectEqual(@as(u8, 0), value);
}

const izar_epoch = 3;
// Four attesters in each slot's single committee
const izar_validator_count = 4 * preset.SLOTS_PER_EPOCH;

/// An Izar state with two attestations of the slots before it, each validator of their committees
/// signing with an XMSS key of its own
const IzarAttestations = struct {
    pool: Node.Pool,
    test_state: TestCachedBeaconState,
    attestations: [2]ct.izar.Attestation.Type,

    fn init(self: *IzarAttestations, allocator: std.mem.Allocator) !void {
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 200_000 });
        errdefer self.pool.deinit();

        const state = try initState(allocator, &self.pool);
        self.test_state = TestCachedBeaconState.initFromState(allocator, &self.pool, state, .izar, 0) catch |err| {
            state.deinit();
            allocator.destroy(state);
            return err;
        };
        errdefer self.test_state.deinit();
        const izar = state.castToFork(.izar);
        const cached = self.test_state.cached_state;
        const epoch_cache = cached.epoch_cache;

        var source: ct.phase0.Checkpoint.Type = undefined;
        try izar.currentJustifiedCheckpoint(&source);
        const target_root = (try getBlockRootAtSlot(.izar, izar, computeStartSlotAtEpoch(izar_epoch), null)).*;
        var initialized: usize = 0;
        errdefer for (self.attestations[0..initialized]) |*attestation| deinitAttestation(allocator, attestation);
        for (&self.attestations, 1..) |*attestation, distance| {
            const slot = (try izar.slot()) - distance;
            attestation.* = .{
                .aggregation_bits = .empty,
                .data = .{
                    .slot = slot,
                    .index = 0,
                    .beacon_block_root = (try getBlockRootAtSlot(.izar, izar, slot, null)).*,
                    .source = source,
                    .target = .{ .epoch = izar_epoch, .root = target_root },
                },
                .signature = .empty,
                .committee_bits = .empty,
            };
            initialized += 1;
            try attestation.committee_bits.set(0, true);

            const committee = try epoch_cache.getBeaconCommittee(slot, 0, null);
            const sorted = try allocator.dupe(u32, committee);
            defer allocator.free(sorted);
            std.mem.sortUnstable(u32, sorted, {}, std.sort.asc(u32));
            for (committee) |_| try attestation.aggregation_bits.set(allocator, attestation.aggregation_bits.bit_len, true);

            const domain = try cached.config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_ATTESTER, computeStartSlotAtEpoch(izar_epoch));
            var signing_root: [32]u8 = undefined;
            try computeSigningRoot(ct.phase0.AttestationData, &attestation.data, domain, &signing_root);
            const message = pq.xmssMessage(&signing_root);
            for (sorted) |index| {
                var seed: xmss.Seed = @splat(0);
                std.mem.writeInt(u32, seed[0..4], index, .little);
                var key = try xmss.SecretKey.generatePruned(&seed, 0, 0);
                defer key.deinit();
                try self.test_state.pubkey_cache.addXmssPubkey(std.testing.io, key.publicKey(), index);
                try attestation.signature.append(allocator, try key.sign(&message, 0));
            }
        }
    }

    fn initState(allocator: std.mem.Allocator, pool: *Node.Pool) !*AnyBeaconState {
        const state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(state);
        state.* = try AnyBeaconState.fromValue(allocator, pool, .izar, &ct.izar.BeaconState.default_value);
        errdefer state.deinit();
        const izar = state.castToFork(.izar);
        try izar.setSlot(computeStartSlotAtEpoch(izar_epoch) + 3);
        var validators = try izar.validators();
        var balances = try izar.balances();
        var previous_participation = try izar.previousEpochParticipation();
        var current_participation = try izar.currentEpochParticipation();
        var inactivity_scores = try izar.inactivityScores();
        var indices: [izar_validator_count]u64 = undefined;
        for (&indices, 0..) |*index, i| {
            index.* = i;
            var validator = ct.izar.Validator.default_value;
            std.mem.writeInt(u64, validator.pubkey[0..8], i + 1, .little);
            validator.max_effective_balance = preset.MAX_EFFECTIVE_BALANCE;
            validator.effective_balance = preset.MAX_EFFECTIVE_BALANCE;
            validator.exit_epoch = c.FAR_FUTURE_EPOCH;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            try validators.pushValue(&validator);
            try balances.push(preset.MAX_EFFECTIVE_BALANCE);
            try previous_participation.push(0);
            try current_participation.push(0);
            try inactivity_scores.push(0);
        }
        var sets = try izar.inner.get("attesting_sets");
        for (izar_epoch - 1..izar_epoch - 1 + preset.ATTESTING_SET_EPOCHS) |epoch| {
            const set: ct.izar.AttestingSet.Type = .{ .epoch = epoch, .core = .fromOwnedSlice(&indices), .orbit = .empty, .orbit_candidate_count = 0 };
            try sets.setValue(epoch % preset.ATTESTING_SET_EPOCHS, &set);
        }
        try state.commit();
        return state;
    }

    fn deinitAttestation(allocator: std.mem.Allocator, attestation: *ct.izar.Attestation.Type) void {
        attestation.aggregation_bits.deinit(allocator);
        attestation.signature.deinit(allocator);
    }

    fn deinit(self: *IzarAttestations) void {
        const allocator = self.test_state.allocator;
        for (&self.attestations) |*attestation| deinitAttestation(allocator, attestation);
        self.test_state.deinit();
        self.pool.deinit();
    }

    fn signatureCount(self: *const IzarAttestations) u64 {
        var count: u64 = 0;
        for (&self.attestations) |*attestation| count += attestation.signature.items.len;
        return count;
    }

    fn process(self: *IzarAttestations, state: *AnyBeaconState, stats: ?*AttestationSignatureStats) !void {
        const cached = self.test_state.cached_state;
        try altair.processAttestationsAltair(
            .izar,
            self.test_state.allocator,
            std.testing.io,
            cached.config,
            cached.epoch_cache,
            state.castToFork(.izar),
            &cached.proposer_rewards,
            &cached.slashings_cache,
            &self.attestations,
            null,
            true,
            stats,
            null,
        );
    }
};

test "processAttestationsAltair should report the XMSS verification of Izar attestation signatures" {
    var fixture: IzarAttestations = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.test_state.cached_state;
    var unobserved = try cached.state.clone(.{ .transfer_cache = false });
    defer unobserved.deinit();

    var stats: AttestationSignatureStats = .{};
    const before = AttestationSignatureStats.Point.now(std.testing.io);
    try fixture.process(cached.state, &stats);
    const after = AttestationSignatureStats.Point.now(std.testing.io);

    const count = fixture.signatureCount();
    try std.testing.expectEqual(2 * 4, count);
    try std.testing.expectEqual(count, stats.input_signatures);
    try std.testing.expectEqual(count, stats.fresh_verifications);
    const started = stats.started.?;
    const finished = stats.finished.?;
    try std.testing.expect(before.monotonic_ns <= started.monotonic_ns);
    try std.testing.expect(started.monotonic_ns < finished.monotonic_ns);
    try std.testing.expect(finished.monotonic_ns <= after.monotonic_ns);
    try std.testing.expect(started.wall_ns > 0 and finished.wall_ns > 0);

    try fixture.process(&unobserved, null);
    try cached.state.commit();
    try unobserved.commit();
    try std.testing.expectEqualSlices(u8, try unobserved.hashTreeRoot(), try cached.state.hashTreeRoot());
}

test "processAttestationsAltair should count the XMSS verifications begun up to an invalid signature" {
    var fixture: IzarAttestations = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const invalid = &fixture.attestations[1].signature.items[1];
    invalid[invalid.len - 1] ^= 1;

    var stats: AttestationSignatureStats = .{};
    try std.testing.expectError(error.InvalidSignature, fixture.process(fixture.test_state.cached_state.state, &stats));
    try std.testing.expectEqual(fixture.signatureCount(), stats.input_signatures);
    try std.testing.expectEqual(@as(u64, fixture.attestations[0].signature.items.len + 2), stats.fresh_verifications);
    try std.testing.expect(stats.started.?.monotonic_ns < stats.finished.?.monotonic_ns);
}
