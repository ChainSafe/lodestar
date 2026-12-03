//! Tests for `validator_status.zig`.

const std = @import("std");
const types = @import("consensus_types");
const constants = @import("constants");
const Validator = types.phase0.Validator;
const testing = std.testing;
const ValidatorStatus = @import("validator_status.zig").ValidatorStatus;
const getValidatorStatus = @import("validator_status.zig").getValidatorStatus;

fn makeValidator(
    activation_eligibility_epoch: u64,
    activation_epoch: u64,
    exit_epoch: u64,
    withdrawable_epoch: u64,
    slashed: bool,
    effective_balance: u64,
) Validator.Type {
    return .{
        .pubkey = @as([48]u8, @splat(0)),
        .withdrawal_credentials = @as([32]u8, @splat(0)),
        .effective_balance = effective_balance,
        .slashed = slashed,
        .activation_eligibility_epoch = activation_eligibility_epoch,
        .activation_epoch = activation_epoch,
        .exit_epoch = exit_epoch,
        .withdrawable_epoch = withdrawable_epoch,
    };
}

test "getValidatorStatus covers all lifecycle states" {
    const far = constants.FAR_FUTURE_EPOCH;
    const full_balance: u64 = 32_000_000_000;
    const cases = [_]struct {
        expected: ValidatorStatus,
        balance: u64,
        validator: Validator.Type,
    }{
        .{ .expected = .pending_initialized, .balance = full_balance, .validator = makeValidator(far, far, far, far, false, full_balance) },
        .{ .expected = .pending_queued, .balance = full_balance, .validator = makeValidator(50, far, far, far, false, full_balance) },
        .{ .expected = .active_ongoing, .balance = full_balance, .validator = makeValidator(10, 20, far, far, false, full_balance) },
        .{ .expected = .active_exiting, .balance = full_balance, .validator = makeValidator(10, 20, 200, 300, false, full_balance) },
        .{ .expected = .active_slashed, .balance = full_balance, .validator = makeValidator(10, 20, 200, 300, true, full_balance) },
        .{ .expected = .exited_unslashed, .balance = full_balance, .validator = makeValidator(10, 20, 80, 200, false, full_balance) },
        .{ .expected = .exited_slashed, .balance = full_balance, .validator = makeValidator(10, 20, 80, 200, true, full_balance) },
        // withdrawal_possible vs withdrawal_done is decided by balance, not effective_balance.
        .{ .expected = .withdrawal_possible, .balance = 1_000_000_000, .validator = makeValidator(10, 20, 80, 90, false, 0) },
        .{ .expected = .withdrawal_done, .balance = 0, .validator = makeValidator(10, 20, 80, 90, false, full_balance) },
    };

    for (cases) |tc| {
        try testing.expectEqual(tc.expected, getValidatorStatus(&tc.validator, tc.balance, 100));
    }
}

test "ValidatorStatus string conversion and category matching" {
    try testing.expectEqualStrings("active_ongoing", ValidatorStatus.active_ongoing.toString());
    try testing.expectEqualStrings("pending_initialized", ValidatorStatus.pending_initialized.toString());
    try testing.expectEqualStrings("withdrawal_done", ValidatorStatus.withdrawal_done.toString());

    try testing.expectEqual(ValidatorStatus.active_ongoing, ValidatorStatus.fromString("active_ongoing"));
    try testing.expectEqual(ValidatorStatus.exited_slashed, ValidatorStatus.fromString("exited_slashed"));
    try testing.expectEqual(@as(?ValidatorStatus, null), ValidatorStatus.fromString("invalid_status"));

    const category_cases = [_]struct {
        status: ValidatorStatus,
        category: []const u8,
        expected: bool,
    }{
        .{ .status = .pending_initialized, .category = "pending", .expected = true },
        .{ .status = .pending_queued, .category = "pending", .expected = true },
        .{ .status = .active_ongoing, .category = "pending", .expected = false },
        .{ .status = .active_ongoing, .category = "active", .expected = true },
        .{ .status = .active_exiting, .category = "active", .expected = true },
        .{ .status = .active_slashed, .category = "active", .expected = true },
        .{ .status = .exited_unslashed, .category = "active", .expected = false },
        .{ .status = .exited_unslashed, .category = "exited", .expected = true },
        .{ .status = .exited_slashed, .category = "exited", .expected = true },
        .{ .status = .withdrawal_possible, .category = "exited", .expected = false },
        .{ .status = .withdrawal_possible, .category = "withdrawal", .expected = true },
        .{ .status = .withdrawal_done, .category = "withdrawal", .expected = true },
        .{ .status = .active_ongoing, .category = "withdrawal", .expected = false },
        .{ .status = .active_ongoing, .category = "unknown_category", .expected = false },
    };

    for (category_cases) |tc| {
        try testing.expectEqual(tc.expected, tc.status.matchesCategory(tc.category));
    }
}
