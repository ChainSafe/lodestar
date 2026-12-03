const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const Allocator = std.mem.Allocator;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const validateIndexedAttestation = @import("./validate_indexed_attestation.zig").validateIndexedAttestation;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const Slot = types.primitive.Slot.Type;
const PendingAttestation = types.phase0.PendingAttestation.Type;

pub const MAX_AGGREGATION_BITS =
    preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT;

pub fn processAttestationPhase0(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(.phase0),
    attestation: *const ForkTypes(.phase0).Attestation.Type,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=processAttestation slot={d} target_epoch={d}",
        .{ attestation.data.slot, attestation.data.target.epoch },
    );
    const slot = try state.slot();
    const validators_count = try state.validatorsCount();

    const data = attestation.data;

    try validateAttestation(.phase0, epoch_cache, state, attestation, diag);

    const pending_attestation = PendingAttestation{
        .data = data,
        .aggregation_bits = attestation.aggregation_bits,
        .inclusion_delay = slot - data.slot,
        .proposer_index = try epoch_cache.getBeaconProposer(slot, diag),
    };

    var justified_checkpoint: types.phase0.Checkpoint.Type = undefined;
    var epoch_pending_attestations: *types.phase0.EpochAttestations.TreeView = undefined;
    if (data.target.epoch == epoch_cache.epoch) {
        try state.currentJustifiedCheckpoint(&justified_checkpoint);
        epoch_pending_attestations = try state.currentEpochPendingAttestations();
    } else {
        try state.previousJustifiedCheckpoint(&justified_checkpoint);
        epoch_pending_attestations = try state.previousEpochPendingAttestations();
    }

    if (!types.phase0.Checkpoint.equals(&data.source, &justified_checkpoint)) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttestationSourceNotEqualToJustifiedCheckpoint,
            "expected_epoch={d} expected_root=0x{x} actual_epoch={d} actual_root=0x{x}",
            .{ justified_checkpoint.epoch, &justified_checkpoint.root, data.source.epoch, &data.source.root },
        );
    }
    try epoch_pending_attestations.pushValue(&pending_attestation);

    var indexed_attestation: types.phase0.IndexedAttestation.Type = undefined;
    try epoch_cache.computeIndexedAttestationPhase0(allocator, attestation, &indexed_attestation, diag);
    defer types.phase0.IndexedAttestation.deinit(allocator, &indexed_attestation);

    try validateIndexedAttestation(
        .phase0,
        allocator,
        io,
        config,
        epoch_cache,
        validators_count,
        &indexed_attestation,
        verify_signature,
        error.InvalidAttestationInvalidIndexedAttestation,
        "attestation",
        diag,
    );
}

/// AT could be either Phase0Attestation or ElectraAttestation
pub fn validateAttestation(
    comptime fork: ForkSeq,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    attestation: *const ForkTypes(fork).Attestation.Type,
    diag: ?*Diagnostics,
) !void {
    const state_slot = try state.slot();
    const data = attestation.data;
    const computed_epoch = computeEpochAtSlot(data.slot);
    const committee_count = try epoch_cache.getCommitteeCountPerSlot(computed_epoch, diag);
    if (data.target.epoch != epoch_cache.previous_shuffling.get().epoch and data.target.epoch != epoch_cache.epoch) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttestationTargetEpochNotInPreviousOrCurrentEpoch,
            "previous_epoch={d} current_epoch={d} target_epoch={d}",
            .{ epoch_cache.previous_shuffling.get().epoch, epoch_cache.epoch, data.target.epoch },
        );
    }

    if (data.target.epoch != computed_epoch) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttestationTargetEpochDoesNotMatchComputedEpoch,
            "attestation_slot={d} expected={d} actual={d}",
            .{ data.slot, computed_epoch, data.target.epoch },
        );
    }

    const min_inclusion_delay = minAttestationInclusionDelay(fork);
    if (data.slot > state_slot or state_slot - data.slot < min_inclusion_delay) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttestationSlotNotWithInInclusionWindow,
            "state_slot={d} attestation_slot={d} min_inclusion_delay={d}",
            .{ state_slot, data.slot, min_inclusion_delay },
        );
    }
    if (!isTimelyTarget(fork, state_slot - data.slot)) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttestationSlotNotWithInInclusionWindow,
            "state_slot={d} attestation_slot={d} max_inclusion_delay={d}",
            .{ state_slot, data.slot, preset.SLOTS_PER_EPOCH },
        );
    }

    if (fork.gte(.electra)) {
        if (comptime fork.lt(.gloas)) {
            if (data.index != 0) try Diagnostics.fail(
                diag,
                error.InvalidAttestationNonZeroDataIndex,
                "slot={d} expected=0 actual={d}",
                .{ data.slot, data.index },
            );
        }
        var committee_indices_buffer: [preset.MAX_COMMITTEES_PER_SLOT]usize = undefined;
        const committee_indices_len = try attestation.committee_bits.getTrueBitIndexes(committee_indices_buffer[0..]);
        const committee_indices = committee_indices_buffer[0..committee_indices_len];
        if (committee_indices.len == 0) {
            try Diagnostics.fail(diag, error.InvalidAttestationCommitteeBitsEmpty, "slot={d} selected_committees=0", .{data.slot});
        }

        const last_committee_index = committee_indices[committee_indices.len - 1];

        if (last_committee_index >= committee_count) {
            try Diagnostics.fail(
                diag,
                error.InvalidAttestationInvalidLstCommitteeIndex,
                "slot={d} committee_index={d} committee_count={d}",
                .{ data.slot, last_committee_index, committee_count },
            );
        }

        const aggregation_bits = &attestation.aggregation_bits;
        if (aggregation_bits.bit_len > MAX_AGGREGATION_BITS) {
            try Diagnostics.fail(
                diag,
                error.InvalidAttestationAggregationBitsTooLong,
                "max={d} actual={d}",
                .{ MAX_AGGREGATION_BITS, aggregation_bits.bit_len },
            );
        }
        // instead of implementing/calling getBeaconCommittees(slot, committee_indices.items), we call getBeaconCommittee(slot, index)
        var committee_offset: usize = 0;
        for (committee_indices) |committee_index| {
            const committee_validators = try epoch_cache.getBeaconCommittee(data.slot, committee_index, diag);
            const committee_end = committee_offset + committee_validators.len;
            if (committee_end > aggregation_bits.bit_len) {
                try Diagnostics.fail(
                    diag,
                    error.InvalidAttestationCommitteeAggregationBitsLengthTooShort,
                    "committee_index={d} required_bits={d} actual={d}",
                    .{ committee_index, committee_end, aggregation_bits.bit_len },
                );
            }

            // Assert aggregation bits in this committee have at least one true bit
            const has_true_bit = for (committee_offset..committee_end) |bit_index| {
                // `get` fails only out of range, and bit_index < committee_end <= bit_len.
                if (aggregation_bits.get(bit_index) catch unreachable) break true;
            } else false;
            if (!has_true_bit) {
                try Diagnostics.fail(
                    diag,
                    error.InvalidAttestationCommitteeAggregationBitsAllFalse,
                    "committee_index={d} bit_offset={d} committee_size={d}",
                    .{ committee_index, committee_offset, committee_validators.len },
                );
            }
            committee_offset = committee_end;
        }

        if (attestation.aggregation_bits.bit_len != committee_offset) {
            try Diagnostics.fail(
                diag,
                error.InvalidAttestationCommitteeAggregationBitsLengthMismatch,
                "expected={d} actual={d}",
                .{ committee_offset, aggregation_bits.bit_len },
            );
        }
    } else {
        // specific logic of phase to deneb
        if (!(data.index < committee_count)) {
            try Diagnostics.fail(
                diag,
                error.InvalidAttestationInvalidCommitteeIndex,
                "slot={d} committee_index={d} committee_count={d}",
                .{ data.slot, data.index, committee_count },
            );
        }

        const committee = try epoch_cache.getBeaconCommittee(data.slot, data.index, diag);
        if (attestation.aggregation_bits.bit_len != committee.len) {
            try Diagnostics.fail(
                diag,
                error.InvalidAttestationInvalidAggregationBitLen,
                "committee_index={d} expected={d} actual={d}",
                .{ data.index, committee.len, attestation.aggregation_bits.bit_len },
            );
        }
    }
}

/// From PQ a block includes attestations a slot later, which gives its proposer
/// a slot to receive aggregates and merge their proofs.
pub fn minAttestationInclusionDelay(fork: ForkSeq) u64 {
    return if (fork == .pq) preset.MIN_ATTESTATION_INCLUSION_DELAY_PQ else preset.MIN_ATTESTATION_INCLUSION_DELAY;
}

pub fn isTimelyTarget(comptime fork: ForkSeq, inclusion_distance: Slot) bool {
    // post deneb attestation is valid till end of next epoch for target
    if (fork.gte(.deneb)) {
        return true;
    }

    return inclusion_distance <= preset.SLOTS_PER_EPOCH;
}

test {
    _ = @import("process_attestation_phase0_test.zig");
}
