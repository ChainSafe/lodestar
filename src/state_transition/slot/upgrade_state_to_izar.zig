//! The Izar upgrade consumes the PQ registrations collected in Heze:
//!
//! 1. Only a registration written at or before the finalized slot counts, so that branches that agree on
//!    finality give each validator the same key.
//! 2. A validator that registered a consolidation moves its whole balance to its target, without churn.
//! 3. A validator or builder registered for itself gets its XMSS public key in place of its BLS public key. The
//!    validator gets compounding credentials that hold its sweep threshold.
//! 4. Every other validator or builder cannot sign anymore. It gets a key derived from its BLS public key and is
//!    exited at the upgrade epoch.
//! 5. Pending deposits and builder payments follow their validator or builder.
//! 6. The exits take effect at once, unlike any exit before Izar, so the committees, the proposers and the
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
const Validator = ct.phase0.Validator.Type;
const ValidatorPQRegistration = ct.heze.ValidatorPQRegistration.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const pq_registration_cache = @import("../cache/pq_registration_cache.zig");
const PqRegistrationPositionsCache = pq_registration_cache.PqRegistrationPositionsCache;
const IndexedBuilderState = @import("../block/indexed_builder_state.zig").IndexedBuilderState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const initializePtcWindow = @import("../utils/gloas.zig").initializePtcWindow;
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;
const validator_utils = @import("../utils/validator.zig");
const getMaxEffectiveBalance = validator_utils.getMaxEffectiveBalance;
const isActiveValidator = validator_utils.isActiveValidator;
const isSweepThresholdInRange = validator_utils.isSweepThresholdInRange;
const setSweepThreshold = validator_utils.setSweepThreshold;
const izar = @import("../utils/izar.zig");
const seed_utils = @import("../utils/seed.zig");
const getSeed = seed_utils.getSeed;
const computeProposers = seed_utils.computeProposers;

const increment = preset.EFFECTIVE_BALANCE_INCREMENT;
const no_registration = std.math.maxInt(u32);

const PositionByPubkey = std.HashMapUnmanaged(izar.XmssPubkey, u32, pq_registration_cache.PqPubkeyContext, std.hash_map.default_max_load_percentage);

fn newPubkeyContext(io: std.Io) pq_registration_cache.PqPubkeyContext {
    var hash_key: pq_registration_cache.HashKey = undefined;
    io.random(&hash_key);
    return .{ .hash_key = hash_key };
}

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
    var validators = try ValidatorUpgrade.init(allocator, io, heze_state, epoch, finalized_slot);
    defer validators.deinit();
    try validators.applyConsolidations(&state);
    const builder_payment_quorum = validators.builderPaymentQuorum();
    validators.applySweepThresholds();
    const upgraded_validators = try validators.upgraded(config.chain.UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY);
    defer allocator.free(upgraded_validators);
    try validators.writeTo(&state, upgraded_validators);

    try upgradeBuilders(allocator, io, heze_state, &state, epoch, finalized_slot, builder_payment_quorum);
    try upgradePendingDeposits(allocator, io, epoch_cache, heze_state, &state, upgraded_validators);
    try state.commit();

    {
        const records = try state.validatorsPtrSlice(allocator);
        defer allocator.free(records);
        try epoch_cache.pubkey_cache.addXmssPubkeys(io, records);
    }

    try epoch_cache.dropSyncCommittees();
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

const ValidatorUpgrade = struct {
    allocator: Allocator,
    epoch: Epoch,
    /// Records of the Heze state
    validators: []*const Validator,
    registrations: []ValidatorPQRegistration,
    /// Position of the counted registration of each validator for itself, `no_registration` when it has none
    registration_of: []u32,
    finalized_slot: Slot,
    balances: []u64,
    effective_balances: []u64,
    sweep_thresholds: []u64,
    /// Validators that were consolidated into their target
    consolidated: std.DynamicBitSetUnmanaged,
    /// Targets of an applied consolidation
    targets: std.DynamicBitSetUnmanaged,

    fn init(
        allocator: Allocator,
        io: std.Io,
        heze_state: *BeaconState(.heze),
        epoch: Epoch,
        finalized_slot: Slot,
    ) !ValidatorUpgrade {
        const validators = try heze_state.validatorsPtrSlice(allocator);
        errdefer allocator.free(validators);
        var registrations_view = try heze_state.inner.get("validator_pq_registrations");
        const registrations = try registrations_view.getAllReadonlyValues(allocator);
        errdefer allocator.free(registrations);
        const registration_of = try countedRegistrations(allocator, io, validators, registrations, finalized_slot);
        errdefer allocator.free(registration_of);
        const balances = try heze_state.balancesSlice(allocator);
        errdefer allocator.free(balances);
        const effective_balances = try allocator.alloc(u64, validators.len);
        errdefer allocator.free(effective_balances);
        for (validators, effective_balances) |validator, *effective_balance| effective_balance.* = validator.effective_balance;
        const sweep_thresholds = try allocator.alloc(u64, validators.len);
        errdefer allocator.free(sweep_thresholds);
        for (validators, sweep_thresholds) |validator, *threshold| threshold.* = getMaxEffectiveBalance(&validator.withdrawal_credentials);
        var consolidated = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);
        errdefer consolidated.deinit(allocator);
        const targets = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);

        return .{
            .allocator = allocator,
            .epoch = epoch,
            .validators = validators,
            .registrations = registrations,
            .registration_of = registration_of,
            .finalized_slot = finalized_slot,
            .balances = balances,
            .effective_balances = effective_balances,
            .sweep_thresholds = sweep_thresholds,
            .consolidated = consolidated,
            .targets = targets,
        };
    }

    fn deinit(self: *ValidatorUpgrade) void {
        self.allocator.free(self.validators);
        self.allocator.free(self.registrations);
        self.allocator.free(self.registration_of);
        self.allocator.free(self.balances);
        self.allocator.free(self.effective_balances);
        self.allocator.free(self.sweep_thresholds);
        self.consolidated.deinit(self.allocator);
        self.targets.deinit(self.allocator);
    }

    fn isRegistered(self: *const ValidatorUpgrade, index: usize) bool {
        return self.registration_of[index] != no_registration;
    }

    /// Applies registered consolidations, then pending ones, which leave the queue of `state`
    fn applyConsolidations(self: *ValidatorUpgrade, state: *BeaconState(.izar)) !void {
        for (self.registrations) |*registration| {
            if (registration.slot > self.finalized_slot) continue;
            if (registration.target_index == registration.validator_index) continue;
            self.consolidate(@intCast(registration.validator_index), @intCast(registration.target_index));
        }

        // The upgrade exits the source of a pending consolidation, its stake would be idle until it is withdrawable
        var pending_view = try state.pendingConsolidations();
        const pending = try pending_view.getAllReadonlyValues(self.allocator);
        defer self.allocator.free(pending);
        for (pending) |consolidation| {
            const source: usize = @intCast(consolidation.source_index);
            if (!self.validators[source].slashed) self.consolidate(source, @intCast(consolidation.target_index));
        }
        var remaining: ct.izar.PendingConsolidations.Type = try .initCapacity(self.allocator, pending.len);
        defer remaining.deinit(self.allocator);
        for (pending) |consolidation| {
            if (!self.consolidated.isSet(@intCast(consolidation.source_index))) remaining.appendAssumeCapacity(consolidation);
        }
        if (remaining.items.len < pending.len) try state.inner.setValue("pending_consolidations", &remaining);

        // A target counts its consolidated balance at once
        var targets = self.targets.iterator(.{});
        while (targets.next()) |target| {
            const balance = self.balances[target];
            self.effective_balances[target] = @min(balance - balance % increment, preset.MAX_EFFECTIVE_BALANCE_IZAR);
        }
    }

    fn consolidate(self: *ValidatorUpgrade, source: usize, target: usize) void {
        if (target >= self.validators.len or !self.isRegistered(target)) return;
        const balance = self.balances[source] + self.balances[target];
        // The sweep would withdraw a larger excess at once, without churn
        if (balance > preset.MAX_EFFECTIVE_BALANCE_IZAR + increment) return;
        self.balances[target] = balance;
        self.balances[source] = 0;
        self.effective_balances[source] = 0;
        self.consolidated.set(source);
        self.targets.set(target);
    }

    fn applySweepThresholds(self: *ValidatorUpgrade) void {
        for (self.registration_of, 0..) |position, index| {
            if (position == no_registration) continue;
            const registered_threshold = @as(u64, self.registrations[position].sweep_threshold) * increment;
            if (isSweepThresholdInRange(registered_threshold)) self.sweep_thresholds[index] = registered_threshold;
            // A threshold below the effective balance would withdraw counted stake without churn
            self.sweep_thresholds[index] = @max(self.sweep_thresholds[index], self.effective_balances[index]);
        }
    }

    /// The quorum of the Heze state once the consolidations are applied: validators without a registration still
    /// count as active
    fn builderPaymentQuorum(self: *const ValidatorUpgrade) u64 {
        var total_active_balance: u64 = 0;
        for (self.validators, self.effective_balances, 0..) |validator, effective_balance, index| {
            if (self.consolidated.isSet(index) or !isActiveValidator(validator, self.epoch)) continue;
            total_active_balance += effective_balance;
        }
        const per_slot = @max(increment, total_active_balance) / preset.SLOTS_PER_EPOCH;
        return per_slot * c.BUILDER_PAYMENT_THRESHOLD_NUMERATOR / c.BUILDER_PAYMENT_THRESHOLD_DENOMINATOR;
    }

    /// Owned by the caller
    fn upgraded(self: *const ValidatorUpgrade, withdrawability_delay: Epoch) ![]ct.izar.Validator.Type {
        const validators = try self.allocator.alloc(ct.izar.Validator.Type, self.validators.len);
        for (self.validators, validators, 0..) |pre, *validator, index| {
            validator.* = .{
                .pubkey = undefined,
                .withdrawal_credentials = pre.withdrawal_credentials,
                .effective_balance = self.effective_balances[index],
                .slashed = pre.slashed,
                .activation_eligibility_epoch = pre.activation_eligibility_epoch,
                .activation_epoch = pre.activation_epoch,
                .exit_epoch = pre.exit_epoch,
                .withdrawable_epoch = pre.withdrawable_epoch,
            };
            if (self.isRegistered(index)) {
                validator.pubkey = izar.padXmssPubkey(self.registrations[self.registration_of[index]].pq_data[0..40]);
                validator.withdrawal_credentials[0] = c.COMPOUNDING_WITHDRAWAL_PREFIX;
            } else {
                validator.pubkey = izar.padXmssPubkey(&izar.computeLegacyXmssPubkey(&pre.pubkey));
            }
            if (self.consolidated.isSet(index)) {
                validator.exit_epoch = @min(pre.exit_epoch, self.epoch);
                validator.withdrawable_epoch = self.epoch;
            } else if (!self.isRegistered(index)) {
                // No churn is consumed, the validator could not attest while it waits in the exit queue
                validator.exit_epoch = @min(pre.exit_epoch, self.epoch);
                // A slashed validator keeps its epoch, its correlation penalty is applied relative to it
                if (!pre.slashed) {
                    validator.withdrawable_epoch = @min(pre.withdrawable_epoch, self.epoch + withdrawability_delay);
                }
            }
            if (hasCompoundingWithdrawalCredential(&validator.withdrawal_credentials)) {
                setSweepThreshold(&validator.withdrawal_credentials, self.sweep_thresholds[index]);
            }
        }
        return validators;
    }

    fn writeTo(self: *const ValidatorUpgrade, state: *BeaconState(.izar), validators: []ct.izar.Validator.Type) !void {
        const list = ct.izar.Validators.Type.fromOwnedSlice(validators);
        try state.inner.setValue("validators", &list);

        var vrf_roots: ct.izar.VrfRoots.Type = .empty;
        defer vrf_roots.deinit(self.allocator);
        try vrf_roots.resize(self.allocator, self.validators.len);
        for (self.validators, self.registration_of, vrf_roots.items) |pre, position, *vrf_root| {
            vrf_root.* = if (position == no_registration)
                izar.computeLegacyVrfRoot(&pre.pubkey)
            else
                self.registrations[position].pq_data[40..80].*;
        }
        try state.inner.setValue("vrf_roots", &vrf_roots);

        var balances = try state.balances();
        for (self.balances, 0..) |balance, index| {
            if (self.consolidated.isSet(index) or self.targets.isSet(index)) try balances.set(index, balance);
        }
    }
};

/// Position of the registration of each validator for itself that the upgrade uses, `no_registration` without one.
/// Owned by the caller
fn countedRegistrations(
    allocator: Allocator,
    io: std.Io,
    validators: []const *const Validator,
    registrations: []const ValidatorPQRegistration,
    finalized_slot: Slot,
) ![]u32 {
    const registration_of = try allocator.alloc(u32, validators.len);
    errdefer allocator.free(registration_of);
    @memset(registration_of, no_registration);

    const context = newPubkeyContext(io);
    var position_by_pubkey: PositionByPubkey = .empty;
    defer position_by_pubkey.deinit(allocator);
    if (registrations.len >= no_registration) return error.PqRegistrationPositionOverflow;
    try position_by_pubkey.ensureTotalCapacityContext(allocator, @intCast(registrations.len), context);
    for (registrations, 0..) |*registration, position| {
        if (registration.validator_index >= validators.len) return error.PqRegistrationOfUnknownValidator;
        if (registration.slot > finalized_slot) continue;
        if (registration.target_index != registration.validator_index) continue;
        const index: usize = @intCast(registration.validator_index);
        if (registration_of[index] != no_registration) return error.PqRegistrationDuplicate;
        registration_of[index] = @intCast(position);
        position_by_pubkey.putAssumeCapacityContext(registration.pq_data[0..40].*, @intCast(position), context);
    }

    // Anyone can derive the key of an unregistered validator, two validators must not end up with the same one
    for (validators) |validator| {
        const legacy_pubkey = izar.computeLegacyXmssPubkey(&validator.pubkey);
        const position = position_by_pubkey.getContext(legacy_pubkey, context) orelse continue;
        registration_of[@intCast(registrations[position].validator_index)] = no_registration;
    }
    return registration_of;
}

fn upgradeBuilders(
    allocator: Allocator,
    io: std.Io,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    epoch: Epoch,
    finalized_slot: Slot,
    payment_quorum: u64,
) !void {
    var pre_builders_view = try heze_state.inner.get("builders");
    const pre_builders = try pre_builders_view.getAllReadonlyValues(allocator);
    defer allocator.free(pre_builders);

    const xmss_pubkey_of = try allocator.alloc(?izar.XmssPubkey, pre_builders.len);
    defer allocator.free(xmss_pubkey_of);
    @memset(xmss_pubkey_of, null);

    var registrations_view = try heze_state.inner.get("builder_pq_registrations");
    const registrations = try registrations_view.getAllReadonlyValues(allocator);
    defer allocator.free(registrations);
    if (registrations.len > 0) {
        const context = newPubkeyContext(io);
        var builder_by_pubkey: PositionByPubkey = .empty;
        defer builder_by_pubkey.deinit(allocator);
        var indexed = try IndexedBuilderState(.heze).init(allocator, io, heze_state);
        defer indexed.deinit();
        for (registrations) |*registration| {
            if (registration.slot > finalized_slot) continue;
            const index = indexed.find(&registration.builder_pubkey) orelse return error.PqRegistrationOfUnknownBuilder;
            if (xmss_pubkey_of[index] != null) return error.PqRegistrationDuplicate;
            xmss_pubkey_of[index] = registration.pq_data;
            try builder_by_pubkey.putContext(allocator, registration.pq_data, @intCast(index), context);
        }
        for (pre_builders) |*builder| {
            const index = builder_by_pubkey.getContext(izar.computeLegacyXmssPubkey(&builder.pubkey), context) orelse continue;
            xmss_pubkey_of[index] = null;
        }
    }

    var builders: ct.izar.Builders.Type = try .initCapacity(allocator, pre_builders.len);
    defer builders.deinit(allocator);
    for (pre_builders, xmss_pubkey_of) |*pre, xmss_pubkey| {
        builders.appendAssumeCapacity(.{
            .pubkey = izar.padXmssPubkey(&(xmss_pubkey orelse izar.computeLegacyXmssPubkey(&pre.pubkey))),
            .version = pre.version,
            .execution_address = pre.execution_address,
            .balance = pre.balance,
            .deposit_epoch = pre.deposit_epoch,
            .withdrawable_epoch = if (xmss_pubkey == null) @min(pre.withdrawable_epoch, epoch) else pre.withdrawable_epoch,
        });
    }
    try state.inner.setValue("builders", &builders);

    // An unregistered builder can withdraw at once, so its pending payments are settled now
    var payments = try state.inner.get("builder_pending_payments");
    var withdrawals = try state.inner.get("builder_pending_withdrawals");
    for (0..ct.izar.BuilderPendingPayments.length) |slot_index| {
        var payment: ct.izar.BuilderPendingPayment.Type = undefined;
        try payments.getValue(allocator, slot_index, &payment);
        if (payment.withdrawal.amount == 0) continue;
        const builder_index = payment.withdrawal.builder_index;
        if (builder_index >= pre_builders.len) return error.PendingPaymentOfUnknownBuilder;
        if (xmss_pubkey_of[@intCast(builder_index)] != null) continue;
        if (payment.weight >= payment_quorum) try withdrawals.pushValue(&payment.withdrawal);
        try payments.setValue(slot_index, &ct.izar.BuilderPendingPayment.default_value);
    }
}

fn upgradePendingDeposits(
    allocator: Allocator,
    io: std.Io,
    epoch_cache: *const EpochCache,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    validators: []const ct.izar.Validator.Type,
) !void {
    var pre_deposits_view = try heze_state.pendingDeposits();
    const pre_deposits = try pre_deposits_view.getAllReadonlyValues(allocator);
    defer allocator.free(pre_deposits);

    var deposits: ct.izar.PendingDeposits.Type = try .initCapacity(allocator, pre_deposits.len);
    defer deposits.deinit(allocator);
    for (pre_deposits) |pre| {
        var deposit = pre;
        const validator_index = epoch_cache.pubkey_cache.get(io, pre.pubkey);
        if (validator_index != null and validator_index.? < validators.len) {
            deposit.pubkey = validators[@intCast(validator_index.?)].pubkey;
        } else if (!izar.isLegacyPubkey(&pre.pubkey)) {
            // Not a valid deposit in Heze. It could create the validator that a deposit behind it is refunded through
            continue;
        }
        deposits.appendAssumeCapacity(deposit);
    }
    try state.inner.setValue("pending_deposits", &deposits);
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
