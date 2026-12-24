const std = @import("std");
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const active_preset = @import("preset").active_preset;
const config_module = @import("config");
const BeaconConfig = config_module.BeaconConfig;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const Node = @import("persistent_merkle_tree").Node;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const getConfig = @import("../test_utils/generate_state.zig").getConfig;
const interopPubkeysCached = @import("../test_utils/interop_pubkeys.zig").interopPubkeysCached;
const processSlots = @import("../state_transition.zig").processSlots;
const calculateShufflingDecisionRoot = @import("../utils/epoch_shuffling.zig").calculateShufflingDecisionRoot;
const deinitReusedEpochTransitionCache = @import("../cache/epoch_transition_cache.zig").deinitReusedEpochTransitionCache;
const isPqPubkeyRegisteredByOther = @import("../utils/heze.zig").isPqPubkeyRegisteredByOther;
const izar = @import("../utils/izar.zig");
const processSetSweepThresholdRequest = @import("../block/process_set_sweep_threshold_request.zig").processSetSweepThresholdRequest;
const slashValidator = @import("../block/slash_validator.zig").slashValidator;
const buildSlashingsCacheIfNeeded = @import("../cache/slashings_cache.zig").buildFromStateIfNeeded;

const io = std.testing.io;
const upgrade_epoch = 5;
const finalized_epoch = 3;
const finalized_slot = finalized_epoch * preset.SLOTS_PER_EPOCH;
const upgrade_slot = upgrade_epoch * preset.SLOTS_PER_EPOCH;

// Enough registered validators for a committee in every slot after the upgrade
const registered_count = 3 * preset.SLOTS_PER_EPOCH;
const validator_count = registered_count + 15;
// Registered after the finalized slot
const unfinalized_index = registered_count;
// Registered at the finalized slot and overwritten after it
const overwritten_index = registered_count + 1;
const unregistered_index = registered_count + 2;
const slashed_index = registered_count + 3;
const slashed_withdrawable_epoch = upgrade_epoch + 1000;
const exited_index = registered_count + 4;
const exited_exit_epoch = upgrade_epoch - 2;
const exited_withdrawable_epoch = upgrade_epoch + 1;
// Exits after the upgrade epoch on its own
const exiting_index = registered_count + 5;
// Registered consolidations
const source_index = registered_count + 6;
const oversized_source_index = registered_count + 7;
const stranded_source_index = registered_count + 8;
// Pending consolidation that waits for its source to become withdrawable
const pending_source_index = registered_count + 9;
// Registered a consolidation before it was activated
const unactivated_source_index = registered_count + 10;
// Registered the key that the upgrade derives for it, which leaves it a legacy validator
const derived_key_index = registered_count + 11;
// Registered for itself and exits in the upgrade epoch
const registered_exiting_index = registered_count + 12;
const registered_exiting_withdrawable_epoch = upgrade_epoch + 2;
// Registered a consolidation and then initiated an exit
const exiting_source_index = registered_count + 13;
// Pending consolidation into the oversized target, applied before the registered one
const pending_oversized_source_index = registered_count + 14;

const eth = 1_000_000_000;
const target_index = 0;
const threshold_index = 1;
const raised_threshold_index = 2;
const oversized_target_index = 3;
const topped_up_index = 4;
const pending_target_index = 5;
// Registered with a pending partial withdrawal
const partial_withdrawal_index = 6;
// Its sweep threshold lets its effective balance rise above 2048 ETH at the upgrade
const raised_cap_index = 7;
// Voted for the target of the last Heze epoch
const voted_index = 8;
const source_balance = 1900 * eth + eth / 2;
const target_balance = 2000 * eth;
// Reserved by pending partial withdrawals of the pending source
const locked_balance = 10 * eth;

const registered_builder = 0;
const unfinalized_builder = 1;
const unregistered_builder = 2;
// Registered and then initiated an exit
const exiting_builder = 3;
const builder_count = 4;
// Registered a key and then left the registry
const removed_builder = 99;
const pending_payments = [_]struct { builder: u64, amount: u64, weight: u64 }{
    .{ .builder = registered_builder, .amount = 11, .weight = std.math.maxInt(u64) / 2 },
    .{ .builder = unregistered_builder, .amount = 22, .weight = std.math.maxInt(u64) / 2 },
    .{ .builder = unfinalized_builder, .amount = 33, .weight = 1 },
    .{ .builder = exiting_builder, .amount = 44, .weight = std.math.maxInt(u64) / 2 },
    .{ .builder = exiting_builder, .amount = 55, .weight = 1 },
};

const unknown_bls_pubkey: [48]u8 = @splat(0x99);

fn pqData(index: usize) [80]u8 {
    var pq_data: [80]u8 = @splat(0xaa);
    std.mem.writeInt(u64, pq_data[0..8], index, .little);
    @memset(pq_data[40..80], 0xbb);
    std.mem.writeInt(u64, pq_data[40..48], index, .little);
    return pq_data;
}

fn balanceOf(index: usize) u64 {
    return switch (index) {
        source_index => source_balance,
        target_index => target_balance,
        raised_threshold_index => 100 * eth + eth / 2,
        raised_cap_index => 2050 * eth + eth / 2,
        // Together above the sweep threshold of the target
        oversized_source_index => 2048 * eth,
        oversized_target_index => preset.MAX_EFFECTIVE_BALANCE_IZAR - 2046 * eth,
        else => 32 * eth,
    };
}

fn sweepThresholdOf(index: usize) u16 {
    return switch (index) {
        threshold_index => 40,
        raised_threshold_index => 64,
        raised_cap_index => 4096,
        target_index, oversized_target_index => 8192,
        else => 0,
    };
}

fn builderPubkey(index: usize) [48]u8 {
    var pubkey: [48]u8 = @splat(0x80);
    pubkey[47] = @intCast(index);
    return pubkey;
}

fn builderPqData(index: usize) [40]u8 {
    var pq_data: [40]u8 = @splat(0xcc);
    pq_data[0] = @intCast(index);
    return pq_data;
}

const Fixture = struct {
    allocator: std.mem.Allocator,
    pool: Node.Pool,
    config: BeaconConfig,
    pubkeys: PubkeyCache,
    validator_pubkeys: [validator_count][48]u8,
    cached: *CachedBeaconState,

    /// A state in the last slot of Heze. Initialized in place because the cached state points into `config` and
    /// `pubkeys`
    fn init(self: *Fixture, allocator: std.mem.Allocator) !void {
        const slot = upgrade_slot - 1;
        self.allocator = allocator;
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 2_000_000 });
        errdefer self.pool.deinit();

        const active_config = if (active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
        self.config = BeaconConfig.init(getConfig(active_config, .izar, upgrade_epoch), c.ZERO_HASH);

        self.pubkeys = PubkeyCache.init(allocator, io);
        errdefer self.pubkeys.deinit();

        const any_state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(any_state);
        any_state.* = try AnyBeaconState.fromValue(allocator, &self.pool, .heze, &ct.heze.BeaconState.default_value);
        errdefer any_state.deinit();
        const state = any_state.castToFork(.heze);
        try state.setSlot(slot);
        try state.setFork(&.{
            .previous_version = self.config.chain.GLOAS_FORK_VERSION,
            .current_version = self.config.chain.HEZE_FORK_VERSION,
            .epoch = 0,
        });
        const finalized_checkpoint: ct.phase0.Checkpoint.Type = .{ .epoch = finalized_epoch, .root = @splat(0x11) };
        try state.inner.setValue("finalized_checkpoint", &finalized_checkpoint);

        try interopPubkeysCached(validator_count, &self.validator_pubkeys);
        var validators = try state.validators();
        var balances = try state.balances();
        var previous_participation = try state.previousEpochParticipation();
        var current_participation = try state.currentEpochParticipation();
        var inactivity_scores = try state.inactivityScores();
        for (0..validator_count) |i| {
            var credentials: [32]u8 = @splat(0);
            credentials[0] = c.COMPOUNDING_WITHDRAWAL_PREFIX;
            var validator = ct.phase0.Validator.default_value;
            validator.pubkey = self.validator_pubkeys[i];
            validator.withdrawal_credentials = credentials;
            validator.effective_balance = @min(balanceOf(i) - balanceOf(i) % eth, preset.MAX_EFFECTIVE_BALANCE_ELECTRA);
            validator.exit_epoch = c.FAR_FUTURE_EPOCH;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            if (i == slashed_index) {
                validator.slashed = true;
                validator.exit_epoch = upgrade_epoch - 1;
                validator.withdrawable_epoch = slashed_withdrawable_epoch;
            } else if (i == exited_index) {
                validator.exit_epoch = exited_exit_epoch;
                validator.withdrawable_epoch = exited_withdrawable_epoch;
            } else if (i == exiting_index) {
                validator.exit_epoch = upgrade_epoch + 3;
                validator.withdrawable_epoch = upgrade_epoch + 3 + self.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
            } else if (i == pending_source_index or i == pending_oversized_source_index) {
                validator.exit_epoch = upgrade_epoch - 1;
                validator.withdrawable_epoch = upgrade_epoch - 1 + self.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
            } else if (i == registered_exiting_index) {
                validator.exit_epoch = upgrade_epoch;
                validator.withdrawable_epoch = registered_exiting_withdrawable_epoch;
            } else if (i == exiting_source_index) {
                validator.exit_epoch = upgrade_epoch + 3;
                validator.withdrawable_epoch = upgrade_epoch + 3 + self.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
            } else if (i == unactivated_source_index) {
                validator.activation_eligibility_epoch = c.FAR_FUTURE_EPOCH;
                validator.activation_epoch = c.FAR_FUTURE_EPOCH;
            }
            try validators.pushValue(&validator);
            try balances.push(balanceOf(i));
            try previous_participation.push(0);
            try current_participation.push(0);
            try inactivity_scores.push(0);
        }

        var registrations = try state.inner.get("validator_pq_registrations");
        for (0..registered_count) |i| {
            try registrations.pushValue(&.{ .validator_index = i, .pq_data = pqData(i), .target_index = i, .sweep_threshold = sweepThresholdOf(i), .slot = finalized_slot - i % 3 });
        }
        for ([_]usize{ unfinalized_index, overwritten_index }, [_]u64{ finalized_slot + 1, slot - 1 }) |i, registration_slot| {
            try registrations.pushValue(&.{ .validator_index = i, .pq_data = pqData(i), .target_index = i, .sweep_threshold = 0, .slot = registration_slot });
        }
        var derived_pq_data = pqData(derived_key_index);
        derived_pq_data[0..40].* = izar.computeLegacyXmssPubkey(&self.validator_pubkeys[derived_key_index]);
        try registrations.pushValue(&.{ .validator_index = derived_key_index, .pq_data = derived_pq_data, .target_index = derived_key_index, .sweep_threshold = 0, .slot = finalized_slot });
        try registrations.pushValue(&.{ .validator_index = registered_exiting_index, .pq_data = pqData(registered_exiting_index), .target_index = registered_exiting_index, .sweep_threshold = 0, .slot = finalized_slot });
        for (
            [_]usize{ source_index, oversized_source_index, stranded_source_index, unactivated_source_index, exiting_source_index },
            [_]usize{ target_index, oversized_target_index, unfinalized_index, target_index, target_index },
        ) |source, target| {
            try registrations.pushValue(&.{ .validator_index = source, .pq_data = @splat(0), .target_index = target, .sweep_threshold = 0, .slot = finalized_slot });
        }

        var pending_consolidations = try state.pendingConsolidations();
        for (
            [_]usize{ pending_source_index, pending_oversized_source_index, slashed_index, exiting_index },
            [_]usize{ pending_target_index, oversized_target_index, pending_target_index, unregistered_index },
        ) |source, target| {
            try pending_consolidations.pushValue(&.{ .source_index = source, .target_index = target });
        }

        var pending_partial_withdrawals = try state.pendingPartialWithdrawals();
        for (
            [_]usize{ pending_source_index, partial_withdrawal_index, pending_source_index, unregistered_index },
            [_]u64{ locked_balance - eth, eth, eth, eth },
        ) |index, amount| {
            try pending_partial_withdrawals.pushValue(&.{ .validator_index = index, .amount = amount, .withdrawable_epoch = upgrade_epoch + 100 });
        }

        // Deposits after the finalized slot stay in the queue until the upgrade
        var pending_deposits = try state.pendingDeposits();
        var deposit = ct.electra.PendingDeposit.default_value;
        deposit.slot = finalized_slot + 1;
        deposit.amount = eth;
        for ([_][48]u8{ self.validator_pubkeys[topped_up_index], unknown_bls_pubkey, izar.padXmssPubkey(pqData(999)[0..40]) }) |pubkey| {
            deposit.pubkey = pubkey;
            try pending_deposits.pushValue(&deposit);
        }

        var builders = try state.inner.get("builders");
        for (0..builder_count) |i| {
            var builder = ct.gloas.Builder.default_value;
            builder.pubkey = builderPubkey(i);
            builder.balance = preset.MIN_DEPOSIT_AMOUNT;
            builder.withdrawable_epoch = if (i == exiting_builder) upgrade_epoch + 10 else c.FAR_FUTURE_EPOCH;
            try builders.pushValue(&builder);
        }
        var builder_registrations = try state.inner.get("builder_pq_registrations");
        for ([_]usize{ registered_builder, unfinalized_builder, removed_builder, exiting_builder }) |i| {
            const registration_slot: u64 = if (i == unfinalized_builder) finalized_slot + 1 else finalized_slot;
            try builder_registrations.pushValue(&.{ .builder_pubkey = builderPubkey(i), .pq_data = builderPqData(i), .slot = registration_slot });
        }

        // The epoch transition moves these payments to the first half of the list
        var payments = try state.inner.get("builder_pending_payments");
        for (pending_payments, preset.SLOTS_PER_EPOCH..) |payment, i| {
            try payments.setValue(i, &.{
                .weight = payment.weight,
                .withdrawal = .{ .fee_recipient = @splat(0x77), .amount = payment.amount, .builder_index = payment.builder },
                .proposer_index = 0,
            });
        }

        const ptc_window = try allocator.create(ct.heze.PtcWindow.Type);
        defer allocator.destroy(ptc_window);
        for (ptc_window, 0..) |*committee, window_slot| {
            for (committee, 0..) |*member, i| member.* = (window_slot + i) % validator_count;
        }
        try state.inner.setValue("ptc_window", ptc_window);
        try state.commit();

        self.cached = try CachedBeaconState.createCachedBeaconState(
            allocator,
            io,
            any_state,
            .{ .config = &self.config, .pubkey_cache = &self.pubkeys },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = false },
        );
    }

    fn deinit(self: *Fixture) void {
        deinitReusedEpochTransitionCache();
        self.cached.deinit();
        self.allocator.destroy(self.cached);
        self.pubkeys.deinit();
        self.pool.deinit();
    }

    /// A Heze state in the fork epoch cannot be cached, so the upgrade runs as on a node, at the end of the epoch
    /// transition into the fork epoch
    fn upgrade(self: *Fixture) !void {
        try processSlots(self.allocator, io, self.cached, upgrade_slot, null, null);
        try std.testing.expectEqual(.izar, self.cached.state.forkSeq());
    }

    /// The upgraded state, loaded again from its bytes
    fn load(self: *Fixture) !*CachedBeaconState {
        const bytes = try self.cached.state.serialize(self.allocator);
        defer self.allocator.free(bytes);
        const any_state = try self.allocator.create(AnyBeaconState);
        errdefer self.allocator.destroy(any_state);
        any_state.* = try AnyBeaconState.deserialize(self.allocator, &self.pool, .izar, bytes);
        errdefer any_state.deinit();
        return CachedBeaconState.createCachedBeaconState(
            self.allocator,
            io,
            any_state,
            .{ .config = &self.config, .pubkey_cache = &self.pubkeys },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = false },
        );
    }

    fn voteInLastHezeEpoch(self: *Fixture, index: usize) !void {
        var participation = try self.cached.state.castToFork(.heze).currentEpochParticipation();
        try participation.set(index, 1 << c.TIMELY_TARGET_FLAG_INDEX);
    }
};

fn isRegistered(validator_index: u64) bool {
    return validator_index < registered_count;
}

test "the shuffling of the Izar upgrade epoch is decided by the last block before it" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);
    const epoch_cache = fixture.cached.epoch_cache;

    var block_roots = try state.inner.get("block_roots");
    const last_before_upgrade = (upgrade_slot - 1) % preset.SLOTS_PER_HISTORICAL_ROOT;
    var root: [32]u8 = undefined;
    try block_roots.getValue(last_before_upgrade, &root);
    try std.testing.expectEqualSlices(u8, &root, &epoch_cache.current_decision_root);
    // The epoch after the upgrade has the same decision block, as usual one epoch ahead
    try std.testing.expectEqualSlices(u8, &root, &epoch_cache.next_decision_root);

    const upgrade_decision: [32]u8 = @splat(0x11);
    const earlier_decision: [32]u8 = @splat(0x22);
    try block_roots.setValue(last_before_upgrade, &upgrade_decision);
    try block_roots.setValue((upgrade_slot - preset.SLOTS_PER_EPOCH - 1) % preset.SLOTS_PER_HISTORICAL_ROOT, &earlier_decision);
    try std.testing.expectEqualSlices(u8, &upgrade_decision, &try calculateShufflingDecisionRoot(fixture.cached.state, upgrade_epoch));
    try std.testing.expectEqualSlices(u8, &upgrade_decision, &try calculateShufflingDecisionRoot(fixture.cached.state, upgrade_epoch + 1));
}

test "Izar upgrade gives registered validators and builders their PQ public key and exits the others" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const delay = fixture.config.chain.UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY;

    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);

    var fork = ct.izar.Fork.default_value;
    try state.inner.getValue("fork", &fork);
    try std.testing.expectEqualSlices(u8, &fixture.config.chain.HEZE_FORK_VERSION, &fork.previous_version);
    try std.testing.expectEqualSlices(u8, &fixture.config.chain.IZAR_FORK_VERSION, &fork.current_version);
    try std.testing.expectEqual(upgrade_epoch, fork.epoch);

    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    try std.testing.expectEqual(validator_count, validators.len);

    for (validators, 0..) |validator, i| {
        const pq_data = pqData(i);
        if (isRegistered(i) or i == registered_exiting_index) {
            try std.testing.expectEqualSlices(u8, pq_data[0..40], &validator.pubkey);
            try std.testing.expectEqualSlices(u8, pq_data[40..80], &validator.vrf_root);
        } else {
            try std.testing.expectEqualSlices(u8, &izar.computeLegacyXmssPubkey(&fixture.validator_pubkeys[i]), &validator.pubkey);
            const vrf_root = if (i == derived_key_index) pq_data[40..80] else &izar.computeLegacyVrfRoot(&fixture.validator_pubkeys[i]);
            try std.testing.expectEqualSlices(u8, vrf_root, &validator.vrf_root);
        }
        if (isRegistered(i)) {
            try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, validator.exit_epoch);
            try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, validator.withdrawable_epoch);
        }
    }
    for ([_]usize{
        unfinalized_index,
        overwritten_index,
        unregistered_index,
        source_index,
        oversized_source_index,
        stranded_source_index,
        unactivated_source_index,
        derived_key_index,
        exiting_source_index,
        exiting_index,
    }) |i| {
        try std.testing.expectEqual(upgrade_epoch, validators[i].exit_epoch);
        try std.testing.expectEqual(upgrade_epoch + delay, validators[i].withdrawable_epoch);
    }
    // An exit before the upgrade epoch stays, the validator becomes withdrawable no earlier than one exited by it
    for ([_]usize{ exited_index, pending_source_index, pending_oversized_source_index }, [_]u64{ exited_exit_epoch, upgrade_epoch - 1, upgrade_epoch - 1 }) |i, exit_epoch| {
        try std.testing.expectEqual(exit_epoch, validators[i].exit_epoch);
        try std.testing.expectEqual(upgrade_epoch + delay, validators[i].withdrawable_epoch);
    }
    try std.testing.expectEqual(upgrade_epoch - 1, validators[slashed_index].exit_epoch);
    try std.testing.expectEqual(slashed_withdrawable_epoch, validators[slashed_index].withdrawable_epoch);
    try std.testing.expectEqual(upgrade_epoch, validators[registered_exiting_index].exit_epoch);
    try std.testing.expectEqual(registered_exiting_withdrawable_epoch, validators[registered_exiting_index].withdrawable_epoch);

    var builders_view = try state.inner.get("builders");
    const builders = try builders_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(builders);
    // A builder registration counts even if it is not finalized
    for ([_]usize{ registered_builder, unfinalized_builder }) |i| {
        try std.testing.expectEqualSlices(u8, &builderPqData(i), &builders[i].pubkey);
        try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, builders[i].withdrawable_epoch);
    }
    for ([_]usize{ unregistered_builder, exiting_builder }) |i| {
        try std.testing.expectEqualSlices(u8, &izar.computeLegacyXmssPubkey(&builderPubkey(i)), &builders[i].pubkey);
        try std.testing.expectEqual(upgrade_epoch, builders[i].withdrawable_epoch);
    }
}

/// The epoch transition before the upgrade costs a validator that did not attest a fraction of an ETH
fn expectAfterPenalties(expected: u64, actual: u64) !void {
    try std.testing.expect(actual <= expected and expected - actual < eth / 2);
}

test "Izar upgrade applies registered consolidations and sweep thresholds" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);

    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    const balances = try state.balancesSlice(std.testing.allocator);
    defer std.testing.allocator.free(balances);

    try std.testing.expectEqual(0, balances[source_index]);
    try std.testing.expectEqual(0, validators[source_index].effective_balance);
    try std.testing.expectEqual(upgrade_epoch, validators[source_index].exit_epoch);
    try std.testing.expectEqual(
        upgrade_epoch + fixture.config.chain.UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY,
        validators[source_index].withdrawable_epoch,
    );
    try expectAfterPenalties(source_balance + target_balance, balances[target_index]);
    try std.testing.expectEqual(3900 * eth, validators[target_index].effective_balance);
    try std.testing.expectEqual(8192 * eth, validators[target_index].max_effective_balance);

    // Only what fits below the threshold of the target moves, after the pending consolidation into it. The sweep
    // withdraws the rest from the source
    try std.testing.expectEqual(preset.MAX_EFFECTIVE_BALANCE_IZAR, balances[oversized_target_index]);
    try std.testing.expectEqual(preset.MAX_EFFECTIVE_BALANCE_IZAR, validators[oversized_target_index].effective_balance);
    try std.testing.expectEqual(0, balances[pending_oversized_source_index]);
    try expectAfterPenalties(34 * eth, balances[oversized_source_index]);
    try std.testing.expectEqual(balances[oversized_source_index] / eth * eth, validators[oversized_source_index].effective_balance);

    for ([_]usize{ stranded_source_index, unfinalized_index, unactivated_source_index, exiting_source_index }) |i| {
        try expectAfterPenalties(balanceOf(i), balances[i]);
        try std.testing.expectEqual(balanceOf(i) / eth * eth, validators[i].effective_balance);
    }

    try std.testing.expectEqual(40 * eth, validators[threshold_index].max_effective_balance);
    try std.testing.expectEqual(100 * eth, validators[raised_threshold_index].max_effective_balance);
    try std.testing.expectEqual(2048 * eth, validators[topped_up_index].max_effective_balance);
    try std.testing.expectEqual(2048 * eth, validators[unregistered_index].max_effective_balance);

    // The effective balance follows the balance up to the new maximum, as in an epoch transition
    try std.testing.expectEqual(4096 * eth, validators[raised_cap_index].max_effective_balance);
    try std.testing.expectEqual(2050 * eth, validators[raised_cap_index].effective_balance);
    try std.testing.expectEqual(2050, fixture.cached.epoch_cache.getEffectiveBalanceIncrements().items[raised_cap_index]);
}

test "Izar upgrade applies pending consolidations into registered validators without the balance of partial withdrawals" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);

    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    const balances = try state.balancesSlice(std.testing.allocator);
    defer std.testing.allocator.free(balances);
    // The source exited before the upgrade epoch, so it has no penalties
    try std.testing.expectEqual(locked_balance, balances[pending_source_index]);
    try std.testing.expectEqual(locked_balance, validators[pending_source_index].effective_balance);
    try expectAfterPenalties(balanceOf(pending_source_index) - locked_balance + balanceOf(pending_target_index), balances[pending_target_index]);
    try std.testing.expectEqual(balances[pending_target_index] / eth * eth, validators[pending_target_index].effective_balance);

    // A slashed source and a source of an unregistered target keep their balance
    try expectAfterPenalties(balanceOf(exiting_index), balances[exiting_index]);
    try std.testing.expect(balances[slashed_index] > 0);

    // No pending consolidation survives the upgrade
    var pending = try state.pendingConsolidations();
    try std.testing.expectEqual(0, try pending.length());

    // Legacy validators lose their pending partial withdrawals
    var withdrawals_view = try state.pendingPartialWithdrawals();
    const withdrawals = try withdrawals_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(withdrawals);
    try std.testing.expectEqual(1, withdrawals.len);
    try std.testing.expectEqual(partial_withdrawal_index, withdrawals[0].validator_index);
}

test "Izar upgrade leaves the epoch before it without committees, as a state loaded in the upgrade epoch does" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const epoch_cache = fixture.cached.epoch_cache;
    try std.testing.expectEqual(0, epoch_cache.getPreviousShuffling().active_indices.len);
    try std.testing.expectEqual(0, (try epoch_cache.getBeaconCommittee(upgrade_slot - 1, 0, null)).len);

    const loaded = try fixture.load();
    defer {
        loaded.deinit();
        fixture.allocator.destroy(loaded);
    }
    try std.testing.expectEqual(0, loaded.epoch_cache.getPreviousShuffling().active_indices.len);
}

test "resetActiveValidators leaves a usable epoch cache when an allocation fails" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const epoch_cache = fixture.cached.epoch_cache;
    const active_count = epoch_cache.current_shuffling.get().active_indices.len;
    const allocator = epoch_cache.allocator;
    defer epoch_cache.allocator = allocator;

    // The shufflings of the successful call keep this allocator until the fixture is freed
    var failing: std.testing.FailingAllocator = undefined;
    var failures: usize = 0;
    while (true) : (failures += 1) {
        failing = .init(allocator, .{ .fail_index = failures });
        epoch_cache.allocator = failing.allocator();
        const result = epoch_cache.resetActiveValidators(.izar, io, fixture.cached.state.castToFork(.izar));
        epoch_cache.allocator = allocator;
        try std.testing.expectEqual(active_count, epoch_cache.current_shuffling.get().active_indices.len);
        if (result) |_| break else |err| try std.testing.expectEqual(error.OutOfMemory, err);
    }
    try std.testing.expect(failures > 0);
}

test "Izar upgrade renames pending deposits and settles the payments of unregistered builders" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);

    var deposits_view = try state.pendingDeposits();
    const deposits = try deposits_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(deposits);
    try std.testing.expectEqual(2, deposits.len);
    try std.testing.expectEqualSlices(u8, &izar.padXmssPubkey(pqData(topped_up_index)[0..40]), &deposits[0].pubkey);
    try std.testing.expectEqualSlices(u8, &unknown_bls_pubkey, &deposits[1].pubkey);

    // The payments of unregistered and exiting builders that reached the quorum are paid, the others are dropped
    var withdrawals_view = try state.inner.get("builder_pending_withdrawals");
    const withdrawals = try withdrawals_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(withdrawals);
    try std.testing.expectEqual(2, withdrawals.len);
    try std.testing.expectEqual(unregistered_builder, withdrawals[0].builder_index);
    try std.testing.expectEqual(22, withdrawals[0].amount);
    try std.testing.expectEqual(exiting_builder, withdrawals[1].builder_index);
    try std.testing.expectEqual(44, withdrawals[1].amount);

    var payments = try state.inner.get("builder_pending_payments");
    for ([_]u64{ 11, 0, 33, 0, 0 }, 0..) |amount, i| {
        var payment: ct.izar.BuilderPendingPayment.Type = undefined;
        try payments.getValue(i, &payment);
        try std.testing.expectEqual(amount, payment.withdrawal.amount);
    }
}

test "Izar epoch transition keeps a balance above 2048 ETH and applies a renamed deposit" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const finalized_checkpoint: ct.phase0.Checkpoint.Type = .{ .epoch = upgrade_epoch - 1, .root = @splat(0x22) };
    try fixture.cached.state.castToFork(.izar).inner.setValue("finalized_checkpoint", &finalized_checkpoint);
    var before = try fixture.cached.state.castToFork(.izar).balances();
    const topped_up_before = try before.get(topped_up_index);

    try processSlots(fixture.allocator, io, fixture.cached, upgrade_slot + preset.SLOTS_PER_EPOCH, null, null);
    const state = fixture.cached.state.castToFork(.izar);
    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    try std.testing.expect(validators[target_index].effective_balance >= 3899 * eth);
    try std.testing.expectEqual(validators[target_index].effective_balance / eth, fixture.cached.epoch_cache.getEffectiveBalanceIncrements().items[target_index]);

    // Nobody attests, so the penalties of one epoch are far below the deposit
    var balances = try state.balances();
    try std.testing.expect(try balances.get(topped_up_index) > topped_up_before + eth / 2);
    var deposits = try state.pendingDeposits();
    try std.testing.expectEqual(0, try deposits.length());
}

test "Izar epoch transition lowers an effective balance above the maximum of its validator" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    var state = fixture.cached.state.castToFork(.izar);
    var validators = try state.validators();
    var target = try validators.get(target_index);
    const effective_balance = try target.get("effective_balance");
    try std.testing.expect(effective_balance > 2048 * eth);
    try target.set("max_effective_balance", 2048 * eth);
    // Only a balance past the upward hysteresis threshold updates the effective balance
    var balances = try state.balances();
    try balances.set(target_index, effective_balance + 2 * eth);

    try processSlots(fixture.allocator, io, fixture.cached, upgrade_slot + preset.SLOTS_PER_EPOCH, null, null);
    state = fixture.cached.state.castToFork(.izar);
    validators = try state.validators();
    target = try validators.get(target_index);
    try std.testing.expectEqual(2048 * eth, try target.get("effective_balance"));
    try std.testing.expectEqual(2048, fixture.cached.epoch_cache.getEffectiveBalanceIncrements().items[target_index]);
}

test "Izar epoch transition lowers the effective balance of a validator that voted in the last Heze epoch" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.voteInLastHezeEpoch(voted_index);
    try fixture.upgrade();
    var state = fixture.cached.state.castToFork(.izar);
    var balances = try state.balances();
    try balances.set(voted_index, 30 * eth + eth / 2);

    try processSlots(fixture.allocator, io, fixture.cached, upgrade_slot + preset.SLOTS_PER_EPOCH, null, null);
    state = fixture.cached.state.castToFork(.izar);
    var validators = try state.validators();
    var validator = try validators.get(voted_index);
    try std.testing.expectEqual(30 * eth, try validator.get("effective_balance"));
}

test "Izar slashes a validator that voted in the last Heze epoch" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.voteInLastHezeEpoch(voted_index);
    try fixture.upgrade();
    const loaded = try fixture.load();
    defer {
        loaded.deinit();
        fixture.allocator.destroy(loaded);
    }

    for ([_]*CachedBeaconState{ loaded, fixture.cached }) |cached| {
        const state = cached.state.castToFork(.izar);
        try buildSlashingsCacheIfNeeded(fixture.allocator, state, &cached.slashings_cache);
        try slashValidator(.izar, cached.config, cached.epoch_cache, state, &cached.proposer_rewards, &cached.slashings_cache, voted_index, null, null);
        try processSlots(fixture.allocator, io, cached, upgrade_slot + preset.SLOTS_PER_EPOCH, null, null);
    }
    try std.testing.expectEqualSlices(u8, try loaded.state.hashTreeRoot(), try fixture.cached.state.hashTreeRoot());
}

test "Izar upgrade leaves the same target balances in the epoch cache as a state loaded in the upgrade epoch" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.voteInLastHezeEpoch(voted_index);
    try fixture.upgrade();
    const loaded = try fixture.load();
    defer {
        loaded.deinit();
        fixture.allocator.destroy(loaded);
    }
    try std.testing.expectEqual(loaded.epoch_cache.previous_target_unslashed_balance_increments, fixture.cached.epoch_cache.previous_target_unslashed_balance_increments);
    try std.testing.expectEqual(loaded.epoch_cache.current_target_unslashed_balance_increments, fixture.cached.epoch_cache.current_target_unslashed_balance_increments);
}

test "Izar sweep threshold requests set the maximum of a validator only when every check passes" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);
    const epoch_cache = fixture.cached.epoch_cache;
    const index = 10;
    var validators = try state.validators();
    var balances = try state.balances();
    var validator: ct.izar.Validator.Type = undefined;
    try validators.getValue(index, &validator);
    const Request = ct.izar.SetSweepThresholdRequest.Type;
    const threshold = 4096 * eth;
    try std.testing.expect(validator.max_effective_balance != threshold);

    const maxEffectiveBalance = struct {
        fn get(s: anytype) !u64 {
            var list = try s.validators();
            var v = try list.get(index);
            return v.get("max_effective_balance");
        }
    }.get;
    const before = try maxEffectiveBalance(state);
    const rejected = [_]struct { balance: u64, request: Request }{
        .{ .balance = 100 * eth, .request = .{ .source_address = @splat(0x42), .validator_pubkey = validator.pubkey, .threshold = threshold } },
        .{ .balance = 100 * eth, .request = .{ .source_address = validator.execution_address, .validator_pubkey = @splat(0x42), .threshold = threshold } },
        .{ .balance = 100 * eth, .request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = 64 * eth } },
        .{ .balance = 100 * eth, .request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = threshold + 1 } },
        .{ .balance = 16 * eth, .request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = 31 * eth } },
        .{ .balance = 100 * eth, .request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = preset.MAX_EFFECTIVE_BALANCE_IZAR + eth } },
    };
    for (rejected, 0..) |case, i| {
        try balances.set(index, case.balance);
        try processSetSweepThresholdRequest(io, epoch_cache, state, &case.request);
        std.testing.expectEqual(before, try maxEffectiveBalance(state)) catch |err| {
            std.debug.print("rejected case {d} changed the maximum\n", .{i});
            return err;
        };
    }

    try balances.set(index, 100 * eth);
    const valid: Request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = threshold };
    try processSetSweepThresholdRequest(io, epoch_cache, state, &valid);
    try std.testing.expectEqual(threshold, try maxEffectiveBalance(state));

    // An exiting validator keeps its threshold
    var view = try validators.get(index);
    try view.set("exit_epoch", upgrade_epoch + 10);
    const raise: Request = .{ .source_address = validator.execution_address, .validator_pubkey = validator.pubkey, .threshold = preset.MAX_EFFECTIVE_BALANCE_IZAR };
    try processSetSweepThresholdRequest(io, epoch_cache, state, &raise);
    try std.testing.expectEqual(threshold, try maxEffectiveBalance(state));
}

test "Izar deposits create validators with the VRF root of the deposit and refund deposits for BLS public keys" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    try fixture.upgrade();
    const finalized_checkpoint: ct.phase0.Checkpoint.Type = .{ .epoch = upgrade_epoch - 1, .root = @splat(0x22) };
    var state = fixture.cached.state.castToFork(.izar);
    try state.inner.setValue("finalized_checkpoint", &finalized_checkpoint);

    const new_pq_data = pqData(999);
    var signature: [96]u8 = @splat(0);
    signature[0..40].* = new_pq_data[40..80].*;
    const credentials = [_]u8{ c.COMPOUNDING_WITHDRAWAL_PREFIX, 64, 0 } ++ @as([29]u8, @splat(0x55));
    const pubkeys = [_][48]u8{ izar.padXmssPubkey(new_pq_data[0..40]), unknown_bls_pubkey, unknown_bls_pubkey, izar.padXmssPubkey(new_pq_data[0..40]) };
    var pending_deposits = try state.pendingDeposits();
    for (pubkeys) |pubkey| {
        try pending_deposits.pushValue(&.{ .pubkey = pubkey, .withdrawal_credentials = credentials, .amount = 40 * eth, .signature = signature, .slot = finalized_slot });
    }

    const next_slot = upgrade_slot + preset.SLOTS_PER_EPOCH;
    try processSlots(fixture.allocator, io, fixture.cached, next_slot, null, null);
    state = fixture.cached.state.castToFork(.izar);
    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    const balances = try state.balancesSlice(std.testing.allocator);
    defer std.testing.allocator.free(balances);
    try std.testing.expectEqual(validator_count + 2, validators.len);
    try std.testing.expectEqual(validators.len, balances.len);

    const created = validators[validator_count];
    try std.testing.expectEqualSlices(u8, new_pq_data[0..40], &created.pubkey);
    try std.testing.expectEqualSlices(u8, new_pq_data[40..80], &created.vrf_root);
    try std.testing.expectEqual(64 * eth, created.max_effective_balance);
    try std.testing.expectEqual(64 * eth, created.effective_balance);
    try std.testing.expectEqual(80 * eth, balances[validator_count]);
    try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, created.exit_epoch);

    const refunded = validators[validator_count + 1];
    try std.testing.expectEqualSlices(u8, &izar.computeDepositPubkey(&unknown_bls_pubkey, &credentials), &refunded.pubkey);
    try std.testing.expectEqualSlices(u8, &izar.computeLegacyVrfRoot(&unknown_bls_pubkey), &refunded.vrf_root);
    try std.testing.expectEqual(upgrade_epoch, refunded.exit_epoch);
    try std.testing.expectEqual(upgrade_epoch + fixture.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY, refunded.withdrawable_epoch);
    // The second deposit waits until the validator of the first is withdrawable
    try std.testing.expectEqual(40 * eth, balances[validator_count + 1]);
    var postponed = try state.pendingDeposits();
    try std.testing.expectEqual(1, try postponed.length());

    try processSlots(fixture.allocator, io, fixture.cached, next_slot + preset.SLOTS_PER_EPOCH, null, null);
}

test "Izar upgrade computes the duties of the upgrade epoch and the next for the validators that are left" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const epoch_cache = cached.epoch_cache;

    // The epoch transition moves the committees of the last Heze epoch to the front of the window
    const heze_window = try std.testing.allocator.create(ct.heze.PtcWindow.Type);
    defer std.testing.allocator.destroy(heze_window);
    try cached.state.castToFork(.heze).inner.getValue("ptc_window", heze_window);
    const previous_committees = heze_window[preset.SLOTS_PER_EPOCH..][0..preset.SLOTS_PER_EPOCH];
    // All but the slashed, the exited, the pending sources, the unactivated and the registered exiting validator
    try std.testing.expectEqual(validator_count - 6, epoch_cache.getActiveIndicesAtEpoch(upgrade_epoch).?.len);

    // A registration request in Heze fills both caches of registrations
    _ = try isPqPubkeyRegisteredByOther(
        .heze,
        io,
        epoch_cache,
        cached.state.castToFork(.heze),
        &cached.pq_registration_positions,
        unregistered_index,
        pqData(unregistered_index)[0..40].*,
    );
    try std.testing.expect(cached.pq_registration_positions.rc != null);
    try std.testing.expect(fixture.pubkeys.pq_registrants.countUnlocked() > 0);

    try fixture.upgrade();
    const state = cached.state.castToFork(.izar);

    for ([_]u64{ upgrade_epoch, upgrade_epoch + 1 }) |epoch| {
        const active_indices = epoch_cache.getActiveIndicesAtEpoch(epoch).?;
        try std.testing.expectEqual(registered_count, active_indices.len);
        for (active_indices) |index| try std.testing.expect(isRegistered(index));
    }
    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    var total_active_increments: u64 = 0;
    for (validators[0..registered_count]) |validator| total_active_increments += validator.effective_balance / eth;
    try std.testing.expectEqual(total_active_increments, epoch_cache.total_active_balance_increments);

    var proposer_lookahead: [ct.fulu.ProposerLookahead.length]u64 = undefined;
    try state.proposerLookaheadInto(&proposer_lookahead);
    for (proposer_lookahead) |proposer| try std.testing.expect(isRegistered(proposer));

    const window = try std.testing.allocator.create(ct.izar.PtcWindow.Type);
    defer std.testing.allocator.destroy(window);
    try state.inner.getValue("ptc_window", window);
    for (previous_committees, window[0..preset.SLOTS_PER_EPOCH]) |expected, actual| {
        try std.testing.expectEqualSlices(u64, expected[0..preset.PTC_SIZE_IZAR], &actual);
    }
    for (window[preset.SLOTS_PER_EPOCH..]) |committee| {
        for (committee) |member| try std.testing.expect(isRegistered(member));
    }
    for (epoch_cache.proposers) |proposer| try std.testing.expect(isRegistered(proposer));
    for (epoch_cache.proposers_next_epoch.?) |proposer| try std.testing.expect(isRegistered(proposer));

    try std.testing.expectEqual(null, cached.pq_registration_positions.rc);
    try std.testing.expectEqual(0, fixture.pubkeys.pq_registrants.countUnlocked());
}
