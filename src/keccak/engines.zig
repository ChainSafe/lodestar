//! CPU feature detection and engine selection for batched Keccak hashing.
//!
//! A row hashes up to `width` independent inputs at a time. An engine
//! schedules rows from widest to narrowest, with a minimum input count
//! for each row. For small batches, a narrower row can be faster.

const std = @import("std");
const builtin = @import("builtin");
const assert = std.debug.assert;

/// A `_full` engine runs its widest row only for full batches.
pub const Engine = switch (builtin.cpu.arch) {
    .x86_64 => enum { avx512, avx2, avx2_full, scalar },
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
    switch (builtin.cpu.arch) {
        .x86_64 => {
            if (engine == .scalar) return true;
            if (cpuid(0, 0).eax < 7) return false;
            const leaf1 = cpuid(1, 0);
            const os_uses_xsave = leaf1.ecx >> 27 & 1 == 1;
            const has_avx = leaf1.ecx >> 28 & 1 == 1;
            if (!os_uses_xsave or !has_avx) return false;
            const saved = xcr0();
            const saves_xmm_and_ymm = saved & 0b0000_0110 == 0b0000_0110;
            const saves_masks_and_zmm = saved & 0b1110_0000 == 0b1110_0000;
            if (!saves_xmm_and_ymm) return false;
            const leaf7 = cpuid(7, 0);
            const has_bmi1 = leaf7.ebx >> 3 & 1 == 1;
            const has_avx2 = leaf7.ebx >> 5 & 1 == 1;
            const has_bmi2 = leaf7.ebx >> 8 & 1 == 1;
            const has_avx512f = leaf7.ebx >> 16 & 1 == 1;
            const has_avx512vl = leaf7.ebx >> 31 & 1 == 1;
            return switch (engine) {
                .avx512 => saves_masks_and_zmm and has_avx512f and has_avx512vl,
                .avx2, .avx2_full => has_avx2 and has_bmi1 and has_bmi2,
                .scalar => unreachable,
            };
        },
        .aarch64 => {
            if (engine == .scalar) return true;
            // zig 0.17.1 uses apple_m1 as its baseline cpu for aarch64-macos, which includes .sha3
            if (comptime builtin.cpu.has(.aarch64, .sha3)) return true;
            if (builtin.os.tag != .linux) return false;
            const getauxval = if (builtin.link_libc) std.c.getauxval else std.os.linux.getauxval;
            return getauxval(std.elf.AT.HWCAP) & std.os.linux.HWCAP.SHA3 != 0;
        },
        else => return true,
    }
}

/// The preferred engine among those the CPU and OS support.
pub fn preferredEngine() Engine {
    switch (builtin.cpu.arch) {
        .x86_64 => {
            if (supports(.avx512)) return .avx512;
            if (!supports(.avx2)) return .scalar;
            // AMD's CPUID leaf 0x8000_001A reports the floating-point execution width.
            // CPUs with FP128 but without FP256 execute 256-bit operations in two halves.
            // On these CPUs, AVX2 is faster than BMI2 only for full batches.
            if (cpuid(0x8000_0000, 0).eax < 0x8000_001a) return .avx2;
            const widths = cpuid(0x8000_001a, 0).eax;
            const has_full_128 = widths & 1 == 1;
            const has_full_256 = widths >> 2 & 1 == 1;
            return if (has_full_128 and !has_full_256) .avx2_full else .avx2;
        },
        .aarch64 => {
            if (!supports(.sha3)) return .scalar;
            // Chosen from published numbers: a 2-wide SHA3 pass is faster than one scalar hash on
            // Apple's cores and as slow as two on Cortex-X2 and A710 (Becker and Kannwischer, 2022).
            return if (builtin.os.tag.isDarwin()) .sha3 else .sha3_full;
        },
        else => return .scalar,
    }
}

const CpuidLeaf = struct { eax: u32, ebx: u32, ecx: u32, edx: u32 };

fn cpuid(leaf: u32, subleaf: u32) CpuidLeaf {
    var eax: u32 = undefined;
    var ebx: u32 = undefined;
    var ecx: u32 = undefined;
    var edx: u32 = undefined;
    asm volatile ("cpuid"
        : [_] "={eax}" (eax),
          [_] "={ebx}" (ebx),
          [_] "={ecx}" (ecx),
          [_] "={edx}" (edx),
        : [_] "{eax}" (leaf),
          [_] "{ecx}" (subleaf),
    );
    return .{ .eax = eax, .ebx = ebx, .ecx = ecx, .edx = edx };
}

fn xcr0() u32 {
    return asm volatile (
        \\ xor %%ecx, %%ecx
        \\ xgetbv
        : [_] "={eax}" (-> u32),
        :
        : .{ .edx = true, .ecx = true });
}

test {
    _ = @import("engines_test.zig");
}
