const std = @import("std");
const builtin = @import("builtin");
const testing = std.testing;
const sha3 = std.crypto.hash.sha3;
const engines = @import("engines.zig");

/// Two full passes of the widest row and one input more.
const max_count = 17;

/// Lengths below, at and above word and block boundaries, and the lengths leanXMSS hashes.
const in_lens = .{ 0, 1, 7, 8, 9, 62, 74, 82, 116, 124, 135, 136, 137, 271, 272, 273, 1642 };

fn TestRow(comptime row_width: usize) type {
    return struct {
        pub const width = row_width;

        pub fn hashMany(
            comptime _: u8,
            comptime _: usize,
            comptime _: usize,
            inputs: []const [1]u8,
            outputs: [][2]u8,
        ) void {
            std.debug.assert(inputs.len > 0);
            for (inputs, outputs) |input, *output| {
                std.debug.assert(output[1] == 0);
                output.* = .{ input[0], width };
            }
        }
    };
}

fn expectRowWidths(comptime stages: []const engines.Stage, count: usize, tail_width: u8) !void {
    errdefer std.debug.print("{d} inputs\n", .{count});
    var inputs: [max_count][1]u8 = undefined;
    for (inputs[0..count], 0..) |*input, i| input.* = .{@intCast(i)};
    var outputs: [max_count][2]u8 = @splat(.{ 0, 0 });
    engines.hashMany(stages, 0x01, 1, 2, inputs[0..count], outputs[0..count]);

    const width: u8 = stages[0].row.width;
    const full = count / width * width;
    for (outputs[0..count], 0..) |output, i| {
        try testing.expectEqual([2]u8{ @intCast(i), if (i < full) width else tail_width }, output);
    }
}

test "each input goes to the widest row that accepts its batch" {
    const stages: []const engines.Stage = &.{
        .{ .row = TestRow(8), .min_inputs = 5 },
        .{ .row = TestRow(4), .min_inputs = 3 },
        .{ .row = TestRow(2), .min_inputs = 1 },
    };
    for (0..max_count + 1) |count| {
        const tail_width: u8 = switch (count % 8) {
            1, 2 => 2,
            3, 4 => 4,
            else => 8,
        };
        try expectRowWidths(stages, count, tail_width);
    }
}

test "full groups of four use the wide row and leftovers use the scalar row" {
    const stages: []const engines.Stage = &.{
        .{ .row = TestRow(4), .min_inputs = 4 },
        .{ .row = TestRow(1), .min_inputs = 1 },
    };
    for (0..max_count + 1) |count| {
        try expectRowWidths(stages, count, 1);
    }
}

test "CPU feature detection and engine selection" {
    const cpu = (try std.zig.system.resolveTargetQuery(testing.io, .{})).cpu;
    const preferred = engines.preferredEngine();
    try testing.expect(engines.supports(.scalar));
    switch (builtin.cpu.arch) {
        .x86_64 => {
            const avx512 = engines.supports(.avx512);
            const cpu_avx512 = cpu.hasAll(.x86, &.{ .avx2, .avx512f, .avx512vl });
            const avx2 = cpu.hasAll(.x86, &.{ .avx2, .bmi, .bmi2 });
            // Zig assumes Darwin always enables AVX-512 on capable hardware.
            if (builtin.os.tag == .macos) {
                if (avx512) try testing.expect(cpu_avx512);
            } else {
                try testing.expectEqual(cpu_avx512, avx512);
            }
            try testing.expectEqual(avx2, engines.supports(.avx2));
            try testing.expectEqual(avx2, engines.supports(.avx2_full));
            if (avx512) {
                try testing.expectEqual(.avx512, preferred);
            } else if (avx2) {
                try testing.expect(preferred == .avx2 or preferred == .avx2_full);
            } else {
                try testing.expectEqual(.scalar, preferred);
            }
        },
        .aarch64 => {
            const has_sha3 = cpu.has(.aarch64, .sha3) and
                (builtin.os.tag == .linux or builtin.cpu.has(.aarch64, .sha3));
            try testing.expectEqual(has_sha3, engines.supports(.sha3));
            try testing.expectEqual(has_sha3, engines.supports(.sha3_full));
            if (has_sha3) {
                try testing.expectEqual(if (builtin.os.tag.isDarwin()) .sha3 else .sha3_full, preferred);
            } else {
                try testing.expectEqual(.scalar, preferred);
            }
        },
        else => try testing.expectEqual(.scalar, preferred),
    }
}

test "every supported engine matches std for Keccak-256 and SHAKE256" {
    var prng: std.Random.DefaultPrng = .init(0);
    const random = prng.random();
    inline for (comptime std.enums.values(engines.Engine)) |engine| {
        if (engines.supports(engine)) {
            const stages = comptime engines.stages(engine);
            // Absorbing depends only on the input length and squeezing only on the output
            // length, so each is varied on its own.
            inline for (in_lens) |in_len| {
                try expectEqualsStd(@tagName(engine), stages, 0x01, in_len, 32, random);
                try expectEqualsStd(@tagName(engine), stages, 0x1f, in_len, 32, random);
            }
            inline for (.{ 1, 7, 8, 9, 20 }) |out_len| {
                try expectEqualsStd(@tagName(engine), stages, 0x01, 62, out_len, random);
            }
            inline for (.{ 1, 7, 8, 9, 20, 52, 135, 136, 137, 272, 1600 }) |out_len| {
                try expectEqualsStd(@tagName(engine), stages, 0x1f, 74, out_len, random);
            }
        }
    }
}

test "portable rows match std at widths 2, 4 and 8" {
    var prng: std.Random.DefaultPrng = .init(1);
    const random = prng.random();
    inline for (.{ @import("keccak_x2"), @import("keccak_x4"), @import("keccak_x8") }) |row| {
        const name = std.fmt.comptimePrint("width {d}", .{row.width});
        const stages: []const engines.Stage = &.{.{ .row = row, .min_inputs = 1 }};
        inline for (.{ 0, 62, 82, 137, 1642 }) |in_len| {
            try expectEqualsStd(name, stages, 0x01, in_len, 32, random);
        }
        inline for (.{ 1, 20, 136, 137, 272, 1600 }) |out_len| {
            try expectEqualsStd(name, stages, 0x1f, 74, out_len, random);
        }
    }
}

fn expectEqualsStd(
    comptime name: []const u8,
    comptime stages: []const engines.Stage,
    comptime delimiter: u8,
    comptime in_len: usize,
    comptime out_len: usize,
    random: std.Random,
) !void {
    var inputs: [max_count][in_len]u8 = undefined;
    random.bytes(std.mem.asBytes(&inputs));
    var expected: [max_count][@max(out_len, 32)]u8 = undefined;
    for (&inputs, &expected) |*input, *digest| {
        switch (delimiter) {
            0x01 => sha3.Keccak256.hash(input, digest[0..32], .{}),
            0x1f => sha3.Shake256.hash(input, digest[0..out_len], .{}),
            else => comptime unreachable,
        }
    }
    for (0..max_count + 1) |count| {
        errdefer std.debug.print(
            "{s}, delimiter {x}, {d} inputs of {d} bytes, outputs of {d}\n",
            .{ name, delimiter, count, in_len, out_len },
        );
        var outputs: [max_count][out_len]u8 = @splat(@splat(0xaa));
        engines.hashMany(stages, delimiter, in_len, out_len, inputs[0..count], outputs[0..count]);
        for (expected[0..count], outputs[0..count]) |*digest, *output| {
            try testing.expectEqualSlices(u8, digest[0..out_len], output);
        }
        for (outputs[count..]) |*untouched| {
            try testing.expectEqual(@as([out_len]u8, @splat(0xaa)), untouched.*);
        }
    }
}
