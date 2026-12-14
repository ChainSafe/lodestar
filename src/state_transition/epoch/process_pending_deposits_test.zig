//! Tests for `process_pending_deposits.zig`.

const std = @import("std");
const types = @import("consensus_types");
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const interop = @import("../test_utils/interop_pubkeys.zig");
const processPendingDeposits = @import("process_pending_deposits.zig").processPendingDeposits;

const BLSPubkey = types.primitive.BLSPubkey.Type;

test "a deposit after the one adding its validator is a top-up despite its checked signature" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();

    const validator_count = 256;
    var test_state = try TestCachedBeaconState.init(allocator, &pool, validator_count);
    defer test_state.deinit();
    const cached_state = test_state.cached_state;
    const state = cached_state.state.castToFork(.electra);
    const fork_version = cached_state.config.chain.GENESIS_FORK_VERSION;

    var pubkeys: [validator_count + 2]BLSPubkey = undefined;
    try interop.interopPubkeysCached(pubkeys.len, &pubkeys);
    const new_validator = validator_count;
    const wrong_signer = validator_count + 1;
    const amount = 2_000_000_000;

    // Both deposits are for a pubkey unknown at the start, so both signatures are checked up
    // front, and the second one's check fails.
    var pending_deposits = try state.pendingDeposits();
    const valid = try interop.interopPendingDeposit(fork_version, &pubkeys[new_validator], amount, new_validator);
    const invalid = try interop.interopPendingDeposit(fork_version, &pubkeys[new_validator], amount, wrong_signer);
    try pending_deposits.pushValue(&valid);
    try pending_deposits.pushValue(&invalid);
    try cached_state.state.commit();

    try processPendingDeposits(
        .electra,
        allocator,
        std.testing.io,
        cached_state.config,
        cached_state.epoch_cache,
        state,
        test_state.epoch_transition_cache,
        null,
    );

    try std.testing.expectEqual(validator_count + 1, try state.validatorsCount());
    var validators = try state.validators();
    var validator = try validators.getReadonly(new_validator);
    try std.testing.expectEqualSlices(u8, &pubkeys[new_validator], &(try validator.get("pubkey")));
    var balances = try state.balances();
    try std.testing.expectEqual(2 * amount, try balances.get(new_validator));
    var queued_deposits = try state.pendingDeposits();
    try std.testing.expectEqual(0, try queued_deposits.length());
}

test "a new pubkey with an invalid signature is skipped between valid ones" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();

    const validator_count = 256;
    var test_state = try TestCachedBeaconState.init(allocator, &pool, validator_count);
    defer test_state.deinit();
    const cached_state = test_state.cached_state;
    const state = cached_state.state.castToFork(.electra);
    const fork_version = cached_state.config.chain.GENESIS_FORK_VERSION;

    var pubkeys: [validator_count + 4]BLSPubkey = undefined;
    try interop.interopPubkeysCached(pubkeys.len, &pubkeys);
    const first = validator_count;
    const invalid = validator_count + 1;
    const last = validator_count + 2;
    const wrong_signer = validator_count + 3;
    const amount = 2_000_000_000;

    // Only the first signature is checked on the calling thread, so the invalid one is a task's result.
    var pending_deposits = try state.pendingDeposits();
    for ([_][2]usize{ .{ first, first }, .{ invalid, wrong_signer }, .{ last, last } }) |pubkey_signer| {
        const deposit = try interop.interopPendingDeposit(
            fork_version,
            &pubkeys[pubkey_signer[0]],
            amount,
            pubkey_signer[1],
        );
        try pending_deposits.pushValue(&deposit);
    }
    try cached_state.state.commit();

    try processPendingDeposits(
        .electra,
        allocator,
        std.testing.io,
        cached_state.config,
        cached_state.epoch_cache,
        state,
        test_state.epoch_transition_cache,
        null,
    );

    try std.testing.expectEqual(validator_count + 2, try state.validatorsCount());
    var validators = try state.validators();
    for ([_]usize{ first, last }, validator_count..) |pubkey_index, validator_index| {
        var validator = try validators.getReadonly(validator_index);
        try std.testing.expectEqualSlices(u8, &pubkeys[pubkey_index], &(try validator.get("pubkey")));
    }
    var queued_deposits = try state.pendingDeposits();
    try std.testing.expectEqual(0, try queued_deposits.length());
}

test "a pubkey cached beyond the state's validators is added as a new validator" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();

    const validator_count = 256;
    var test_state = try TestCachedBeaconState.init(allocator, &pool, validator_count);
    defer test_state.deinit();
    const cached_state = test_state.cached_state;
    const state = cached_state.state.castToFork(.electra);

    var pubkeys: [validator_count + 1]BLSPubkey = undefined;
    try interop.interopPubkeysCached(pubkeys.len, &pubkeys);
    const new_validator = validator_count;
    const amount = 2_000_000_000;

    // The pubkey cache is shared between states, so it can already hold a pubkey that this
    // state has not added yet.
    const pubkey_cache = cached_state.epoch_cache.pubkey_cache;
    try pubkey_cache.append(std.testing.io, pubkeys[new_validator], new_validator);

    var pending_deposits = try state.pendingDeposits();
    const deposit = try interop.interopPendingDeposit(
        cached_state.config.chain.GENESIS_FORK_VERSION,
        &pubkeys[new_validator],
        amount,
        new_validator,
    );
    try pending_deposits.pushValue(&deposit);
    try cached_state.state.commit();

    try processPendingDeposits(
        .electra,
        allocator,
        std.testing.io,
        cached_state.config,
        cached_state.epoch_cache,
        state,
        test_state.epoch_transition_cache,
        null,
    );

    try std.testing.expectEqual(validator_count + 1, try state.validatorsCount());
    var balances = try state.balances();
    try std.testing.expectEqual(amount, try balances.get(new_validator));
}

const ct = @import("consensus_types");
const c = @import("constants");
const config_module = @import("config");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const deinitReusedEpochTransitionCache = @import("../cache/epoch_transition_cache.zig").deinitReusedEpochTransitionCache;
const getConfig = @import("../test_utils/generate_state.zig").getConfig;

const xmss_pubkey: [32]u8 = @splat(9);
const pq_amount = 1_000_000_000;
const max_effective_balance = 32_000_000_000;

/// A deposit for `xmss_pubkey`, or a legacy one for a BLS public key.
fn pqDeposit(legacy: bool, prefix: u8) types.electra.PendingDeposit.Type {
    var deposit = types.electra.PendingDeposit.default_value;
    if (legacy) deposit.pubkey = @splat(0xaa) else deposit.pubkey[16..48].* = xmss_pubkey;
    deposit.withdrawal_credentials = @splat(0x11);
    deposit.withdrawal_credentials[0] = prefix;
    deposit.amount = pq_amount;
    return deposit;
}

const PqOutcome = struct { validators: usize, balance: ?u64, queued: usize };

/// Processes `deposit` at pq; with `with_validator`, an active validator holds `xmss_pubkey`.
fn processPqDeposit(with_validator: bool, deposit: types.electra.PendingDeposit.Type) !PqOutcome {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .pq, &ct.pq.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.pq);
    if (with_validator) {
        var validators = try state.validators();
        var validator = ct.pq.Validator.default_value;
        validator.pubkey = xmss_pubkey;
        validator.withdrawal_credentials = @splat(0x11);
        validator.withdrawal_credentials[0] = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX;
        validator.effective_balance = max_effective_balance;
        validator.exit_epoch = c.FAR_FUTURE_EPOCH;
        validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
        try validators.pushValue(&validator);
        var balances = try state.balances();
        try balances.push(max_effective_balance);
        var inactivity_scores = try state.inner.get("inactivity_scores");
        try inactivity_scores.push(0);
        var previous_participation = try state.inner.get("previous_epoch_participation");
        try previous_participation.push(0);
        var current_participation = try state.inner.get("current_epoch_participation");
        try current_participation.push(0);
    }
    var pending_deposits = try state.pendingDeposits();
    try pending_deposits.pushValue(&deposit);
    try state.setDepositBalanceToConsume(pq_amount);
    try any_state.commit();

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(getConfig(active_config, .pq, 0), c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const epoch_cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = false });
    defer epoch_cache.deinit();
    // The reused cache is bound to this test's pool, so it must not outlive it.
    defer deinitReusedEpochTransitionCache();
    var cache = try EpochTransitionCache.init(allocator, std.testing.io, &config, epoch_cache, &any_state);
    defer cache.deinit();

    try processPendingDeposits(.pq, allocator, std.testing.io, &config, epoch_cache, state, &cache, null);

    var balances = try state.balances();
    var queued_deposits = try state.pendingDeposits();
    return .{
        .validators = try state.validatorsCount(),
        .balance = if (try balances.length() > 0) try balances.get(0) else null,
        .queued = try queued_deposits.length(),
    };
}

test "pq: no validator is created with BLS withdrawal credentials" {
    const outcome = try processPqDeposit(false, pqDeposit(false, c.BLS_WITHDRAWAL_PREFIX));
    try std.testing.expectEqual(PqOutcome{ .validators = 0, .balance = null, .queued = 0 }, outcome);
}

test "pq: no validator is created with BLS withdrawal credentials for a legacy deposit" {
    const outcome = try processPqDeposit(false, pqDeposit(true, c.BLS_WITHDRAWAL_PREFIX));
    try std.testing.expectEqual(PqOutcome{ .validators = 0, .balance = null, .queued = 0 }, outcome);
}

test "pq: a validator is created with execution withdrawal credentials" {
    const outcome = try processPqDeposit(false, pqDeposit(false, c.ETH1_ADDRESS_WITHDRAWAL_PREFIX));
    try std.testing.expectEqual(PqOutcome{ .validators = 1, .balance = pq_amount, .queued = 0 }, outcome);
}

test "pq: an existing validator is topped up with BLS withdrawal credentials" {
    const outcome = try processPqDeposit(true, pqDeposit(false, c.BLS_WITHDRAWAL_PREFIX));
    try std.testing.expectEqual(PqOutcome{ .validators = 1, .balance = max_effective_balance + pq_amount, .queued = 0 }, outcome);
}

const pq = @import("../utils/pq.zig");
const PendingDeposit = types.electra.PendingDeposit.Type;
// Its first 16 bytes are not zero, so a deposit for it is a legacy one.
const legacy_pubkey: [48]u8 = @splat(0xaa);

fn withdrawalCredentials(address: u8) [32]u8 {
    var credentials: [32]u8 = @splat(0);
    credentials[0] = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX;
    @memset(credentials[12..32], address);
    return credentials;
}

fn legacyDeposit(credentials: u8, amount: u64) PendingDeposit {
    var deposit = types.electra.PendingDeposit.default_value;
    deposit.pubkey = legacy_pubkey;
    deposit.withdrawal_credentials = withdrawalCredentials(credentials);
    deposit.amount = amount;
    return deposit;
}

/// The balance of each validator and the queue length after processing `deposits` at pq.
/// With `validator_credentials`, an active validator holds the key derived from `legacy_pubkey`.
const LegacyOutcome = struct { balances: [2]?u64, queued: usize };

fn processPqDeposits(validator_credentials: ?u8, deposits: []const PendingDeposit) !LegacyOutcome {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 400_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .pq, &ct.pq.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.pq);
    if (validator_credentials) |credentials| {
        var validators = try state.validators();
        var validator = ct.pq.Validator.default_value;
        validator.pubkey = pq.computeDepositPubkey(&legacy_pubkey);
        validator.withdrawal_credentials = withdrawalCredentials(credentials);
        validator.effective_balance = max_effective_balance;
        validator.exit_epoch = c.FAR_FUTURE_EPOCH;
        validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
        try validators.pushValue(&validator);
        var balances = try state.balances();
        try balances.push(max_effective_balance);
        var inactivity_scores = try state.inner.get("inactivity_scores");
        try inactivity_scores.push(0);
        var previous_participation = try state.inner.get("previous_epoch_participation");
        try previous_participation.push(0);
        var current_participation = try state.inner.get("current_epoch_participation");
        try current_participation.push(0);
    }
    var pending_deposits = try state.pendingDeposits();
    for (deposits) |*deposit| try pending_deposits.pushValue(deposit);
    try any_state.commit();

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(getConfig(active_config, .pq, 0), c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const epoch_cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = false });
    defer epoch_cache.deinit();
    // The reused cache is bound to this test's pool, so it must not outlive it.
    defer deinitReusedEpochTransitionCache();
    var cache = try EpochTransitionCache.init(allocator, std.testing.io, &config, epoch_cache, &any_state);
    defer cache.deinit();

    try processPendingDeposits(.pq, allocator, std.testing.io, &config, epoch_cache, state, &cache, null);

    var outcome: LegacyOutcome = .{ .balances = @splat(null), .queued = 0 };
    var balances = try state.balances();
    for (0..try balances.length()) |index| outcome.balances[index] = try balances.get(index);
    var queued_deposits = try state.pendingDeposits();
    outcome.queued = try queued_deposits.length();
    return outcome;
}

test "pq: a legacy deposit does not top up a validator with other withdrawal credentials" {
    const outcome = try processPqDeposits(0x77, &.{legacyDeposit(0x11, 1_000_000_000)});
    try std.testing.expectEqual(max_effective_balance, outcome.balances[0]);
    try std.testing.expectEqual(0, outcome.queued);
}

test "pq: a legacy deposit tops up a validator with the same withdrawal credentials" {
    const outcome = try processPqDeposits(0x11, &.{legacyDeposit(0x11, 1_000_000_000)});
    try std.testing.expectEqual(max_effective_balance + 1_000_000_000, outcome.balances[0]);
    try std.testing.expectEqual(0, outcome.queued);
}

test "pq: a legacy deposit consumes churn" {
    // Far above the churn limit of one epoch.
    const outcome = try processPqDeposits(0x11, &.{legacyDeposit(0x11, 10_000 * 1_000_000_000)});
    try std.testing.expectEqual(max_effective_balance, outcome.balances[0]);
    try std.testing.expectEqual(1, outcome.queued);
}

test "pq: a deposit after a legacy one that adds its validator is postponed" {
    // The first deposit adds a validator that exits at once, so the second one waits for it to be withdrawable.
    const outcome = try processPqDeposits(null, &.{ legacyDeposit(0x11, 1_000_000_000), legacyDeposit(0x11, 1_000_000_000) });
    try std.testing.expectEqual(1_000_000_000, outcome.balances[0]);
    try std.testing.expectEqual(null, outcome.balances[1]);
    try std.testing.expectEqual(1, outcome.queued);
}

test "pq: a legacy deposit with BLS withdrawal credentials does not postpone the next one" {
    // The first deposit adds no validator, so the second one adds it and is not postponed.
    var dropped = legacyDeposit(0x11, 1_000_000_000);
    dropped.withdrawal_credentials[0] = c.BLS_WITHDRAWAL_PREFIX;
    const outcome = try processPqDeposits(null, &.{ dropped, legacyDeposit(0x11, 1_000_000_000) });
    try std.testing.expectEqual(1_000_000_000, outcome.balances[0]);
    try std.testing.expectEqual(0, outcome.queued);
}
