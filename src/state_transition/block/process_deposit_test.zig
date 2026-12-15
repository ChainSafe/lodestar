const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const c = @import("constants");
const preset = @import("preset").preset;
const heze_state = @import("../test_utils/heze_state.zig");
const HezeTestState = heze_state.HezeTestState;
const addValidatorToRegistry = @import("process_deposit.zig").addValidatorToRegistry;

const eth = preset.EFFECTIVE_BALANCE_INCREMENT;

test "Heze writes an in-range sweep threshold for new compounding validators and caps their effective balance" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var fixture: HezeTestState = undefined;
    try fixture.init(allocator, &pool, 0, &.{});
    defer fixture.deinit();

    const cases = [_]struct { spec: heze_state.ValidatorSpec, stored_increments: u16, effective_balance: u64 }{
        .{ .spec = .{ .threshold_increments = 0 }, .stored_increments = 2048, .effective_balance = 100 * eth },
        .{ .spec = .{ .threshold_increments = 40 }, .stored_increments = 40, .effective_balance = 40 * eth },
        .{ .spec = .{ .threshold_increments = 3000 }, .stored_increments = 3000, .effective_balance = 100 * eth },
        .{ .spec = .{ .threshold_increments = 9000 }, .stored_increments = 2048, .effective_balance = 100 * eth },
        .{ .spec = .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, .threshold_increments = 40 }, .stored_increments = 40, .effective_balance = 32 * eth },
    };
    for (cases, 0..) |case, i| {
        const pubkey = try heze_state.interopPubkey(i);
        const deposit_credentials = heze_state.withdrawalCredentials(case.spec);
        try addValidatorToRegistry(.heze, std.testing.io, fixture.epoch_cache, fixture.state(), &pubkey, &deposit_credentials, 100 * eth + 1, null);

        var validators = try fixture.state().validators();
        var validator = try validators.get(i);
        const stored = (try validator.getFieldRoot("withdrawal_credentials")).*;
        try std.testing.expectEqual(case.stored_increments, std.mem.readInt(u16, stored[1..3], .little));
        try std.testing.expectEqualSlices(u8, deposit_credentials[3..], stored[3..]);
        try std.testing.expectEqual(case.effective_balance, try validator.get("effective_balance"));
    }
}
