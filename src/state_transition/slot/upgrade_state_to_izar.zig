//! The Izar upgrade consumes the PQ registrations collected in Heze:
//!
//! 1. Only a registration written at or before the finalized slot counts, so that branches that agree on
//!    finality give each validator the same key.
//! 2. A validator or builder with a counted registration gets its PQ public key in place of its BLS public key.
//! 3. A validator or builder without one cannot sign anymore and is exited at the upgrade epoch.
//! 4. The registration lists are not part of the Izar state.
//! 5. The exits take effect at once, unlike any exit before Izar, so the committees, the proposers and the
//!    payload timeliness committees of the upgrade epoch and the next are computed again.
const std = @import("std");
const Allocator = std.mem.Allocator;
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const Epoch = ct.primitive.Epoch.Type;
const Slot = ct.primitive.Slot.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const IndexedBuilderState = @import("../block/indexed_builder_state.zig").IndexedBuilderState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const initializePtcWindow = @import("../utils/gloas.zig").initializePtcWindow;
const seed_utils = @import("../utils/seed.zig");
const getSeed = seed_utils.getSeed;
const computeProposers = seed_utils.computeProposers;

/// A PQ public key in the 48 bytes of a BLS public key. A compressed BLS public key has the top bit of its first
/// byte set, so it never equals a padded PQ public key
pub fn padPqPubkey(pq_pubkey: *const [36]u8) [48]u8 {
    var pubkey: [48]u8 = @splat(0);
    @memcpy(pubkey[12..], pq_pubkey);
    return pubkey;
}

const no_registration = std.math.maxInt(u32);

/// Consumes heze_state only on success. Compatible field roots remain shared. On an error the caches may already
/// describe the upgraded validators.
pub fn upgradeStateToIzar(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    pq_registration_positions: *PqRegistrationPositionsCache,
    heze_state: *BeaconState(.heze),
    diag: ?*Diagnostics,
) !BeaconState(.izar) {
    try heze_state.commit();
    var state = try heze_state.upgradeUnsafe();
    errdefer state.deinit();

    const epoch = computeEpochAtSlot(try state.slot());
    try state.setFork(&.{
        .previous_version = try heze_state.forkCurrentVersion(),
        .current_version = config.chain.IZAR_FORK_VERSION,
        .epoch = epoch,
    });

    const finalized_slot = computeStartSlotAtEpoch(try heze_state.finalizedEpoch());
    try applyValidatorPqRegistrations(allocator, config, heze_state, &state, epoch, finalized_slot);
    try applyBuilderPqRegistrations(allocator, io, config, heze_state, &state, epoch, finalized_slot);
    try state.commit();

    try epoch_cache.resetActiveValidators(.izar, io, &state);
    try resetProposerLookahead(allocator, io, epoch_cache, &state, diag);
    try resetPtcWindow(allocator, io, epoch_cache, heze_state, &state, diag);
    try state.commit();

    const positions_allocator = pq_registration_positions.allocator;
    pq_registration_positions.deinit();
    pq_registration_positions.* = .{ .allocator = positions_allocator };
    try epoch_cache.pubkey_cache.pq_registrants.clear(io);

    heze_state.deinit();
    return state;
}

fn applyValidatorPqRegistrations(
    allocator: Allocator,
    config: *const BeaconConfig,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    epoch: Epoch,
    finalized_slot: Slot,
) !void {
    const pre_validators = try heze_state.validatorsPtrSlice(allocator);
    defer allocator.free(pre_validators);

    var registrations = try heze_state.inner.get("validator_pq_registrations");
    const pq_registrations = try registrations.getAllReadonlyValues(allocator);
    defer allocator.free(pq_registrations);

    const registration_of = try allocator.alloc(u32, pre_validators.len);
    defer allocator.free(registration_of);
    @memset(registration_of, no_registration);
    for (pq_registrations, 0..) |*registration, position| {
        if (registration.slot > finalized_slot) continue;
        if (registration.validator_index >= pre_validators.len) return error.PqRegistrationOfUnknownValidator;
        const index: usize = @intCast(registration.validator_index);
        if (registration_of[index] != no_registration) return error.PqRegistrationDuplicate;
        if (position >= no_registration) return error.PqRegistrationPositionOverflow;
        registration_of[index] = @intCast(position);
    }

    var vrf_roots: ct.izar.ValidatorVrfRoots.Type = .empty;
    defer vrf_roots.deinit(allocator);
    try vrf_roots.appendNTimes(allocator, @splat(0), pre_validators.len);

    var validators = try state.validators();
    const unregistered_withdrawable_epoch = epoch + config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
    for (pre_validators, 0..) |pre, index| {
        var validator = pre.*;
        if (registration_of[index] != no_registration) {
            const pq_data = &pq_registrations[registration_of[index]].pq_data;
            validator.pubkey = padPqPubkey(pq_data[0..36]);
            vrf_roots.items[index] = pq_data[36..72].*;
        } else {
            // No churn is consumed, the validator could not attest while it waits in the exit queue
            validator.exit_epoch = @min(pre.exit_epoch, epoch);
            // A slashed validator keeps its epoch, its correlation penalty is applied relative to it
            if (!pre.slashed) {
                validator.withdrawable_epoch = @min(pre.withdrawable_epoch, unregistered_withdrawable_epoch);
            }
            if (validator.exit_epoch == pre.exit_epoch and validator.withdrawable_epoch == pre.withdrawable_epoch) continue;
        }
        try validators.setValue(index, &validator);
    }
    try state.inner.setValue("validator_vrf_roots", &vrf_roots);
}

fn applyBuilderPqRegistrations(
    allocator: Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    epoch: Epoch,
    finalized_slot: Slot,
) !void {
    var pre_builders_view = try heze_state.inner.get("builders");
    const pre_builders = try pre_builders_view.getAllReadonlyValues(allocator);
    defer allocator.free(pre_builders);

    const pq_pubkey_of = try allocator.alloc(?[36]u8, pre_builders.len);
    defer allocator.free(pq_pubkey_of);
    @memset(pq_pubkey_of, null);

    var registrations = try heze_state.inner.get("builder_pq_registrations");
    const pq_registrations = try registrations.getAllReadonlyValues(allocator);
    defer allocator.free(pq_registrations);
    if (pq_registrations.len > 0) {
        var indexed = try IndexedBuilderState(.heze).init(allocator, io, heze_state);
        defer indexed.deinit();
        for (pq_registrations) |*registration| {
            if (registration.slot > finalized_slot) continue;
            const index = indexed.find(&registration.builder_pubkey) orelse return error.PqRegistrationOfUnknownBuilder;
            if (pq_pubkey_of[index] != null) return error.PqRegistrationDuplicate;
            pq_pubkey_of[index] = registration.pq_data;
        }
    }

    var builders = try state.inner.get("builders");
    // The delay of a builder exit, so that its pending payments are settled before it can withdraw
    const unregistered_withdrawable_epoch = epoch + config.chain.MIN_BUILDER_WITHDRAWABILITY_DELAY;
    for (pre_builders, 0..) |*pre, index| {
        var builder = pre.*;
        if (pq_pubkey_of[index]) |*pq_pubkey| {
            builder.pubkey = padPqPubkey(pq_pubkey);
        } else {
            builder.withdrawable_epoch = @min(pre.withdrawable_epoch, unregistered_withdrawable_epoch);
            if (builder.withdrawable_epoch == pre.withdrawable_epoch) continue;
        }
        try builders.setValue(index, &builder);
    }
}

fn resetProposerLookahead(
    allocator: Allocator,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(.izar),
    diag: ?*Diagnostics,
) !void {
    const validators = try state.validatorsPtrSlice(allocator);
    defer allocator.free(validators);
    const eligible = try allocator.alloc(u32, validators.len);
    defer allocator.free(eligible);

    var proposer_lookahead: [ct.fulu.ProposerLookahead.length]u64 = undefined;
    for (0..preset.MIN_SEED_LOOKAHEAD + 1) |i| {
        const epoch = epoch_cache.epoch + i;
        const active_indices = epoch_cache.getActiveIndicesAtEpoch(epoch) orelse try Diagnostics.fail(
            diag,
            error.ActiveIndicesNotFound,
            "requested_epoch={d} cache_epoch={d}",
            .{ epoch, epoch_cache.epoch },
        );
        var eligible_len: usize = 0;
        for (active_indices) |index| {
            if (validators[index].slashed) continue;
            eligible[eligible_len] = index;
            eligible_len += 1;
        }
        if (eligible_len == 0) try Diagnostics.fail(diag, error.NoEligibleProposer, "epoch={d}", .{epoch});

        var seed: [32]u8 = undefined;
        try getSeed(.izar, state, epoch, c.DOMAIN_BEACON_PROPOSER, &seed);
        try computeProposers(
            .izar,
            io,
            seed,
            epoch,
            eligible[0..eligible_len],
            epoch_cache.getEffectiveBalanceIncrements(),
            proposer_lookahead[i * preset.SLOTS_PER_EPOCH ..][0..preset.SLOTS_PER_EPOCH],
            diag,
        );
    }
    try state.setProposerLookahead(&proposer_lookahead);
}

fn resetPtcWindow(
    allocator: Allocator,
    io: std.Io,
    epoch_cache: *const EpochCache,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    diag: ?*Diagnostics,
) !void {
    const window = try allocator.create(ct.izar.PtcWindow.Type);
    defer allocator.destroy(window);
    window.* = try initializePtcWindow(.izar, allocator, io, epoch_cache, state, diag);

    // The committees of the previous epoch were selected before the upgrade and can still vote
    const previous = try allocator.create(ct.heze.PtcWindow.Type);
    defer allocator.destroy(previous);
    try heze_state.inner.getValue(allocator, "ptc_window", previous);
    @memcpy(window[0..preset.SLOTS_PER_EPOCH], previous[0..preset.SLOTS_PER_EPOCH]);

    try state.inner.setValue("ptc_window", window);
}

test {
    _ = @import("upgrade_state_to_izar_test.zig");
}
