const std = @import("std");
const c = @import("constants");
const unrealized_checkpoints = @import("unrealized_checkpoints.zig");

const TIMELY_TARGET = 1 << c.TIMELY_TARGET_FLAG_INDEX;

const TestSlashed = struct {
    slashed: []const u64,
    pub fn isSlashed(self: TestSlashed, index: u64) bool {
        return std.mem.indexOfScalar(u64, self.slashed, index) != null;
    }
};

test "sumCoreBalances weighs only the core, like epoch processing at Izar" {
    // Validators 0-3 are the core of both epochs, 4-5 the orbit (not passed in): their target votes must not count
    const increments = [_]u16{ 32, 32, 32, 32, 32, 32 };
    const target: u8 = TIMELY_TARGET;
    // previous epoch: core 0 and 1 voted target, orbit 4 and 5 too
    const previous_participation = [_]u8{ target, target, 0, 0, target, target };
    // current epoch: core 0, 1, 2 voted target, but 2 is slashed; orbit 4 and 5 voted
    const current_participation = [_]u8{ target, target, target, 0, target, target };
    const core = [_]u64{ 0, 1, 2, 3 };

    const balances = try unrealized_checkpoints.sumCoreBalances(&core, &core, &previous_participation, &current_participation, &increments, TestSlashed{ .slashed = &.{2} });
    try std.testing.expectEqual(@as(u64, 4 * 32), balances.current_core);
    try std.testing.expectEqual(@as(u64, 2 * 32), balances.previous_core_target);
    try std.testing.expectEqual(@as(u64, 2 * 32), balances.current_core_target);
    // 2/4 of the core is below 2/3, although 4/6 of the attesting set voted target in both epochs
    try std.testing.expect(balances.current_core_target * 3 < balances.current_core * 2);
}

test "sumCoreBalances is at least 1 and rejects an out of range index" {
    const increments = [_]u16{ 32, 32 };
    const participation = [_]u8{ 0, 0 };
    const empty = [_]u64{};
    const balances = try unrealized_checkpoints.sumCoreBalances(&empty, &empty, &participation, &participation, &increments, TestSlashed{ .slashed = &.{} });
    try std.testing.expectEqual(unrealized_checkpoints.CoreBalances{ .current_core = 1, .previous_core_target = 1, .current_core_target = 1 }, balances);

    const out_of_range = [_]u64{2};
    try std.testing.expectError(error.InvalidAttestingSetIndex, unrealized_checkpoints.sumCoreBalances(&empty, &out_of_range, &participation, &participation, &increments, TestSlashed{ .slashed = &.{} }));
}
