const std = @import("std");
const p = @import("proof");

pub const properties = .{
    p.property(
        "good",
        "Wrapping increment followed by decrement restores the original value.",
        "all u32",
        good,
    ),
    p.property(
        "bad",
        "Removing the first element leaves it in place.",
        "u32 array [0, 0xfffffffe], fixed signed and unsigned boundary values",
        bad,
    ),
    p.property(
        "contradiction",
        "No input reaches the assertion.",
        "u32 constrained to be both zero and nonzero",
        contradiction,
    ),
    p.property(
        "unreachable",
        "The input is zero.",
        "u32 constrained to zero, zero and nonzero outcomes required",
        missingCase,
    ),
    p.property(
        "trap",
        "Adding one produces zero without trapping.",
        "checked addition at maxInt(u32)",
        trap,
    ),
    p.property(
        "precondition",
        "Removing an element succeeds.",
        "one live item, removal at index 1",
        precondition,
    ),
    p.property(
        "unchecked",
        "Every input is checked for equality to zero.",
        "all u32, assertion only on the zero path",
        unchecked,
    ),
};

fn good() void {
    const x = p.symbol("x", u32);
    p.equal("wrapping inverse", x, (x +% 1) -% 1);
}

fn bad() void {
    const buffer = p.array("buffer", u32, 2);
    const high = p.symbol("high", u64);
    const signed = p.symbol("signed", i64);
    const negative = p.symbol("negative", i32);
    p.assume(buffer[0] == 0 and buffer[1] == 0xfffffffe);
    p.assume(high == std.math.maxInt(u64) and signed == std.math.minInt(i64) and negative == -2);
    var a = @import("bounded_array").BoundedArray(u32, 2){ .buffer = buffer, .count = 2 };
    a.orderedRemove(0);
    p.equal("intentionally unshifted", buffer[0], a.constSlice()[0]);
    p.equal("later success cannot mask earlier failure", 1, a.count);
}

fn contradiction() void {
    const x = p.symbol("x", u32);
    p.assume(x == 0);
    p.assume(x != 0);
    p.expect("unreachable assertion", false);
}

fn missingCase() enum { possible, impossible } {
    const x = p.symbol("x", u32);
    p.assume(x == 0);
    p.equal("zero", 0, x);
    return if (x == 0) .possible else .impossible;
}

fn trap() void {
    const x = p.symbol("x", u32);
    p.assume(x == std.math.maxInt(u32));
    p.equal("unreachable after overflow", 0, x + 1);
}

fn precondition() void {
    var a = @import("bounded_array").BoundedArray(u32, 1){ .buffer = .{1}, .count = 1 };
    a.orderedRemove(1);
    p.expect("unreachable after assert", false);
}

fn unchecked() void {
    const x = p.symbol("x", u32);
    if (x == 0) p.equal("zero", 0, x);
}
