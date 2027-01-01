const std = @import("std");
const testing = std.testing;
const x86 = @import("x86.zig");

const Gate = struct {
    entered: std.Io.Event = .unset,
    release: std.Io.Event = .unset,
};

const Cpu = struct {
    os: std.Target.Os.Tag = .linux,
    max_leaf: u32 = 7,
    leaf1_ecx: u32 = 0x1800_0000,
    leaf7_ebx: u32 = 0x8001_0128,
    saved: u32 = 0xe7,
    widths: ?u32 = null,
    macos_avx512: ?bool = null,
    reads: usize = 0,
    xgetbv_calls: usize = 0,
    sysctl_calls: usize = 0,
    gate: ?*Gate = null,

    pub fn cpuid(self: *Cpu, leaf: u32) x86.Leaf {
        self.reads += 1;
        return switch (leaf) {
            0 => .{ .eax = self.max_leaf },
            1 => .{ .ecx = self.leaf1_ecx },
            7 => if (self.max_leaf >= 7) .{ .ebx = self.leaf7_ebx } else @panic("leaf 7 unavailable"),
            0x8000_0000 => .{ .eax = if (self.widths != null) 0x8000_001a else 0x8000_0019 },
            0x8000_001a => .{ .eax = self.widths orelse @panic("widths unavailable") },
            else => @panic("unexpected CPUID leaf"),
        };
    }

    pub fn xcr0(self: *Cpu) u32 {
        self.xgetbv_calls += 1;
        return self.saved;
    }

    pub fn sysctl(self: *Cpu, name: [:0]const u8) ?c_int {
        self.sysctl_calls += 1;
        if (!std.mem.eql(u8, name, "hw.optional.avx512f")) @panic("unexpected sysctl");
        if (self.gate) |gate| {
            gate.entered.set(testing.io);
            gate.release.waitUncancelable(testing.io);
        }
        return @intFromBool(self.macos_avx512 orelse return null);
    }

    fn preferred(self: *Cpu) x86.Engine {
        var detector: x86.Detector = .{};
        return detector.get(self).preferredEngine();
    }
};

test "XGETBV requires OSXSAVE and AVX" {
    var old: Cpu = .{ .max_leaf = 6 };
    try testing.expectEqual(.scalar, old.preferred());
    try testing.expectEqual(0, old.xgetbv_calls);
    for ([_]u5{ 27, 28 }) |bit| {
        errdefer std.debug.print("missing CPUID.1:ECX bit {d}\n", .{bit});
        var cpu: Cpu = .{};
        cpu.leaf1_ecx &= ~(@as(u32, 1) << bit);
        try testing.expectEqual(.scalar, cpu.preferred());
        try testing.expectEqual(0, cpu.xgetbv_calls);
    }
}

test "AVX needs XMM and YMM state and AVX-512 also needs masks and ZMM state" {
    var cpu: Cpu = .{};
    try testing.expectEqual(.avx512, cpu.preferred());
    for ([_]u5{ 1, 2, 5, 6, 7 }) |bit| {
        errdefer std.debug.print("missing XCR0 bit {d}\n", .{bit});
        cpu.saved = 0xe7 & ~(@as(u32, 1) << bit);
        const expected: x86.Engine = if (bit <= 2) .scalar else .avx2;
        try testing.expectEqual(expected, cpu.preferred());
    }
}

test "the AVX2 schedule requires AVX2, BMI1 and BMI2" {
    for ([_]u5{ 3, 5, 8 }) |bit| {
        errdefer std.debug.print("missing CPUID.7:EBX bit {d}\n", .{bit});
        var cpu: Cpu = .{ .leaf7_ebx = 0x128 & ~(@as(u32, 1) << bit) };
        try testing.expectEqual(.scalar, cpu.preferred());
    }
}

test "the AVX-512 schedule requires AVX2, AVX-512F and AVX-512VL" {
    for ([_]std.Target.Os.Tag{ .linux, .macos }) |os| {
        for ([_]u5{ 5, 16, 31 }) |bit| {
            errdefer std.debug.print("{s} missing CPUID.7:EBX bit {d}\n", .{ @tagName(os), bit });
            var cpu: Cpu = .{ .os = os, .macos_avx512 = true };
            cpu.leaf7_ebx &= ~(@as(u32, 1) << bit);
            const expected: x86.Engine = if (bit == 5) .scalar else .avx2;
            try testing.expectEqual(expected, cpu.preferred());
        }
    }
}

test "only the AVX2 schedule needs the scalar BMI row" {
    for ([_]u5{ 3, 8 }) |bit| {
        errdefer std.debug.print("missing CPUID.7:EBX bit {d}\n", .{bit});
        var cpu: Cpu = .{};
        cpu.leaf7_ebx &= ~(@as(u32, 1) << bit);
        var detector: x86.Detector = .{};
        const features = detector.get(&cpu);
        try testing.expectEqual(.avx512, features.preferredEngine());
        try testing.expect(!features.supports(.avx2));
        try testing.expect(!features.supports(.avx2_full));
    }
}

test "macOS can enable AVX-512 before the thread has used ZMM registers" {
    var cpu: Cpu = .{ .os = .macos, .macos_avx512 = true, .saved = 0x07 };
    try testing.expectEqual(.avx512, cpu.preferred());
    try testing.expectEqual(1, cpu.sysctl_calls);
    cpu.saved = 0x03;
    try testing.expectEqual(.scalar, cpu.preferred());
}

test "a failed or negative macOS capability query keeps the AVX2 fallback" {
    for ([_]?bool{ false, null }) |answer| {
        errdefer std.debug.print("macOS AVX-512 capability {?}\n", .{answer});
        var cpu: Cpu = .{ .os = .macos, .macos_avx512 = answer };
        var detector: x86.Detector = .{};
        try testing.expectEqual(.avx2, detector.get(&cpu).preferredEngine());
        const reads = cpu.reads;
        cpu.macos_avx512 = true;
        try testing.expect(!detector.get(&cpu).supports(.avx512));
        try testing.expectEqual(.avx2, detector.get(&cpu).preferredEngine());
        try testing.expectEqual(reads, cpu.reads);
        try testing.expectEqual(1, cpu.sysctl_calls);
    }
}

test "overlapping probes use the first published result even when sysctl answers differ" {
    if (@import("builtin").single_threaded) return error.SkipZigTest;
    const Worker = struct {
        gate: Gate = .{},
        engine: x86.Engine = undefined,

        fn run(self: *@This(), detector: *x86.Detector) void {
            var cpu: Cpu = .{ .os = .macos, .macos_avx512 = true, .gate = &self.gate };
            self.engine = detector.get(&cpu).preferredEngine();
            if (cpu.sysctl_calls == 0) self.gate.entered.set(testing.io);
        }
    };
    var detector: x86.Detector = .{};
    var worker: Worker = .{};
    var cpu: Cpu = .{ .os = .macos, .macos_avx512 = null };
    {
        const thread = try std.Thread.spawn(.{}, Worker.run, .{ &worker, &detector });
        defer thread.join();
        defer worker.gate.release.set(testing.io);
        worker.gate.entered.waitUncancelable(testing.io);
        try testing.expectEqual(.avx2, detector.get(&cpu).preferredEngine());
    }
    try testing.expectEqual(.avx2, worker.engine);
    try testing.expectEqual(.avx2, detector.get(&cpu).preferredEngine());
}

test "only FP128 without FP256 favors full AVX2 batches" {
    var cpu: Cpu = .{ .leaf7_ebx = 0x128 };
    try testing.expectEqual(.avx2, cpu.preferred());
    for (0..8) |widths| {
        errdefer std.debug.print("CPUID.8000001A:EAX = {x}\n", .{widths});
        cpu.widths = @intCast(widths);
        const expected: x86.Engine = switch (widths) {
            1, 3 => .avx2_full,
            else => .avx2,
        };
        try testing.expectEqual(expected, cpu.preferred());
    }
}
