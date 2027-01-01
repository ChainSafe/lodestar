const std = @import("std");
const p = @import("proof");
const preset = @import("preset").preset;
const gloas = @import("state_transition").gloas;
const withdrawnSoFar = @import("state_transition").withdrawals.withdrawnSoFar;
const Withdrawal = @import("consensus_types").capella.Withdrawal.Type;

const prefix = "state_transition.gloas.";
pub const properties = .{
    p.property(
        prefix ++ "isBidCovered",
        "A bid is covered exactly when the balance pays for the bid, pending withdrawals and the minimum deposit.",
        "all u64 balances, pending withdrawals and bids, including overflowing costs",
        isBidCovered,
    ),
    p.property(
        prefix ++ "withdrawals",
        "Builder and validator withdrawals stay separate and each total is exact or reports overflow.",
        "two raw 40-bit indices, two interleaved withdrawals per account, all u64 amounts",
        withdrawals,
    ),
};

fn isBidCovered() enum { reserve_overflow, total_overflow, short, exact, surplus } {
    const balance = p.symbol("balance", u64);
    const pending = p.symbol("pending", u64);
    const amount = p.symbol("bid", u64);
    const reserve = @as(u128, pending) + preset.MIN_DEPOSIT_AMOUNT;
    const required = reserve + amount;
    p.equal("covers deposit, pending and bid", balance >= required, gloas.isBidCovered(balance, pending, amount));
    if (reserve > std.math.maxInt(u64)) return .reserve_overflow;
    if (required > std.math.maxInt(u64)) return .total_overflow;
    if (balance < required) return .short;
    return if (balance == required) .exact else .surplus;
}

fn withdrawals() enum { same_index, distinct, builder_overflow, validator_overflow, both_overflow } {
    const builder = p.symbol("builder", u64);
    const validator = p.symbol("validator", u64);
    const amounts = p.array("amounts", u64, 4);
    p.assume(builder < 1 << 40 and validator < 1 << 40);

    const encoded = gloas.convertBuilderIndexToValidatorIndex(builder);
    p.equal("builder wire index", builder + (1 << 40), encoded);
    p.expect("validator untagged", !gloas.isBuilderIndex(validator));
    p.expect("builder tagged", gloas.isBuilderIndex(encoded));
    p.equal("builder index", builder, gloas.convertValidatorIndexToBuilderIndex(encoded));
    p.expect("disjoint accounts", encoded != validator);

    const entries = [_]Withdrawal{
        .{ .index = 0, .validator_index = encoded, .address = @splat(0), .amount = amounts[0] },
        .{ .index = 1, .validator_index = validator, .address = @splat(0), .amount = amounts[1] },
        .{ .index = 2, .validator_index = encoded, .address = @splat(0), .amount = amounts[2] },
        .{ .index = 3, .validator_index = validator, .address = @splat(0), .amount = amounts[3] },
    };
    const builders = @as(u128, amounts[0]) + amounts[2];
    const validators = @as(u128, amounts[1]) + amounts[3];
    expectTotal("builder", builders, withdrawnSoFar(&entries, encoded));
    expectTotal("validator", validators, withdrawnSoFar(&entries, validator));
    if (builders > std.math.maxInt(u64)) {
        return if (validators > std.math.maxInt(u64)) .both_overflow else .builder_overflow;
    }
    if (validators > std.math.maxInt(u64)) return .validator_overflow;
    return if (builder == validator) .same_index else .distinct;
}

fn expectTotal(comptime account: []const u8, expected: u128, result: error{Overflow}!u64) void {
    if (result) |amount| {
        p.equal(account ++ " total", expected, amount);
    } else |err| {
        p.equal(account ++ " error", error.Overflow, err);
        p.expect(account ++ " sum exceeds u64", expected > std.math.maxInt(u64));
    }
}
