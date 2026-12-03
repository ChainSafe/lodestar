//! Tests for `validator.zig`.

const std = @import("std");
const types = @import("consensus_types");
const preset = @import("preset").preset;
const Validator = types.phase0.Validator;
const Epoch = types.primitive.Epoch.Type;
const WithdrawalCredentials = types.primitive.Root.Type;
const validator_mod = @import("validator.zig");
const getActivationChurnLimit = validator_mod.getActivationChurnLimit;
const getBalanceChurnLimit = validator_mod.getBalanceChurnLimit;
const getChurnLimit = validator_mod.getChurnLimit;
const getMaxEffectiveBalance = validator_mod.getMaxEffectiveBalance;
const isActiveValidator = validator_mod.isActiveValidator;
const isSlashableValidator = validator_mod.isSlashableValidator;

test "isActiveValidator and isSlashableValidator" {
    var v: Validator.Type = std.mem.zeroes(Validator.Type);
    v.activation_epoch = 5;
    v.exit_epoch = 10;
    v.withdrawable_epoch = 20;

    for ([_]struct { epoch: Epoch, active: bool, slashable: bool }{
        .{ .epoch = 4, .active = false, .slashable = false },
        .{ .epoch = 5, .active = true, .slashable = true },
        .{ .epoch = 7, .active = true, .slashable = true },
        .{ .epoch = 9, .active = true, .slashable = true },
        .{ .epoch = 10, .active = false, .slashable = true },
        .{ .epoch = 19, .active = false, .slashable = true },
        .{ .epoch = 20, .active = false, .slashable = false },
        .{ .epoch = 25, .active = false, .slashable = false },
    }) |tc| {
        try std.testing.expectEqual(tc.active, isActiveValidator(&v, tc.epoch));
        try std.testing.expectEqual(tc.slashable, isSlashableValidator(&v, tc.epoch));
    }

    v.exit_epoch = std.math.maxInt(Epoch);
    try std.testing.expect(isActiveValidator(&v, 100));

    v.slashed = true;
    try std.testing.expect(!isSlashableValidator(&v, 10));
}

test "churn limits and max effective balance" {
    const config = &@import("config").mainnet.config;

    try std.testing.expectEqual(config.chain.MIN_PER_EPOCH_CHURN_LIMIT, getChurnLimit(config, 10));
    try std.testing.expectEqual(100, getChurnLimit(config, config.chain.CHURN_LIMIT_QUOTIENT * 100));

    const churn = getChurnLimit(config, 1_000_000);
    try std.testing.expectEqual(churn, getActivationChurnLimit(config, .capella, 1_000_000));
    try std.testing.expectEqual(@min(config.chain.MAX_PER_EPOCH_ACTIVATION_CHURN_LIMIT, churn), getActivationChurnLimit(config, .deneb, 1_000_000));

    const expected_raw: u64 = (10_000_000 / 65536) * preset.EFFECTIVE_BALANCE_INCREMENT;
    try std.testing.expectEqual(
        expected_raw - (expected_raw % preset.EFFECTIVE_BALANCE_INCREMENT),
        getBalanceChurnLimit(10_000_000, 65536, 128_000_000_000),
    );
    const min_churn: u64 = 128_000_000_000;
    try std.testing.expectEqual(
        min_churn - (min_churn % preset.EFFECTIVE_BALANCE_INCREMENT),
        getBalanceChurnLimit(100, 65536, min_churn),
    );

    const cred_cases = [_]struct { prefix: u8, expected: u64 }{
        .{ .prefix = 0x00, .expected = preset.MIN_ACTIVATION_BALANCE },
        .{ .prefix = 0x01, .expected = preset.MIN_ACTIVATION_BALANCE },
        .{ .prefix = 0x02, .expected = preset.MAX_EFFECTIVE_BALANCE_ELECTRA },
    };
    for (cred_cases) |tc| {
        const creds: WithdrawalCredentials = [_]u8{tc.prefix} ++ @as([31]u8, @splat(0));
        try std.testing.expectEqual(tc.expected, getMaxEffectiveBalance(&creds));
    }
}
