//! CPU feature detection and engine selection for batched Keccak hashing.
//!
//! A row hashes up to `width` independent inputs at a time. An engine
//! schedules rows from widest to narrowest, with a minimum input count
//! for each row. For small batches, a narrower row can be faster.

const std = @import("std");
const builtin = @import("builtin");
const assert = std.debug.assert;
const x86 = @import("x86.zig");

/// A `_full` engine runs its widest row only for full batches.
pub const Engine = switch (builtin.cpu.arch) {
    .x86_64 => x86.Engine,
    .aarch64 => enum { sha3, sha3_full, scalar },
    else => enum { scalar },
};

/// A row and the fewest inputs it is run for.
pub const Stage = struct {
    /// A build of `sponge.zig` for a specific width and CPU feature set.
    row: type,
    /// Minimum number of inputs per pass. A value of `row.width` requires full passes.
    min_inputs: usize,
};

/// The engine's stages use rows from `keccak_rows` in build.zig.
/// Only execute the schedule if `supports(engine)` is true.
pub fn stages(comptime engine: Engine) []const Stage {
    return switch (builtin.cpu.arch) {
        // The AVX-512 and AVX2 thresholds were measured on Tiger Lake.
        // On Zen 1, one AVX2 pass took about as long as 3.7 scalar BMI2 hashes.
        .x86_64 => switch (engine) {
            .avx512 => &.{
                .{ .row = @import("keccak_avx512f_x8"), .min_inputs = 5 },
                .{ .row = @import("keccak_avx512vl_x4"), .min_inputs = 3 },
                .{ .row = @import("keccak_avx512vl_x2"), .min_inputs = 1 },
            },
            .avx2 => &.{
                .{ .row = @import("keccak_avx2_x4"), .min_inputs = 2 },
                .{ .row = @import("keccak_bmi_bmi2_x1"), .min_inputs = 1 },
            },
            .avx2_full => &.{
                .{ .row = @import("keccak_avx2_x4"), .min_inputs = 4 },
                .{ .row = @import("keccak_bmi_bmi2_x1"), .min_inputs = 1 },
            },
            .scalar => &.{.{ .row = @import("keccak_x1"), .min_inputs = 1 }},
        },
        .aarch64 => switch (engine) {
            .sha3 => &.{.{ .row = @import("keccak_sha3_x2"), .min_inputs = 1 }},
            .sha3_full => &.{
                .{ .row = @import("keccak_sha3_x2"), .min_inputs = 2 },
                .{ .row = @import("keccak_x1"), .min_inputs = 1 },
            },
            .scalar => &.{.{ .row = @import("keccak_x1"), .min_inputs = 1 }},
        },
        else => &.{.{ .row = @import("keccak_x1"), .min_inputs = 1 }},
    };
}

/// Each stage hashes groups of `width` inputs. A partial group with fewer
/// than `min_inputs` inputs is left for the next stage.
pub fn hashMany(
    comptime schedule: []const Stage,
    comptime delimiter: u8,
    comptime in_len: usize,
    comptime out_len: usize,
    inputs: []const [in_len]u8,
    outputs: [][out_len]u8,
) void {
    comptime assert(schedule[schedule.len - 1].min_inputs == 1);
    assert(inputs.len == outputs.len);
    var done: usize = 0;
    inline for (schedule) |stage| {
        comptime assert(stage.min_inputs >= 1 and stage.min_inputs <= stage.row.width);
        const left = inputs.len - done;
        const tail = left % stage.row.width;
        const take = if (tail < stage.min_inputs) left - tail else left;
        if (take != 0) {
            stage.row.hashMany(
                delimiter,
                in_len,
                out_len,
                inputs[done..][0..take],
                outputs[done..][0..take],
            );
            done += take;
        }
    }
    assert(done == inputs.len);
}

/// Whether the CPU and OS support all stages of this engine.
pub fn supports(engine: Engine) bool {
    if (engine == .scalar) return true;
    return switch (builtin.cpu.arch) {
        .x86_64 => x86.features().supports(engine),
        .aarch64 => supportsSha3(),
        else => true,
    };
}

/// The preferred engine among those the CPU and OS support.
pub fn preferredEngine() Engine {
    switch (builtin.cpu.arch) {
        .x86_64 => return x86.features().preferredEngine(),
        .aarch64 => {
            if (!supportsSha3()) return .scalar;
            // Chosen from published numbers: a 2-wide SHA3 pass is faster than one scalar hash on
            // Apple's cores and as slow as two on Cortex-X2 and A710 (Becker and Kannwischer, 2022).
            return if (builtin.os.tag.isDarwin()) .sha3 else .sha3_full;
        },
        else => return .scalar,
    }
}

const Sha3 = enum(u8) { unknown, absent, present };
var linux_sha3: std.atomic.Value(Sha3) = .init(.unknown);

fn supportsSha3() bool {
    // Zig's baseline for aarch64-macos is apple_m1, which includes SHA3.
    if (comptime builtin.cpu.has(.aarch64, .sha3)) return true;
    if (builtin.os.tag != .linux) return false;

    const cached = linux_sha3.load(.monotonic);
    if (cached != .unknown) return cached == .present;

    const getauxval = if (builtin.link_libc) std.c.getauxval else std.os.linux.getauxval;
    const hwcap = getauxval(std.elf.AT.HWCAP);
    const detected: Sha3 = if (hwcap & std.os.linux.HWCAP.SHA3 != 0) .present else .absent;
    const result = linux_sha3.cmpxchgStrong(.unknown, detected, .monotonic, .monotonic) orelse detected;
    return result == .present;
}

test {
    _ = x86;
    _ = @import("engines_test.zig");
}
