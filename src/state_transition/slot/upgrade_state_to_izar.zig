//! The Izar upgrade consumes the PQ registrations collected in Heze:
//!
//! 1. A validator whose registration for itself was last written at or before the finalized slot gets its XMSS
//!    public key, VRF root and sweep threshold, even if it has initiated an exit. Branches that agree on finality
//!    then give it the same key. Every other validator is a legacy validator: it gets keys derived from its BLS public
//!    key, cannot sign anymore and is exited at the upgrade epoch.
//! 2. Pending consolidations, then finalized consolidations via registration of sources that have not initiated an
//!    exit, move as much of the source balance as fits below the sweep threshold of a registered target that has not
//!    initiated an exit, without churn and without the balance reserved for pending partial withdrawals. No pending
//!    consolidation survives the upgrade.
//! 3. A builder that has not initiated an exit takes the key of its registration, finalized or not. Every other
//!    builder gets a key derived from its BLS public key and is exited, and its pending payments are settled.
//! 4. Pending deposits follow their validator, the pending partial withdrawals of legacy validators are dropped, and
//!    effective balances are updated.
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
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const Epoch = ct.primitive.Epoch.Type;
const Slot = ct.primitive.Slot.Type;
const Validator = ct.phase0.Validator.Type;
const ValidatorPQRegistration = ct.heze.ValidatorPQRegistration.Type;
const PendingPartialWithdrawal = ct.heze.PendingPartialWithdrawal.Type;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const releaseReusedValidatorTree = @import("../cache/epoch_transition_cache.zig").releaseReusedValidatorTree;
const metrics = @import("../metrics.zig");
const time = @import("time");
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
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
const hysteresis_increment = increment / preset.HYSTERESIS_QUOTIENT;
const downward_threshold = hysteresis_increment * preset.HYSTERESIS_DOWNWARD_MULTIPLIER;
const upward_threshold = hysteresis_increment * preset.HYSTERESIS_UPWARD_MULTIPLIER;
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
    const delay = config.chain.UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY;
    const legacy_withdrawable_epoch = std.math.add(u64, epoch, delay) catch
        try Diagnostics.fail(diag, error.Overflow, "epoch={d} unregistered_validator_withdrawability_delay={d}", .{ epoch, delay });
    var validators = try ValidatorUpgrade.init(allocator, heze_state, epoch, finalized_slot);
    defer validators.deinit();
    try validators.applyConsolidations(heze_state);
    const builder_payment_quorum = validators.builderPaymentQuorum();
    const upgraded_validators = try validators.upgraded(io, legacy_withdrawable_epoch);
    defer allocator.free(upgraded_validators);
    try validators.writeTo(&state, upgraded_validators);
    observeStep(io, .validators, &step_started);

    try upgradeBuilders(allocator, io, heze_state, &state, epoch, builder_payment_quorum);
    observeStep(io, .builders, &step_started);
    try upgradePendingDeposits(allocator, io, epoch_cache, heze_state, &state, upgraded_validators);
    try validators.writePendingPartialWithdrawals(&state);
    try state.commit();
    observeStep(io, .pending_deposits, &step_started);

    {
        const records = try state.validatorsPtrSlice(allocator);
        defer allocator.free(records);
        try epoch_cache.pubkey_cache.addXmssPubkeys(io, records, epoch);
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

/// `process_effective_balance_updates` of one validator of the upgraded state
fn updatedEffectiveBalance(effective_balance: u64, balance: u64, max_effective_balance: u64) u64 {
    if (balance + downward_threshold < effective_balance or effective_balance + upward_threshold < balance) {
        return @min(balance - balance % increment, max_effective_balance);
    }
    return effective_balance;
}

const ValidatorUpgrade = struct {
    allocator: Allocator,
    epoch: Epoch,
    /// Records of the Heze state
    validators: []*const Validator,
    registrations: []ValidatorPQRegistration,
    /// Position of the eligible registration of each validator for itself, `no_registration` when it has none
    registration_of: []u32,
    finalized_slot: Slot,
    pending_partial_withdrawals: []PendingPartialWithdrawal,
    balances: []u64,
    max_effective_balances: []u64,
    /// Validators whose upgraded key is the one derived from their BLS public key, see `is_legacy_validator`
    legacy: std.DynamicBitSetUnmanaged,
    /// Sources and targets of a consolidation that moved balance
    moved: std.DynamicBitSetUnmanaged,

    fn init(allocator: Allocator, heze_state: *BeaconState(.heze), epoch: Epoch, finalized_slot: Slot) !ValidatorUpgrade {
        const validators = try heze_state.validatorsPtrSlice(allocator);
        errdefer allocator.free(validators);
        var registrations_view = try heze_state.inner.get("validator_pq_registrations");
        const registrations = try registrations_view.getAllReadonlyValues(allocator);
        errdefer allocator.free(registrations);
        const registration_of = try eligibleRegistrations(allocator, validators.len, registrations, finalized_slot);
        errdefer allocator.free(registration_of);
        var withdrawals_view = try heze_state.pendingPartialWithdrawals();
        const pending_partial_withdrawals = try withdrawals_view.getAllReadonlyValues(allocator);
        errdefer allocator.free(pending_partial_withdrawals);
        for (pending_partial_withdrawals) |withdrawal| {
            if (withdrawal.validator_index >= validators.len) return error.PendingPartialWithdrawalOfUnknownValidator;
        }
        const balances = try heze_state.balancesSlice(allocator);
        errdefer allocator.free(balances);
        if (balances.len != validators.len) return error.BalancesLengthMismatch;

        const max_effective_balances = try allocator.alloc(u64, validators.len);
        errdefer allocator.free(max_effective_balances);
        var legacy = try std.DynamicBitSetUnmanaged.initFull(allocator, validators.len);
        errdefer legacy.deinit(allocator);
        for (validators, registration_of, max_effective_balances, 0..) |validator, position, *max_effective_balance, index| {
            max_effective_balance.* = getMaxEffectiveBalance(&validator.withdrawal_credentials);
            if (position == no_registration) continue;
            const registration = &registrations[position];
            const registered_threshold = @as(u64, registration.sweep_threshold) * increment;
            if (isSweepThresholdInRange(registered_threshold)) max_effective_balance.* = registered_threshold;
            // A threshold below the effective balance would withdraw counted stake without churn
            max_effective_balance.* = @max(max_effective_balance.*, validator.effective_balance);

            const pubkey = registration.pq_data[0..40];
            if (izar.isLegacyDigestShape(pubkey) and std.mem.eql(u8, pubkey, &izar.computeLegacyXmssPubkey(&validator.pubkey))) continue;
            legacy.unset(index);
        }
        const moved = try std.DynamicBitSetUnmanaged.initEmpty(allocator, validators.len);

        return .{
            .allocator = allocator,
            .epoch = epoch,
            .validators = validators,
            .registrations = registrations,
            .registration_of = registration_of,
            .finalized_slot = finalized_slot,
            .pending_partial_withdrawals = pending_partial_withdrawals,
            .balances = balances,
            .max_effective_balances = max_effective_balances,
            .legacy = legacy,
            .moved = moved,
        };
    }

    fn deinit(self: *ValidatorUpgrade) void {
        self.allocator.free(self.validators);
        self.allocator.free(self.registrations);
        self.allocator.free(self.registration_of);
        self.allocator.free(self.pending_partial_withdrawals);
        self.allocator.free(self.balances);
        self.allocator.free(self.max_effective_balances);
        self.legacy.deinit(self.allocator);
        self.moved.deinit(self.allocator);
    }

    /// Applies the pending consolidations of the Heze state in queue order, then the eligible consolidations via
    /// registration in registration order. The sweep thresholds must be final: a consolidation fills its target up
    /// to its threshold
    fn applyConsolidations(self: *ValidatorUpgrade, heze_state: *BeaconState(.heze)) !void {
        var locked_balances: std.AutoHashMapUnmanaged(u64, u64) = .empty;
        defer locked_balances.deinit(self.allocator);
        for (self.pending_partial_withdrawals) |withdrawal| {
            const entry = try locked_balances.getOrPut(self.allocator, withdrawal.validator_index);
            if (!entry.found_existing) entry.value_ptr.* = 0;
            entry.value_ptr.* = try std.math.add(u64, entry.value_ptr.*, withdrawal.amount);
        }

        var pending_view = try heze_state.pendingConsolidations();
        const pending = try pending_view.getAllReadonlyValues(self.allocator);
        defer self.allocator.free(pending);
        for (pending) |consolidation| {
            try self.consolidate(&locked_balances, consolidation.source_index, consolidation.target_index);
        }

        for (self.registrations) |*registration| {
            if (registration.slot > self.finalized_slot) continue;
            if (registration.target_index == registration.validator_index) continue;
            if (self.validators[@intCast(registration.validator_index)].exit_epoch != c.FAR_FUTURE_EPOCH) continue;
            try self.consolidate(&locked_balances, registration.validator_index, registration.target_index);
        }
    }

    fn consolidate(self: *ValidatorUpgrade, locked_balances: *const std.AutoHashMapUnmanaged(u64, u64), source_index: u64, target_index: u64) !void {
        if (source_index >= self.validators.len or target_index >= self.validators.len) return error.ConsolidationOfUnknownValidator;
        const source: usize = @intCast(source_index);
        const target: usize = @intCast(target_index);
        // Balance that was never active cannot skip the activation delay, a slashed source stays to be penalized
        if (self.validators[source].activation_epoch > self.epoch) return;
        if (self.validators[source].slashed) return;
        // An exiting target would make the consolidated stake withdrawable
        if (self.validators[target].exit_epoch != c.FAR_FUTURE_EPOCH) return;
        if (self.legacy.isSet(target)) return;

        const capacity = self.max_effective_balances[target] -| self.balances[target];
        const unlocked = self.balances[source] -| (locked_balances.get(source_index) orelse 0);
        const amount = @min(capacity, unlocked);
        if (amount == 0) return;
        self.balances[source] -= amount;
        self.balances[target] += amount;
        self.moved.set(source);
        self.moved.set(target);
    }

    /// `get_builder_payment_quorum_threshold` of the Heze state
    fn builderPaymentQuorum(self: *const ValidatorUpgrade) u64 {
        var total_active_balance: u64 = 0;
        for (self.validators) |validator| {
            if (!isActiveValidator(validator, self.epoch)) continue;
            total_active_balance += validator.effective_balance;
        }
        const per_slot = @max(increment, total_active_balance) / preset.SLOTS_PER_EPOCH;
        return per_slot * c.BUILDER_PAYMENT_THRESHOLD_NUMERATOR / c.BUILDER_PAYMENT_THRESHOLD_DENOMINATOR;
    }

    /// Owned by the caller
    fn upgraded(self: *const ValidatorUpgrade, io: std.Io, legacy_withdrawable_epoch: Epoch) ![]ct.izar.Validator.Type {
        const validators = try self.allocator.alloc(ct.izar.Validator.Type, self.validators.len);
        errdefer self.allocator.free(validators);
        const records: UpgradedRecords = .{ .upgrade = self, .validators = validators, .legacy_withdrawable_epoch = legacy_withdrawable_epoch };
        try validator_chunks.run(io, validators.len, &records, UpgradedRecords.fill);
        return validators;
    }

    /// The derived keys of legacy validators dominate the cost, so the records are built in parallel
    const UpgradedRecords = struct {
        upgrade: *const ValidatorUpgrade,
        validators: []ct.izar.Validator.Type,
        legacy_withdrawable_epoch: Epoch,

        fn fill(records: *const UpgradedRecords, chunk: validator_chunks.Chunk) void {
            const self = records.upgrade.*;
            const legacy_withdrawable_epoch = records.legacy_withdrawable_epoch;
            for (self.validators[chunk.start..chunk.end], records.validators[chunk.start..chunk.end], chunk.start..) |pre, *validator, index| {
                self.fillRecord(pre, validator, index, legacy_withdrawable_epoch);
            }
        }
    };

    fn fillRecord(self: *const ValidatorUpgrade, pre: *const Validator, validator: *ct.izar.Validator.Type, index: usize, legacy_withdrawable_epoch: Epoch) void {
        const max_effective_balance = self.max_effective_balances[index];
        validator.* = .{
            .version = 0,
            .pubkey = undefined,
            .vrf_root = undefined,
            // A validator that still has BLS withdrawal credentials gets no address, its balance stays locked
            .execution_address = if (hasWithdrawalAddress(pre)) getWithdrawalAddress(pre) else @splat(0),
            .max_effective_balance = max_effective_balance,
            .effective_balance = updatedEffectiveBalance(pre.effective_balance, self.balances[index], max_effective_balance),
            .slashed = pre.slashed,
            .activation_eligibility_epoch = pre.activation_eligibility_epoch,
            .activation_epoch = pre.activation_epoch,
            .exit_epoch = pre.exit_epoch,
            .withdrawable_epoch = pre.withdrawable_epoch,
        };
        if (self.registration_of[index] != no_registration) {
            const pq_data = &self.registrations[self.registration_of[index]].pq_data;
            validator.pubkey = pq_data[0..40].*;
            validator.vrf_root = pq_data[40..80].*;
        } else {
            validator.pubkey = izar.computeLegacyXmssPubkey(&pre.pubkey);
            validator.vrf_root = izar.computeLegacyVrfRoot(&pre.pubkey);
        }

        // `initiate_legacy_validator_exits`: no churn is consumed, the validator could not attest while it waits in
        // the exit queue. A slashed validator keeps its epochs, its correlation penalty is applied relative to them
        if (!self.legacy.isSet(index) or pre.slashed or pre.withdrawable_epoch < self.epoch) return;
        if (pre.exit_epoch == c.FAR_FUTURE_EPOCH) {
            validator.exit_epoch = self.epoch;
            validator.withdrawable_epoch = legacy_withdrawable_epoch;
            return;
        }
        validator.exit_epoch = @min(pre.exit_epoch, self.epoch);
        validator.withdrawable_epoch = @max(pre.withdrawable_epoch, legacy_withdrawable_epoch);
    }

    fn writeTo(self: *const ValidatorUpgrade, state: *BeaconState(.izar), validators: []ct.izar.Validator.Type) !void {
        const list = ct.izar.Validators.Type.fromOwnedSlice(validators);
        try state.inner.setValue("validators", &list);

        var balances = try state.balances();
        var moved = self.moved.iterator(.{});
        while (moved.next()) |index| try balances.set(index, self.balances[index]);

        var pending_consolidations = try state.pendingConsolidations();
        if (try pending_consolidations.length() > 0) {
            const empty: ct.izar.PendingConsolidations.Type = .empty;
            try state.inner.setValue("pending_consolidations", &empty);
        }
    }

    /// Legacy validators have initiated an exit by the end of the upgrade
    fn writePendingPartialWithdrawals(self: *const ValidatorUpgrade, state: *BeaconState(.izar)) !void {
        var withdrawals: ct.izar.PendingPartialWithdrawals.Type = try .initCapacity(self.allocator, self.pending_partial_withdrawals.len);
        defer withdrawals.deinit(self.allocator);
        for (self.pending_partial_withdrawals) |withdrawal| {
            if (!self.legacy.isSet(@intCast(withdrawal.validator_index))) withdrawals.appendAssumeCapacity(withdrawal);
        }
        if (withdrawals.items.len < self.pending_partial_withdrawals.len) try state.inner.setValue("pending_partial_withdrawals", &withdrawals);
    }
};

/// Position of the registration of each validator for itself that the upgrade uses, `no_registration` without one.
/// Owned by the caller
fn eligibleRegistrations(
    allocator: Allocator,
    validator_count: usize,
    registrations: []const ValidatorPQRegistration,
    finalized_slot: Slot,
) ![]u32 {
    if (registrations.len >= no_registration) return error.PqRegistrationPositionOverflow;
    const registration_of = try allocator.alloc(u32, validator_count);
    errdefer allocator.free(registration_of);
    @memset(registration_of, no_registration);
    for (registrations, 0..) |*registration, position| {
        if (registration.validator_index >= validator_count) return error.PqRegistrationOfUnknownValidator;
        if (registration.slot > finalized_slot) continue;
        if (registration.target_index != registration.validator_index) continue;
        const index: usize = @intCast(registration.validator_index);
        if (registration_of[index] != no_registration) return error.PqRegistrationDuplicate;
        registration_of[index] = @intCast(position);
    }
    return registration_of;
}

fn upgradeBuilders(
    allocator: Allocator,
    io: std.Io,
    heze_state: *BeaconState(.heze),
    state: *BeaconState(.izar),
    epoch: Epoch,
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
        var indexed = try IndexedBuilderState(.heze).init(allocator, io, heze_state);
        defer indexed.deinit();
        for (registrations) |*registration| {
            // A registration outlives the exit of its builder, whose index another builder can then take
            const index = indexed.find(&registration.builder_pubkey) orelse continue;
            if (pre_builders[index].withdrawable_epoch != c.FAR_FUTURE_EPOCH) continue;
            if (xmss_pubkey_of[index] != null) return error.PqRegistrationDuplicate;
            xmss_pubkey_of[index] = registration.pq_data;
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
        const validator_index = try epoch_cache.getValidatorIndex(io, heze_state, &pre.pubkey);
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
    try heze_state.inner.getValue("ptc_window", previous);
    for (window[0..preset.SLOTS_PER_EPOCH], previous[0..preset.SLOTS_PER_EPOCH]) |*committee, *previous_committee| {
        committee.* = previous_committee[0..preset.PTC_SIZE_IZAR].*;
    }

    try state.inner.setValue("ptc_window", window);
}

test {
    _ = @import("upgrade_state_to_izar_test.zig");
}
