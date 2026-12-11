const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const c = @import("constants");
const preset = @import("preset").preset;
const HezeTestState = @import("../test_utils/root.zig").HezeTestState;
const switchToCompoundingValidator = @import("electra.zig").switchToCompoundingValidator;

test "Heze switch to compounding writes the default sweep threshold" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
    defer pool.deinit();
    var fixture: HezeTestState = undefined;
    try fixture.init(allocator, &pool, 0, &.{
        .{ .prefix = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX, .threshold_increments = 0x1234, .balance = 40 * preset.EFFECTIVE_BALANCE_INCREMENT },
    });
    defer fixture.deinit();
    const before = try fixture.credentials(0);

    try switchToCompoundingValidator(.heze, fixture.state(), 0);

    const after = try fixture.credentials(0);
    try std.testing.expectEqual(c.COMPOUNDING_WITHDRAWAL_PREFIX, after[0]);
    try std.testing.expectEqual(@as(u16, 2048), std.mem.readInt(u16, after[1..3], .little));
    try std.testing.expectEqualSlices(u8, before[3..], after[3..]);

    // The queued excess carries the rewritten credentials
    var pending_deposits = try fixture.state().pendingDeposits();
    try std.testing.expectEqual(@as(usize, 1), try pending_deposits.length());
    var deposit = try pending_deposits.get(0);
    try std.testing.expectEqualSlices(u8, &after, try deposit.getFieldRoot("withdrawal_credentials"));
}
