const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const config_module = @import("config");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const WithdrawalsResult = @import("process_withdrawals.zig").WithdrawalsResult;
const getExpectedWithdrawals = @import("process_withdrawals_gloas.zig").getExpectedWithdrawals;

fn executionCredentials(address_byte: u8) [32]u8 {
    return [_]u8{c.ETH1_ADDRESS_WITHDRAWAL_PREFIX} ++ @as([11]u8, @splat(0)) ++ @as([20]u8, @splat(address_byte));
}

test "Gloas validator sweep wraps past the last validator and reads writes from earlier block steps" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var any_state = try AnyBeaconState.fromValue(allocator, &pool, .gloas, &ct.gloas.BeaconState.default_value);
    defer any_state.deinit();
    const state = any_state.castToFork(.gloas);

    const validator_count = 6;
    const sweep_start = validator_count - 2;
    var validators = try state.validators();
    var balances = try state.balances();
    for (0..validator_count) |i| {
        var validator = ct.phase0.Validator.default_value;
        if (i == sweep_start) validator.withdrawal_credentials = executionCredentials(5);
        try validators.pushValue(&validator);
        try balances.push(if (i == sweep_start) 5 else 0);
    }
    try state.setNextWithdrawalValidatorIndex(sweep_start);
    try state.commit();

    const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
    var config = config_module.BeaconConfig.init(active_config, c.ZERO_HASH);
    var pubkeys = PubkeyCache.init(allocator, std.testing.io);
    defer pubkeys.deinit();
    const cache = try EpochCache.createFromState(allocator, std.testing.io, &any_state, .{ .config = &config, .pubkey_cache = &pubkeys }, .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true });
    defer cache.deinit();

    // Left uncommitted, as earlier block steps may leave both lists dirty.
    var first = try validators.get(0);
    try first.setValue("withdrawal_credentials", &executionCredentials(1));
    try balances.set(0, 7);

    var withdrawals_buf: [preset.MAX_WITHDRAWALS_PER_PAYLOAD]ct.capella.Withdrawal.Type = undefined;
    var result = WithdrawalsResult{ .withdrawals = ct.capella.Withdrawals.Type.initBuffer(&withdrawals_buf) };
    try getExpectedWithdrawals(.gloas, cache, state, &result, null);

    try std.testing.expectEqual(validator_count, result.sampled_validators);
    const items = result.withdrawals.items;
    try std.testing.expectEqual(@as(usize, 2), items.len);
    try std.testing.expectEqual(@as(u64, sweep_start), items[0].validator_index);
    try std.testing.expectEqual(@as(u64, 5), items[0].amount);
    try std.testing.expectEqual(@as([20]u8, @splat(5)), items[0].address);
    try std.testing.expectEqual(@as(u64, 0), items[1].validator_index);
    try std.testing.expectEqual(@as(u64, 7), items[1].amount);
    try std.testing.expectEqual(@as([20]u8, @splat(1)), items[1].address);
}
