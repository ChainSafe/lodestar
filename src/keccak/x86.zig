const std = @import("std");

pub const Engine = enum { avx512, avx2, avx2_full, scalar };

var native: Detector = .{};

pub fn features() Features {
    return native.get(Native);
}

const Features = packed struct(u8) {
    avx2: bool = false,
    avx512: bool = false,
    prefer_full_batches: bool = false,
    pending: bool = false,
    _: u4 = 0,

    pub fn supports(self: Features, engine: Engine) bool {
        return switch (engine) {
            .avx512 => self.avx512,
            .avx2, .avx2_full => self.avx2,
            .scalar => true,
        };
    }

    pub fn preferredEngine(self: Features) Engine {
        if (self.avx512) return .avx512;
        if (!self.avx2) return .scalar;
        return if (self.prefer_full_batches) .avx2_full else .avx2;
    }
};

pub const Detector = struct {
    cached: std.atomic.Value(Features) = .init(.{ .pending = true }),

    pub fn get(self: *Detector, cpu: anytype) Features {
        const current = self.cached.load(.monotonic);
        if (!current.pending) return current;

        // Concurrent sysctl calls can disagree. Every caller must use the first published result.
        const detected = detect(cpu);
        return self.cached.cmpxchgStrong(current, detected, .monotonic, .monotonic) orelse detected;
    }
};

fn detect(cpu: anytype) Features {
    if (cpu.cpuid(0).eax < 7) return .{};
    const ecx = cpu.cpuid(1).ecx;
    const os_uses_xsave = ecx >> 27 & 1 == 1;
    const has_avx = ecx >> 28 & 1 == 1;
    if (!os_uses_xsave or !has_avx) return .{};

    const saved = cpu.xcr0();
    if (saved & 0x06 != 0x06) return .{};

    const ebx = cpu.cpuid(7).ebx;
    const has_bmi1 = ebx >> 3 & 1 == 1;
    const has_avx2 = ebx >> 5 & 1 == 1;
    const has_bmi2 = ebx >> 8 & 1 == 1;
    const has_avx512f = ebx >> 16 & 1 == 1;
    const has_avx512vl = ebx >> 31 & 1 == 1;
    // Zig also enables AVX2 when compiling the AVX-512 rows.
    if (!has_avx2) return .{};

    var result: Features = .{ .avx2 = has_bmi1 and has_bmi2 };
    if (has_avx512f and has_avx512vl) {
        // macOS enables AVX-512 state per thread on first use, so XCR0 can still show only XMM and YMM.
        result.avx512 = if (cpu.os == .macos)
            cpu.sysctl("hw.optional.avx512f") == 1
        else
            saved & 0xe0 == 0xe0;
    }
    if (result.avx512 or !result.avx2) return result;

    // AMD CPUs with FP128 but without FP256 execute 256-bit operations in two halves.
    if (cpu.cpuid(0x8000_0000).eax >= 0x8000_001a) {
        const widths = cpu.cpuid(0x8000_001a).eax;
        const fp128 = widths & 1 == 1;
        const fp256 = widths >> 2 & 1 == 1;
        result.prefer_full_batches = fp128 and !fp256;
    }
    return result;
}

pub const Leaf = struct { eax: u32 = 0, ebx: u32 = 0, ecx: u32 = 0 };

const Native = struct {
    const os = @import("builtin").os.tag;

    fn cpuid(leaf: u32) Leaf {
        var eax: u32 = undefined;
        var ebx: u32 = undefined;
        var ecx: u32 = undefined;
        asm volatile ("cpuid"
            : [_] "={eax}" (eax),
              [_] "={ebx}" (ebx),
              [_] "={ecx}" (ecx),
            : [_] "{eax}" (leaf),
              [_] "{ecx}" (@as(u32, 0)),
            : .{ .edx = true });
        return .{ .eax = eax, .ebx = ebx, .ecx = ecx };
    }

    fn xcr0() u32 {
        return asm volatile ("xgetbv"
            : [_] "={eax}" (-> u32),
            : [_] "{ecx}" (@as(u32, 0)),
            : .{ .edx = true });
    }

    fn sysctl(name: [:0]const u8) ?c_int {
        var enabled: c_int = 0;
        var len: usize = @sizeOf(c_int);
        if (std.c.sysctlbyname(name, &enabled, &len, null, 0) != 0 or len != @sizeOf(c_int)) return null;
        return enabled;
    }
};

test {
    _ = @import("x86_test.zig");
}
