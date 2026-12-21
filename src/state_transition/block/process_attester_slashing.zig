const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const Allocator = std.mem.Allocator;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const ForkTypes = @import("fork_types").ForkTypes;
const BeaconState = @import("fork_types").BeaconState;
const types = @import("consensus_types");
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const ProposerRewards = @import("../cache/state_cache.zig").ProposerRewards;
const SlashingsCache = @import("../cache/slashings_cache.zig").SlashingsCache;
const buildSlashingsCacheIfNeeded = @import("../cache/slashings_cache.zig").buildFromStateIfNeeded;
const isSlashableAttestationData = @import("../utils/attestation.zig").isSlashableAttestationData;
const findAttesterSlashableIndicesFromSlices = @import("../utils/attestation.zig").findAttesterSlashableIndicesFromSlices;
const validateIndexedAttestation = @import("./validate_indexed_attestation.zig").validateIndexedAttestation;
const isSlashableValidator = @import("../utils/validator.zig").isSlashableValidator;
const slashValidator = @import("./slash_validator.zig").slashValidator;

/// AS is the AttesterSlashing type
/// - for phase0 it is `types.phase0.AttesterSlashing.Type`
/// - for electra it is `types.electra.AttesterSlashing.Type`
pub fn processAttesterSlashing(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    proposer_rewards: *ProposerRewards,
    slashings_cache: *SlashingsCache,
    pq_registration_positions: *PqRegistrationPositionsCache,
    current_epoch: u64,
    attester_slashing: *const ForkTypes(fork).AttesterSlashing.Type,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    errdefer Diagnostics.fallback(
        diag,
        "operation=processAttesterSlashing epoch={d} slot_1={d} slot_2={d}",
        .{ current_epoch, attester_slashing.attestation_1.data.slot, attester_slashing.attestation_2.data.slot },
    );
    try buildSlashingsCacheIfNeeded(allocator, state, slashings_cache);
    try assertValidAttesterSlashing(
        fork,
        allocator,
        io,
        config,
        epoch_cache,
        state,
        attester_slashing,
        verify_signature,
        diag,
    );

    var intersecting_indices = try std.ArrayList(types.primitive.ValidatorIndex.Type).initCapacity(
        allocator,
        @min(
            attester_slashing.attestation_1.attesting_indices.items.len,
            attester_slashing.attestation_2.attesting_indices.items.len,
        ),
    );
    defer intersecting_indices.deinit(allocator);
    try findAttesterSlashableIndicesFromSlices(allocator, attester_slashing.attestation_1.attesting_indices.items, attester_slashing.attestation_2.attesting_indices.items, &intersecting_indices);

    var slashed_any: bool = false;
    var validators = try state.validators();
    // Spec requires to sort indices beforehand but we validated sorted asc AttesterSlashing in the above functions
    for (intersecting_indices.items) |validator_index| {
        var validator: ForkTypes(fork).Validator.Type = undefined;
        try validators.getValue(validator_index, &validator);

        if (isSlashableValidator(&validator, current_epoch)) {
            try slashValidator(fork, config, epoch_cache, state, proposer_rewards, slashings_cache, pq_registration_positions, validator_index, null, diag);
            slashed_any = true;
        }
    }

    if (!slashed_any) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttesterSlashingNoSlashableValidators,
            "epoch={d} intersecting_validators={d}",
            .{ current_epoch, intersecting_indices.items.len },
        );
    }
}

/// AS is the AttesterSlashing type
/// - for phase0 it is `types.phase0.AttesterSlashing.Type`
/// - for electra it is `types.electra.AttesterSlashing.Type`
pub fn assertValidAttesterSlashing(
    comptime fork: ForkSeq,
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    attester_slashing: *const ForkTypes(fork).AttesterSlashing.Type,
    verify_signatures: bool,
    diag: ?*Diagnostics,
) !void {
    const attestations = &.{ attester_slashing.attestation_1, attester_slashing.attestation_2 };
    if (!isSlashableAttestationData(&attestations[0].data, &attestations[1].data)) {
        try Diagnostics.fail(
            diag,
            error.InvalidAttesterSlashingNotSlashable,
            "source_1={d} target_1={d} source_2={d} target_2={d}",
            .{ attestations[0].data.source.epoch, attestations[0].data.target.epoch, attestations[1].data.source.epoch, attestations[1].data.target.epoch },
        );
    }

    inline for (.{ "attestation_1", "attestation_2" }, 0..) |field, i| {
        try validateIndexedAttestation(
            fork,
            allocator,
            io,
            config,
            epoch_cache,
            state,
            &attestations[i],
            verify_signatures,
            error.InvalidAttesterSlashingAttestationInvalid,
            field,
            diag,
        );
    }
}

test "attester slashing identifies an invalid index in the second attestation" {
    const Node = @import("persistent_merkle_tree").Node;
    const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 180_000 });
    defer pool.deinit();
    var state = try TestCachedBeaconState.init(allocator, &pool, 16);
    defer state.deinit();

    var slashing = types.electra.AttesterSlashing.default_value;
    defer types.electra.AttesterSlashing.value.deinit(allocator, &slashing);
    slashing.attestation_2.data.beacon_block_root[0] = 1;
    try slashing.attestation_1.attesting_indices.append(allocator, 0);
    try slashing.attestation_2.attesting_indices.appendSlice(allocator, &.{ 1, 1 });

    var diag: Diagnostics = .{};
    try std.testing.expectError(error.InvalidAttesterSlashingAttestationInvalid, assertValidAttesterSlashing(
        .electra,
        allocator,
        std.testing.io,
        state.cached_state.config,
        state.cached_state.epoch_cache,
        state.cached_state.state.castToFork(.electra),
        &slashing,
        false,
        &diag,
    ));
    var msg: [256]u8 = undefined;
    try std.testing.expectEqualStrings(
        "InvalidAttesterSlashingAttestationInvalid attestation_2.attesting_indices must increase position=1 previous=1 actual=1",
        try std.fmt.bufPrint(&msg, "{f}", .{&diag.detail.?}),
    );
}
