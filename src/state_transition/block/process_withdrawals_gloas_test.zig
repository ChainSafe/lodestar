const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const HezeTestState = @import("../test_utils/root.zig").HezeTestState;
const WithdrawalsResult = @import("process_withdrawals.zig").WithdrawalsResult;
const getExpectedWithdrawals = @import("process_withdrawals_gloas.zig").getExpectedWithdrawals;

const eth = preset.EFFECTIVE_BALANCE_INCREMENT;

test "Heze sweeps balances above the sweep threshold" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var fixture: HezeTestState = undefined;
    try fixture.init(allocator, &pool, 0, &.{
        .{ .threshold_increments = 40, .effective_balance = 40 * eth, .balance = 45 * eth },
        // An effective balance above the threshold is still swept
        .{ .threshold_increments = 40, .effective_balance = 41 * eth, .balance = 45 * eth },
        .{ .threshold_increments = 40, .effective_balance = 39 * eth, .balance = 45 * eth },
        .{ .threshold_increments = 0, .effective_balance = 32 * eth, .balance = 45 * eth },
        .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, .effective_balance = 32 * eth, .balance = 33 * eth },
    });
    defer fixture.deinit();

    var buf: [preset.MAX_WITHDRAWALS_PER_PAYLOAD]ct.capella.Withdrawal.Type = undefined;
    var result = WithdrawalsResult{ .withdrawals = .initBuffer(&buf) };
    try getExpectedWithdrawals(.heze, fixture.epoch_cache, fixture.state(), &result, null);

    const expected = [_]struct { validator_index: u64, amount: u64 }{
        .{ .validator_index = 0, .amount = 5 * eth },
        .{ .validator_index = 1, .amount = 5 * eth },
        .{ .validator_index = 4, .amount = 1 * eth },
    };
    try std.testing.expectEqual(expected.len, result.withdrawals.items.len);
    for (expected, result.withdrawals.items) |want, got| {
        try std.testing.expectEqual(want.validator_index, got.validator_index);
        try std.testing.expectEqual(want.amount, got.amount);
    }
}
