const std = @import("std");
const builtin = @import("builtin");
const symbolic = builtin.cpu.arch == .wasm32;

const owi = struct {
    extern "owi" fn i32_symbol() u32;
    extern "owi" fn i64_symbol() u64;
    extern "owi" fn assume(bool) void;
    extern "owi" fn assert(bool) void;
    extern "owi" fn open_scope_null_terminated([*:0]const u8) void;
    extern "owi" fn close_scope() void;
};

pub var inputs: []const [:0]const u8 = &.{};
var checked = false;
// A probe needs one path satisfying all checks. Collect the disjunction of
// failures without branching on each one. Verification and replay fail fast.
var probe_failures: ?u32 = null;

/// Owi scopes preserve input names and declared signedness in the JSON model.
pub fn symbol(comptime name: []const u8, comptime T: type) T {
    const scope = name ++ ":" ++ @typeName(T);
    if (T != u32 and T != i32 and T != u64 and T != i64) @compileError("expected u32, i32, u64 or i64");
    if (symbolic) {
        owi.open_scope_null_terminated(scope);
        defer owi.close_scope();
        return @bitCast(if (@bitSizeOf(T) == 32) owi.i32_symbol() else owi.i64_symbol());
    }
    const prefix = scope ++ "=";
    if (inputs.len == 0 or !std.mem.startsWith(u8, inputs[0], prefix)) reject("expected " ++ scope);
    const value = std.fmt.parseInt(T, inputs[0][prefix.len..], 10) catch reject("invalid " ++ scope);
    inputs = inputs[1..];
    return value;
}

pub fn array(comptime name: []const u8, comptime T: type, comptime n: usize) [n]T {
    var items: [n]T = undefined;
    inline for (&items, 0..) |*item, i| {
        item.* = symbol(std.fmt.comptimePrint("{s}[{d}]", .{ name, i }), T);
    }
    return items;
}

pub fn assume(condition: bool) void {
    if (symbolic) owi.assume(condition) else if (!condition) reject("assumption violated");
}

pub fn equal(comptime label: []const u8, expected: anytype, actual: anytype) void {
    checked = true;
    if (symbolic) {
        if (probe_failures) |*failures| {
            failures.* |= @intFromBool(expected != actual);
            return;
        }
    }
    if (expected != actual) {
        if (symbolic) return markIf("failed:" ++ label, true);
        if (inputs.len != 0) reject("unused inputs");
        std.debug.print("failed:{s}\nexpected {any}, got {any}\n", .{ label, expected, actual });
        std.process.exit(1);
    }
}

pub fn expect(comptime label: []const u8, condition: bool) void {
    equal(label, true, condition);
}

fn reject(comptime reason: []const u8) noreturn {
    std.debug.print("invalid replay: {s}\n", .{reason});
    std.process.exit(2);
}

// An empty scope identifies the exact failed assertion or reachability probe in the model.
fn markIf(comptime label: [:0]const u8, condition: bool) void {
    owi.open_scope_null_terminated(label);
    owi.close_scope();
    owi.assert(!condition);
}

/// State the guarantee in claim and its bounds and assumptions in domain.
/// The check returns void or an enum. Every enum tag requires an independent reachability witness.
pub fn property(
    comptime name: []const u8,
    comptime claim: []const u8,
    comptime domain: []const u8,
    comptime check: anytype,
) type {
    return struct {
        const Result = @typeInfo(@TypeOf(check)).@"fn".return_type.?;
        const cases = if (Result == void) &.{"done"} else @typeInfo(Result).@"enum".field_names;
        pub const info = .{ .name = name, .claim = claim, .domain = domain, .cases = cases };

        pub fn run() Result {
            checked = false;
            const result = check();
            expect("no assertion executed", checked);
            return result;
        }

        fn verify() callconv(.c) void {
            probe_failures = null;
            _ = run();
        }

        pub fn exportWasm() void {
            // Prefix exports to avoid linking a wrapper back to itself when a Zig symbol has the same name.
            @export(&verify, .{ .name = "check:" ++ name });
            inline for (cases) |case| {
                const Probe = struct {
                    fn reach() callconv(.c) void {
                        probe_failures = 0;
                        const result = run();
                        if (Result == void or result == @field(Result, case)) {
                            markIf("reached:" ++ case, probe_failures.? == 0);
                        }
                    }
                };
                @export(&Probe.reach, .{ .name = "reach:" ++ name ++ ":" ++ case });
            }
        }
    };
}
