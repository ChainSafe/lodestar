//! The Izar upgrade consumes the PQ registrations collected in Heze:
//!
//! 1. Only a registration written at or before the finalized slot counts, so that branches that agree on
//!    finality give each validator the same key.
//! 2. A validator that registered a consolidation moves as much of its balance as fits below the sweep threshold of
//!    its target, without churn.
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
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const Epoch = ct.primitive.Epoch.Type;
const Slot = ct.primitive.Slot.Type;
const Validator = ct.phase0.Validator.Type;
const ValidatorPQRegistration = ct.heze.ValidatorPQRegistration.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const releaseReusedValidatorTree = @import("../cache/epoch_transition_cache.zig").releaseReusedValidatorTree;
const metrics = @import("../metrics.zig");
const time = @import("time");
const pq_registration_cache = @import("../cache/pq_registration_cache.zig");
const PqRegistrationPositionsCache = pq_registration_cache.PqRegistrationPositionsCache;
const IndexedBuilderState = @import("../block/indexed_builder_state.zig").IndexedBuilderState;
const computeEpochAtSlot = @import("../utils/epoch.zig").computeEpochAtSlot;
const computeStartSlotAtEpoch = @import("../utils/epoch.zig").computeStartSlotAtEpoch;
const getBlockRootAtSlot = @import("../utils/block_root.zig").getBlockRootAtSlot;
const initializePtcWindow = @import("../utils/gloas.zig").initializePtcWindow;
const validator_utils = @import("../utils/validator.zig");
const getMaxEffectiveBalance = validator_utils.getMaxEffectiveBalance;
const isActiveValidator = validator_utils.isActiveValidator;
const isSweepThresholdInRange = validator_utils.isSweepThresholdInRange;
const getWithdrawalAddress = validator_utils.getWithdrawalAddress;
const hasWithdrawalAddress = validator_utils.hasWithdrawalAddress;
const izar = @import("../utils/izar.zig");
const attesting_set = @import("../utils/attesting_set.zig");
const validator_chunks = @import("../utils/validator_chunks.zig");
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
    var step_started = time.start(io);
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
    validators.applySweepThresholds();
    try validators.applyConsolidations(&state);
    const builder_payment_quorum = validators.builderPaymentQuorum();
    const upgraded_validators = try validators.upgraded(io, config.chain.UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY);
    defer allocator.free(upgraded_validators);
    try validators.writeTo(&state, upgraded_validators);
    observeStep(io, .validators, &step_started);

    try upgradeBuilders(allocator, io, heze_state, &state, epoch, finalized_slot, builder_payment_quorum);
    observeStep(io, .builders, &step_started);
    try upgradePendingDeposits(allocator, io, epoch_cache, heze_state, &state, upgraded_validators);
    try state.commit();
    observeStep(io, .pending_deposits, &step_started);

    {
        const records = try state.validatorsPtrSlice(allocator);
        defer allocator.free(records);
        try epoch_cache.pubkey_cache.addXmssPubkeys(io, records);
    }
    observeStep(io, .pubkeys, &step_started);

    try epoch_cache.dropSyncCommittees();
    try attesting_set.initializeAttestingSets(allocator, config, &state, epoch);
    try state.commit();
    try epoch_cache.resetActiveValidators(.izar, io, &state);
    // The shuffling of the upgrade epoch is decided by the last block before it, see `calculateDecisionRoot`.
    // An upgrade at genesis keeps the anchor root.
    if (epoch > GENESIS_EPOCH) {
        epoch_cache.current_decision_root = (try getBlockRootAtSlot(.izar, &state, computeStartSlotAtEpoch(epoch) - 1, null)).*;
    }
    observeStep(io, .epoch_cache, &step_started);
    try resetProposerLookahead(allocator, io, epoch_cache, &state, diag);
    observeStep(io, .proposer_lookahead, &step_started);
    try resetPtcWindow(allocator, io, epoch_cache, heze_state, &state, diag);
    try state.commit();
    observeStep(io, .ptc_window, &step_started);

    const positions_allocator = pq_registration_positions.allocator;
    pq_registration_positions.deinit();
    pq_registration_positions.* = .{ .allocator = positions_allocator };
    try epoch_cache.pubkey_cache.pq_registrants.clear(io);

    heze_state.deinit();
    releaseReusedValidatorTree();
    observeStep(io, .free_pre_state, &step_started);
    return state;
}

fn observeStep(io: std.Io, step: metrics.IzarUpgradeStepKind, step_started: *std.Io.Timestamp) void {
    metrics.state_transition.izar_upgrade_step.observe(.{ .step = step }, time.durationSeconds(time.since(io, step_started.*))) catch {};
    step_started.* = time.start(io);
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
    /// Sources of a consolidation into a registered target, whether or not balance moved
    sources: std.DynamicBitSetUnmanaged,
    /// Targets that received balance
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
        var sources = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);
        errdefer sources.deinit(allocator);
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
            .sources = sources,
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
        self.sources.deinit(self.allocator);
        self.targets.deinit(self.allocator);
    }

    fn isRegistered(self: *const ValidatorUpgrade, index: usize) bool {
        return self.registration_of[index] != no_registration;
    }

    /// Applies registered consolidations, then pending ones, which leave the queue of `state`. The sweep thresholds
    /// must be final: a consolidation fills its target up to its threshold
    fn applyConsolidations(self: *ValidatorUpgrade, state: *BeaconState(.izar)) !void {
        var registered: std.ArrayList(u32) = .empty;
        defer registered.deinit(self.allocator);
        for (self.registrations, 0..) |*registration, position| {
            if (registration.slot > self.finalized_slot) continue;
            if (registration.target_index == registration.validator_index) continue;
            try registered.append(self.allocator, @intCast(position));
        }
        // Heze reorders the registrations when it removes one, the slot of the latest write does not depend on that
        std.mem.sortUnstable(u32, registered.items, self.registrations, struct {
            fn lessThan(registrations: []const ValidatorPQRegistration, a: u32, b: u32) bool {
                if (registrations[a].slot != registrations[b].slot) return registrations[a].slot < registrations[b].slot;
                return registrations[a].validator_index < registrations[b].validator_index;
            }
        }.lessThan);
        for (registered.items) |position| {
            const registration = &self.registrations[position];
            const source: usize = @intCast(registration.validator_index);
            // Balance that was never active cannot skip the activation delay
            if (self.validators[source].activation_epoch > self.epoch) continue;
            self.consolidate(source, @intCast(registration.target_index));
        }

        // The upgrade exits the source of a pending consolidation, its stake would be idle until it is withdrawable
        var pending_view = try state.pendingConsolidations();
        const pending = try pending_view.getAllReadonlyValues(self.allocator);
        defer self.allocator.free(pending);
        for (pending) |consolidation| {
            if (consolidation.source_index >= self.validators.len) return error.PendingConsolidationOfUnknownValidator;
            const source: usize = @intCast(consolidation.source_index);
            if (!self.validators[source].slashed) self.consolidate(source, @intCast(consolidation.target_index));
        }
        var remaining: ct.izar.PendingConsolidations.Type = try .initCapacity(self.allocator, pending.len);
        defer remaining.deinit(self.allocator);
        for (pending) |consolidation| {
            if (!self.sources.isSet(@intCast(consolidation.source_index))) remaining.appendAssumeCapacity(consolidation);
        }
        if (remaining.items.len < pending.len) try state.inner.setValue("pending_consolidations", &remaining);

        // A target counts its consolidated balance at once
        var targets = self.targets.iterator(.{});
        while (targets.next()) |target| {
            const balance = self.balances[target];
            self.effective_balances[target] = balance - balance % increment;
        }
    }

    fn consolidate(self: *ValidatorUpgrade, source: usize, target: usize) void {
        if (target >= self.validators.len or !self.isRegistered(target)) return;
        self.sources.set(source);
        if (self.balances[target] >= self.sweep_thresholds[target]) return;
        // The sweep withdraws what does not fit, as for any validator without a registration
        const amount = @min(self.balances[source], self.sweep_thresholds[target] - self.balances[target]);
        self.balances[target] += amount;
        self.balances[source] -= amount;
        const balance = self.balances[source];
        self.effective_balances[source] = @min(self.effective_balances[source], balance - balance % increment);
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
        for (self.validators, self.effective_balances) |validator, effective_balance| {
            if (!isActiveValidator(validator, self.epoch)) continue;
            total_active_balance += effective_balance;
        }
        const per_slot = @max(increment, total_active_balance) / preset.SLOTS_PER_EPOCH;
        return per_slot * c.BUILDER_PAYMENT_THRESHOLD_NUMERATOR / c.BUILDER_PAYMENT_THRESHOLD_DENOMINATOR;
    }

    /// Owned by the caller
    fn upgraded(self: *const ValidatorUpgrade, io: std.Io, withdrawability_delay: Epoch) ![]ct.izar.Validator.Type {
        const validators = try self.allocator.alloc(ct.izar.Validator.Type, self.validators.len);
        errdefer self.allocator.free(validators);
        const records: UpgradedRecords = .{ .upgrade = self, .validators = validators, .withdrawability_delay = withdrawability_delay };
        try validator_chunks.run(io, validators.len, &records, UpgradedRecords.fill);
        return validators;
    }

    /// The derived keys of validators without a registration dominate the cost, so the records are built in parallel
    const UpgradedRecords = struct {
        upgrade: *const ValidatorUpgrade,
        validators: []ct.izar.Validator.Type,
        withdrawability_delay: Epoch,

        fn fill(records: *const UpgradedRecords, chunk: validator_chunks.Chunk) void {
            const self = records.upgrade.*;
            const withdrawability_delay = records.withdrawability_delay;
            for (self.validators[chunk.start..chunk.end], records.validators[chunk.start..chunk.end], chunk.start..) |pre, *validator, index| {
                self.fillRecord(pre, validator, index, withdrawability_delay);
            }
        }
    };

    fn fillRecord(self: *const ValidatorUpgrade, pre: *const Validator, validator: *ct.izar.Validator.Type, index: usize, withdrawability_delay: Epoch) void {
        validator.* = .{
            .version = 0,
            .pubkey = undefined,
            .vrf_root = undefined,
            // A validator that still has BLS withdrawal credentials gets no address, its balance stays locked
            .execution_address = if (hasWithdrawalAddress(pre)) getWithdrawalAddress(pre) else @splat(0),
            .max_effective_balance = self.sweep_thresholds[index],
            .effective_balance = self.effective_balances[index],
            .slashed = pre.slashed,
            .activation_eligibility_epoch = pre.activation_eligibility_epoch,
            .activation_epoch = pre.activation_epoch,
            .exit_epoch = pre.exit_epoch,
            .withdrawable_epoch = pre.withdrawable_epoch,
        };
        if (self.isRegistered(index)) {
            const pq_data = &self.registrations[self.registration_of[index]].pq_data;
            validator.pubkey = pq_data[0..40].*;
            validator.vrf_root = pq_data[40..80].*;
            return;
        }
        validator.pubkey = izar.computeLegacyXmssPubkey(&pre.pubkey);
        validator.vrf_root = izar.computeLegacyVrfRoot(&pre.pubkey);
        // No churn is consumed, the validator could not attest while it waits in the exit queue
        validator.exit_epoch = @min(pre.exit_epoch, self.epoch);
        // A slashed validator keeps its epoch, its correlation penalty is applied relative to it
        if (!pre.slashed) {
            validator.withdrawable_epoch = @min(pre.withdrawable_epoch, self.epoch + withdrawability_delay);
        }
    }

    fn writeTo(self: *const ValidatorUpgrade, state: *BeaconState(.izar), validators: []ct.izar.Validator.Type) !void {
        const list = ct.izar.Validators.Type.fromOwnedSlice(validators);
        try state.inner.setValue("validators", &list);

        var balances = try state.balances();
        for (self.balances, 0..) |balance, index| {
            if (self.sources.isSet(index) or self.targets.isSet(index)) try balances.set(index, balance);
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
    for (registrations, 0..) |*registration, position| {
        if (registration.validator_index >= validators.len) return error.PqRegistrationOfUnknownValidator;
        if (registration.slot > finalized_slot) continue;
        if (registration.target_index != registration.validator_index) continue;
        const index: usize = @intCast(registration.validator_index);
        if (registration_of[index] != no_registration) return error.PqRegistrationDuplicate;
        registration_of[index] = @intCast(position);
        if (izar.isLegacyDigestShape(registration.pq_data[0..40])) {
            try position_by_pubkey.putContext(allocator, registration.pq_data[0..40].*, @intCast(position), context);
        }
    }

    // Anyone can derive the key of an unregistered validator, two validators must not end up with the same one.
    // Deriving every key is expensive and only needed when a registered key has the shape of a derived one
    if (position_by_pubkey.count() > 0) {
        const collisions: LegacyKeyCollisions = .{
            .validators = validators,
            .registrations = registrations,
            .position_by_pubkey = &position_by_pubkey,
            .context = context,
            .registration_of = registration_of,
        };
        try validator_chunks.run(io, validators.len, &collisions, LegacyKeyCollisions.clear);
    }
    return registration_of;
}

const LegacyKeyCollisions = struct {
    validators: []const *const Validator,
    registrations: []const ValidatorPQRegistration,
    position_by_pubkey: *const PositionByPubkey,
    context: pq_registration_cache.PqPubkeyContext,
    /// Each registration is cleared by the one validator whose derived key it holds, so chunks never write the same
    /// element
    registration_of: []u32,

    fn clear(collisions: *const LegacyKeyCollisions, chunk: validator_chunks.Chunk) void {
        const self = collisions.*;
        for (self.validators[chunk.start..chunk.end]) |validator| {
            const legacy_pubkey = izar.computeLegacyXmssPubkey(&validator.pubkey);
            const position = self.position_by_pubkey.getContext(legacy_pubkey, self.context) orelse continue;
            self.registration_of[@intCast(self.registrations[position].validator_index)] = no_registration;
        }
    }
};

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
            .pubkey = xmss_pubkey orelse izar.computeLegacyXmssPubkey(&pre.pubkey),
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
        try payments.getValue(slot_index, &payment);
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
            deposit.pubkey = izar.padXmssPubkey(&validators[@intCast(validator_index.?)].pubkey);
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
        // Proposers are drawn from the attesting candidates, not from the attesting set
        var eligible_len: usize = 0;
        for (validators, 0..) |validator, index| {
            if (!attesting_set.isAttestingCandidate(validator, epoch)) continue;
            eligible[eligible_len] = @intCast(index);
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

    // The committees of the previous epoch were selected before the upgrade and can still vote. Their first
    // PTC_SIZE_IZAR members are those that the selection draws for the smaller committee
    const previous = try allocator.create(ct.heze.PtcWindow.Type);
    defer allocator.destroy(previous);
    try heze_state.inner.getValue(allocator, "ptc_window", previous);
    for (window[0..preset.SLOTS_PER_EPOCH], previous[0..preset.SLOTS_PER_EPOCH]) |*committee, *previous_committee| {
        committee.* = previous_committee[0..preset.PTC_SIZE_IZAR].*;
    }

    try state.inner.setValue("ptc_window", window);
}

test {
    _ = @import("upgrade_state_to_izar_test.zig");
}
