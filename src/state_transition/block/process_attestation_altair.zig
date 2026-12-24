const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const metrics = @import("../metrics.zig");
const Allocator = std.mem.Allocator;
const types = @import("consensus_types");
const Epoch = types.primitive.Epoch.Type;
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const preset = @import("preset").preset;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const ProposerRewards = @import("../cache/state_cache.zig").ProposerRewards;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const SlashingsCache = @import("../cache/slashings_cache.zig").SlashingsCache;
const c = @import("constants");
const RootCache = @import("../cache/root_cache.zig").RootCache;
const validateAttestation = @import("./process_attestation_phase0.zig").validateAttestation;
const getAttestationWithIndicesSignatureSet = @import("../signature_sets/indexed_attestation.zig").getAttestationWithIndicesSignatureSet;
const validateAggregatedSignatureSet = @import("../utils/signature_sets.zig").validateAggregatedSignatureSet;
const getBeaconProposer = @import("../cache/get_beacon_proposer.zig").getBeaconProposer;
const Checkpoint = types.phase0.Checkpoint.Type;
const isTimelyTarget = @import("./process_attestation_phase0.zig").isTimelyTarget;
const increaseBalance = @import("../utils/balance.zig").increaseBalance;
const isAttestationSameSlotRootCache = @import("../utils/gloas.zig").isAttestationSameSlotRootCache;
const attesting_set = @import("../utils/attesting_set.zig");
const pq = @import("../utils/pq.zig");
const hasTargetUnslashedBalances = @import("../utils/target_unslashed_balance.zig").hasTargetUnslashedBalances;
const computeSigningRoot = @import("../utils/signing_root.zig").computeSigningRoot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const participationFlagWeights = @import("../epoch/get_rewards_and_penalties.zig").participationFlagWeights;

const PROPOSER_REWARD_DOMINATOR = ((c.WEIGHT_DENOMINATOR - c.PROPOSER_WEIGHT) * c.WEIGHT_DENOMINATOR) / c.PROPOSER_WEIGHT;

/// Same to https://github.com/ethereum/eth2.0-specs/blob/v1.1.0-alpha.5/specs/altair/beacon-chain.md#has_flag
const TIMELY_SOURCE = 1 << c.TIMELY_SOURCE_FLAG_INDEX;
const TIMELY_TARGET = 1 << c.TIMELY_TARGET_FLAG_INDEX;
const TIMELY_HEAD = 1 << c.TIMELY_HEAD_FLAG_INDEX;
const SLOTS_PER_EPOCH_SQRT = std.math.sqrt(preset.SLOTS_PER_EPOCH);

/// The XMSS verification of the signatures of an Izar block's attestations, excluding those of its
/// attester slashings. Filled only when signatures are verified. The interval from `started` to
/// `finished` also spans the processing of each attestation between their verifications.
pub const AttestationSignatureStats = struct {
    pub const Point = struct {
        /// `std.Io.Clock.real`, nanoseconds since the Unix epoch
        wall_ns: i64,
        /// `std.Io.Clock.awake`: `CLOCK_MONOTONIC` on Linux, as Node's `process.hrtime.bigint()`
        monotonic_ns: i64,

        pub fn now(io: std.Io) Point {
            return .{
                .wall_ns = std.math.lossyCast(i64, std.Io.Clock.real.now(io).nanoseconds),
                .monotonic_ns = std.math.lossyCast(i64, std.Io.Clock.awake.now(io).nanoseconds),
            };
        }
    };

    /// The signatures of the block's attestations
    input_signatures: u64 = 0,
    /// The `xmssVerify` calls begun, including one that failed
    fresh_verifications: u64 = 0,
    /// Before the signature work of the first attestation, if any began
    started: ?Point = null,
    /// After the last `xmssVerify` returned, if any did
    finished: ?Point = null,
};

/// AT = AttestationType
/// for phase0 it's `types.phase0.Attestation.Type`
/// for electra it's `types.electra.Attestation.Type`
pub fn processAttestationsAltair(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    proposer_rewards: *ProposerRewards,
    slashings_cache: *const SlashingsCache,
    attestations: []const ForkTypes(fork).Attestation.Type,
    parent_slot: ?u64,
    verify_signature: bool,
    stats: ?*AttestationSignatureStats,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=processAttestations fork={s} epoch={d} attestations={d}",
        .{ @tagName(fork), epoch_cache.epoch, attestations.len },
    );
    const effective_balance_increments = epoch_cache.effective_balance_increments.get().items;
    const state_slot = try state.slot();
    const current_epoch = epoch_cache.epoch;

    const root_cache = try RootCache(fork).init(allocator, state);
    // TODO: should use arena allocator per block processing?
    defer root_cache.deinit();

    // Process all attestations first and then increase the balance of the proposer once
    var new_seen_attesters: u64 = 0;
    var new_seen_attesters_effective_balance: u64 = 0;

    var payment_weight: [2 * preset.SLOTS_PER_EPOCH]u64 = @splat(0);
    var proposer_reward: u64 = 0;
    const flag_weights = comptime participationFlagWeights(fork);
    const tracks_target_balances = comptime hasTargetUnslashedBalances(fork);

    const signature_stats: ?*AttestationSignatureStats = if (fork.gte(.izar) and verify_signature) stats else null;
    var max_bit_len: usize = 0;
    var signature_count: u64 = 0;
    for (attestations) |*attestation| {
        max_bit_len = @max(max_bit_len, attestation.aggregation_bits.bit_len);
        if (comptime fork.gte(.izar)) signature_count += attestation.signature.items.len;
    }
    if (signature_stats) |s| s.input_signatures = signature_count;

    const attesting_indices_buffer = try allocator.alloc(ValidatorIndex, max_bit_len);
    defer allocator.free(attesting_indices_buffer);

    // [New in PQ:EIP8558] The orbits of the current and previous epochs, whose attesters are
    // rewarded more for attesting less often
    var orbits: [2]?attesting_set.AttestingSet = .{ null, null };
    defer for (&orbits) |*orbit| if (orbit.*) |*set| set.deinit(allocator);
    var orbit_signature_count: usize = 0;
    if (comptime fork.gte(.izar)) {
        orbits[0] = try attesting_set.readAttestingSet(allocator, state, current_epoch);
        orbits[1] = try attesting_set.readAttestingSet(allocator, state, if (current_epoch == 0) 0 else current_epoch - 1);
    }

    var current_participation = try (try state.currentEpochParticipation()).editor();
    defer current_participation.deinit();
    var previous_participation = try (try state.previousEpochParticipation()).editor();
    defer previous_participation.deinit();

    for (attestations, 0..) |*attestation, i| {
        errdefer Diagnostics.fallback(diag, "operation=attestation index={d} slot={d}", .{ i, attestation.data.slot });
        const data = &attestation.data;
        try validateAttestation(fork, epoch_cache, state, attestation, diag);

        // Retrieve the validator indices from the attestation participation bitfield
        const attesting_indices =
            try epoch_cache.getAttestingIndicesInto(fork, attestation, attesting_indices_buffer, diag);

        // this check is done last because its the most expensive (if signature verification is toggled on)
        // Unlike phase0 which calls validateIndexedAttestation, altair+ only verifies the signature
        // since the other checks (sorting, bounds) are already done in validateAttestation above.
        if (comptime fork.gte(.izar)) {
            try verifyXmssAttestation(allocator, io, config, epoch_cache, attestation, attesting_indices, verify_signature, signature_stats, diag);
        } else if (verify_signature) {
            const sig_set = try getAttestationWithIndicesSignatureSet(
                allocator,
                io,
                config,
                epoch_cache,
                &attestation.data,
                attestation.signature,
                attesting_indices,
                diag,
            );
            defer allocator.free(sig_set.pubkeys);
            try validateAggregatedSignatureSet(&sig_set, data.slot, error.InvalidSignature, "attestation.signature", diag);
        }

        const in_current_epoch = data.target.epoch == current_epoch;
        const epoch_participation =
            if (in_current_epoch) &current_participation else &previous_participation;
        const flags_attestation = try getAttestationParticipationStatus(fork, data, state_slot - data.slot, current_epoch, root_cache, parent_slot, diag);
        const same_slot = if (comptime fork.gte(.gloas)) try isAttestationSameSlotRootCache(fork, root_cache, data, diag) else false;

        // For each participant, update their participation
        // In epoch processing, this participation info is used to calculate balance updates
        var total_balance_increments_with_weight: u64 = 0;
        var proposer_reward_numerator_pq: u64 = 0;
        const orbit: ?*const attesting_set.AttestingSet = if (comptime fork.gte(.izar))
            (if (in_current_epoch) &orbits[0].? else &orbits[1].?)
        else
            null;
        for (attesting_indices) |validator_index| {
            if (orbit) |set| {
                if (set.isInOrbit(validator_index)) orbit_signature_count += 1;
            }
            const flags = try epoch_participation.get(validator_index);
            // Returns flags that are NOT set before (~ bitwise NOT) AND are set after
            const flags_new_set = ~flags & flags_attestation;
            if (flags_new_set == 0) continue;

            // For normal block, > 90% of attestations belong to current epoch
            // At epoch boundary, 100% of attestations belong to previous epoch
            // so we want to update the participation flag tree in batch

            // no setBitwiseOR implemented in zig ssz, so we do it manually here
            try epoch_participation.set(validator_index, flags_attestation | flags);

            if (comptime fork.gte(.gloas)) {
                if (same_slot and flags == 0) {
                    const payment_index = (if (in_current_epoch) @as(usize, preset.SLOTS_PER_EPOCH) else 0) + data.slot % preset.SLOTS_PER_EPOCH;
                    payment_weight[payment_index] += effective_balance_increments[validator_index];
                }
            }
            new_seen_attesters += 1;
            new_seen_attesters_effective_balance += effective_balance_increments[validator_index];

            // Spec:
            // baseReward = state.validators[index].effectiveBalance / EFFECTIVE_BALANCE_INCREMENT * baseRewardPerIncrement;
            // proposerRewardNumerator += baseReward * totalWeight
            var total_weight: u64 = 0;
            if ((flags_new_set & TIMELY_SOURCE) == TIMELY_SOURCE) total_weight += flag_weights[c.TIMELY_SOURCE_FLAG_INDEX];
            if ((flags_new_set & TIMELY_TARGET) == TIMELY_TARGET) total_weight += flag_weights[c.TIMELY_TARGET_FLAG_INDEX];
            if ((flags_new_set & TIMELY_HEAD) == TIMELY_HEAD) total_weight += flag_weights[c.TIMELY_HEAD_FLAG_INDEX];

            if (orbit) |set| {
                // [Modified in PQ:EIP8558] `get_attester_base_reward`
                var base_reward = @as(u64, effective_balance_increments[validator_index]) * epoch_cache.base_reward_per_increment;
                if (set.isInOrbit(validator_index)) base_reward = @divFloor(base_reward * set.orbit_candidate_count, set.orbit.len);
                proposer_reward_numerator_pq += base_reward * total_weight;
            } else if (total_weight > 0) {
                total_balance_increments_with_weight += effective_balance_increments[validator_index] * total_weight;
            }

            // TODO: describe issue. Compute progressive target balances
            // When processing each attestation, increase the cummulative target balance. Only applies post-altair
            if (tracks_target_balances and (flags_new_set & TIMELY_TARGET) == TIMELY_TARGET) {
                if (!slashings_cache.isSlashed(validator_index)) {
                    if (in_current_epoch) {
                        epoch_cache.current_target_unslashed_balance_increments += effective_balance_increments[validator_index];
                    } else {
                        epoch_cache.previous_target_unslashed_balance_increments += effective_balance_increments[validator_index];
                    }
                }
            }
        }
        // Do the discrete math inside the loop to ensure a deterministic result
        const total_increments = total_balance_increments_with_weight;
        const proposer_reward_numerator = if (comptime fork.gte(.izar))
            proposer_reward_numerator_pq
        else
            total_increments * epoch_cache.base_reward_per_increment;
        proposer_reward += @divFloor(proposer_reward_numerator, PROPOSER_REWARD_DOMINATOR);
    }

    // [New in PQ:EIP8558] Orbit signatures are bounded so that after missed slots the rest is left
    // to the core, whose votes count toward justification
    if (comptime fork.gte(.izar)) {
        if (orbit_signature_count > preset.MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK) try Diagnostics.fail(
            diag,
            error.TooManyOrbitAttestationSignatures,
            "count={d} max={d}",
            .{ orbit_signature_count, preset.MAX_ORBIT_ATTESTATION_SIGNATURES_PER_BLOCK },
        );
    }

    if (comptime fork.gte(.gloas)) {
        var payments = try state.inner.get("builder_pending_payments");
        for (payment_weight, 0..) |weight, i| {
            if (weight == 0) continue;
            var payment: ForkTypes(fork).BuilderPendingPayment.Type = undefined;
            try payments.getValue(i, &payment);
            if (payment.withdrawal.amount > 0) {
                payment.weight += weight * preset.EFFECTIVE_BALANCE_INCREMENT;
                try payments.setValue(i, &payment);
            }
        }
    }

    metrics.state_transition.new_seen_attesters_per_block.set(new_seen_attesters);
    metrics.state_transition.new_seen_attesters_effective_balance_per_block.set(new_seen_attesters_effective_balance);
    metrics.state_transition.attestations_per_block.set(@intCast(attestations.len));

    try increaseBalance(fork, state, try getBeaconProposer(fork, epoch_cache, state, state_slot, diag), proposer_reward);
    proposer_rewards.attestations = proposer_reward;
}

/// [Modified in PQ:EIP8530:EIP8558] `is_valid_indexed_attestation`: one XMSS signature for each
/// attester, in the order of their validator indices. The count is checked even when signatures
/// are not verified.
fn verifyXmssAttestation(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    attestation: *const ForkTypes(.izar).Attestation.Type,
    attesting_indices: []const ValidatorIndex,
    verify_signature: bool,
    stats: ?*AttestationSignatureStats,
    diag: ?*Diagnostics,
) !void {
    const signatures = attestation.signature.items;
    if (signatures.len != attesting_indices.len) try Diagnostics.fail(
        diag,
        error.InvalidAttestationSignatureCount,
        "slot={d} attesters={d} signatures={d}",
        .{ attestation.data.slot, attesting_indices.len, signatures.len },
    );
    if (!verify_signature) return;
    if (stats) |s| {
        if (s.started == null) s.started = .now(io);
    }

    const sorted = try allocator.dupe(ValidatorIndex, attesting_indices);
    defer allocator.free(sorted);
    std.mem.sortUnstable(ValidatorIndex, sorted, {}, std.sort.asc(ValidatorIndex));

    const domain = try config.getDomain(epoch_cache.epoch, c.DOMAIN_BEACON_ATTESTER, computeStartSlotAtEpoch(attestation.data.target.epoch));
    var signing_root: [32]u8 = undefined;
    try computeSigningRoot(types.phase0.AttestationData, &attestation.data, domain, &signing_root);
    for (sorted, signatures) |index, *signature| {
        const pubkey = epoch_cache.pubkey_cache.getXmssPubkey(io, index) orelse
            try Diagnostics.fail(diag, error.PubkeyNotFound, "validator_index={d}", .{index});
        if (stats) |s| {
            std.debug.assert(s.fresh_verifications < s.input_signatures);
            s.fresh_verifications += 1;
        }
        const valid = pq.xmssVerify(&pubkey, &signing_root, signature);
        if (stats) |s| s.finished = .now(io);
        if (!valid) try Diagnostics.fail(
            diag,
            error.InvalidSignature,
            "attestation.signature slot={d} validator_index={d}",
            .{ attestation.data.slot, index },
        );
    }
}

pub fn getAttestationParticipationStatus(
    comptime fork: ForkSeq,
    data: *const types.phase0.AttestationData.Type,
    inclusion_delay: u64,
    current_epoch: Epoch,
    root_cache: *RootCache(fork),
    parent_slot: ?u64,
    diag: ?*Diagnostics,
) !u8 {
    const justified_checkpoint = if (data.target.epoch == current_epoch)
        &root_cache.current_justified_checkpoint
    else
        &root_cache.previous_justified_checkpoint;
    const is_matching_source = checkpointValueEquals(&data.source, justified_checkpoint);
    if (!is_matching_source) try Diagnostics.fail(
        diag,
        error.InvalidAttestationSource,
        "expected_epoch={d} expected_root=0x{x} actual_epoch={d} actual_root=0x{x}",
        .{ justified_checkpoint.epoch, &justified_checkpoint.root, data.source.epoch, &data.source.root },
    );

    const is_matching_target = std.mem.eql(u8, &data.target.root, try root_cache.getBlockRoot(data.target.epoch, diag));

    // a timely head is only be set if the target is _also_ matching
    var is_matching_head =
        is_matching_target and std.mem.eql(u8, &data.beacon_block_root, try root_cache.getBlockRootAtSlot(data.slot, diag));

    if (comptime fork.gte(.gloas)) {
        const same_slot = try isAttestationSameSlotRootCache(fork, root_cache, data, diag);
        if (same_slot) {
            if (data.index != 0) try Diagnostics.fail(
                diag,
                error.SameSlotAttestationMustIndicateEmptyPayload,
                "slot={d} expected=0 actual={d}",
                .{ data.slot, data.index },
            );
        } else {
            if (data.index > 1) try Diagnostics.fail(diag, error.InvalidAttestationPayloadIndex, "slot={d} max=1 actual={d}", .{ data.slot, data.index });
            const parent = parent_slot orelse try root_cache.state.latestBlockHeaderSlot();
            var availability = try root_cache.state.inner.getReadonly("execution_payload_availability");
            is_matching_head = is_matching_head and ((data.index == 1) == try availability.get(parent % preset.SLOTS_PER_HISTORICAL_ROOT));
        }
    }

    var flags: u8 = 0;
    if (is_matching_source and inclusion_delay <= SLOTS_PER_EPOCH_SQRT) flags |= TIMELY_SOURCE;
    if (is_matching_target and isTimelyTarget(fork, inclusion_delay)) flags |= TIMELY_TARGET;
    if (is_matching_head and inclusion_delay == preset.MIN_ATTESTATION_INCLUSION_DELAY) flags |= TIMELY_HEAD;
    return flags;
}

pub fn checkpointValueEquals(cp1: *const Checkpoint, cp2: *const Checkpoint) bool {
    return cp1.epoch == cp2.epoch and std.mem.eql(u8, &cp1.root, &cp2.root);
}

test {
    _ = @import("process_attestation_altair_test.zig");
}
