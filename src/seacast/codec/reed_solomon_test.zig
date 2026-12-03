const std = @import("std");
const testing = std.testing;
const Sha256 = std.crypto.hash.sha2.Sha256;

const rs = @import("reed_solomon.zig");

const max_k = 128;
const max_size = 600;

/// `k` data segments and `n - k` parity ones, `size` bytes each, in one
/// array: segment `i` is `bytes[i * size ..][0..size]`.
const Code = struct {
    k: usize,
    n: usize,
    size: usize,
    bytes: [2 * max_k * max_size]u8 = undefined,

    fn segment(self: *Code, i: usize) []u8 {
        return self.bytes[i * self.size ..][0..self.size];
    }

    fn encode(self: *Code, plan: *rs.Plan, job: *rs.Combine) void {
        var held: [max_k]u8 = undefined;
        var targets: [max_k]u8 = undefined;
        for (0..self.k) |i| held[i] = @intCast(i);
        for (self.k..self.n) |i| targets[i - self.k] = @intCast(i);
        plan.set(held[0..self.k], targets[0 .. self.n - self.k]);
        var srcs: [max_k][]const u8 = undefined;
        var dsts: [max_k][]u8 = undefined;
        for (0..self.k) |i| srcs[i] = self.segment(i);
        for (self.k..self.n) |i| dsts[i - self.k] = self.segment(i);
        job.reset();
        const done = job.step(plan, srcs[0..self.k], dsts[0 .. self.n - self.k], self.size, std.math.maxInt(usize));
        testing.expect(done) catch unreachable;
    }
};

fn parityDigest(code: *Code) [32]u8 {
    var h = Sha256.init(.{});
    for (code.k..code.n) |i| h.update(code.segment(i));
    var out: [32]u8 = undefined;
    h.final(&out);
    return out;
}

fn expectHex(expected: []const u8, actual: []const u8) !void {
    var buffer: [128]u8 = undefined;
    const hex = try std.fmt.bufPrint(&buffer, "{x}", .{actual});
    try testing.expectEqualStrings(expected, hex);
}

test "the field is GF(2^8) over 0x11d" {
    try testing.expectEqual(@as(u8, 0x1d), rs.mul(0x80, 2));
    for (1..256) |a| {
        const x: u8 = @intCast(a);
        try testing.expectEqual(@as(u8, 1), rs.mul(x, rs.inv(x)));
        try testing.expectEqual(x, rs.mul(x, 1));
        try testing.expectEqual(@as(u8, 0), rs.mul(x, 0));
    }
    // Carry-less multiplication reduced by the polynomial, bit by bit.
    for ([_][2]u8{ .{ 0x53, 0xca }, .{ 0xff, 0xff }, .{ 2, 0x8e }, .{ 0x1d, 0x80 } }) |pair| {
        var product: u16 = 0;
        var a: u16 = pair[0];
        for (0..8) |bit| {
            if (pair[1] >> @intCast(bit) & 1 != 0) product ^= a;
            a <<= 1;
            if (a & 0x100 != 0) a ^= rs.polynomial;
        }
        try testing.expectEqual(@as(u8, @intCast(product)), rs.mul(pair[0], pair[1]));
    }
}

test "the parity is the blueprint's, byte for byte" {
    const Vector = struct { k: usize, n: usize, size: usize, parity: []const u8, first: []const u8 };
    // `rs_parity` of seacast-rs 20f5d59 over `data[j][i] = (131 j + 17 i + 3) mod 256`.
    const vectors = [_]Vector{
        .{ .k = 1, .n = 2, .size = 5, .parity = "37a74a7a85b6aa70d6d6b826b93e91565daf3a42aa51ae3c5db1f5f6129c1deb", .first = "0314253647" },
        .{ .k = 2, .n = 4, .size = 7, .parity = "2300ca3ff942d0da57eef76e46d3e9d225bd688006ec210788c2a55e16613e02", .first = "140f223540437e" },
        .{ .k = 3, .n = 6, .size = 33, .parity = "c78424a9dbfd69fd47568ed271ff88ca38bd1fac5b82e696c824e8b8507bc340", .first = "8c99a6b3c0ddea0714212e3b4865728f" },
        .{ .k = 5, .n = 10, .size = 70, .parity = "022d06bdd198043d0d3d5148175af9cd07950f746fe2caa80af6cd388d50da89", .first = "8abb8ce5be6fa0191233742026474891" },
        .{ .k = 8, .n = 16, .size = 64, .parity = "103d0c55486cecdbb34a33af3a8f4462c41832203b4fc8d9b34fa65f757820ee", .first = "fb618907ba637172032b3a3332d3c492" },
        .{ .k = 128, .n = 256, .size = 3, .parity = "df1b19fe4e0327de77238a76780b40153e3a7435480df92a783e6e49c22cec49", .first = "b665eb" },
    };
    const plan = try testing.allocator.create(rs.Plan);
    defer testing.allocator.destroy(plan);
    const job = try testing.allocator.create(rs.Combine);
    defer testing.allocator.destroy(job);
    const code = try testing.allocator.create(Code);
    defer testing.allocator.destroy(code);
    for (vectors) |v| {
        code.* = .{ .k = v.k, .n = v.n, .size = v.size };
        for (0..v.k) |j| {
            for (code.segment(j), 0..) |*byte, i| byte.* = @truncate(j * 131 + i * 17 + 3);
        }
        code.encode(plan, job);
        try expectHex(v.parity, &parityDigest(code));
        try expectHex(v.first, code.segment(v.k)[0..@min(v.size, 16)]);
    }
}

test "a combination is the sum of the products, at every length and in any steps" {
    const plan = try testing.allocator.create(rs.Plan);
    defer testing.allocator.destroy(plan);
    const job = try testing.allocator.create(rs.Combine);
    defer testing.allocator.destroy(job);
    var prng = std.Random.DefaultPrng.init(0x5eac);
    const random = prng.random();
    const sizes = [_]usize{ 1, 15, 16, 17, 63, 64, 65, 255, 256, 257, 511, 513, 600 };
    for (sizes) |size| {
        const cols = 1 + random.uintLessThan(usize, 6);
        const rows = 1 + random.uintLessThan(usize, 6);
        var held: [8]u8 = undefined;
        var targets: [8]u8 = undefined;
        for (0..cols) |c| held[c] = @intCast(c * 3);
        for (0..rows) |r| targets[r] = @intCast(r * 3 + 1);
        plan.set(held[0..cols], targets[0..rows]);

        var src_bytes: [8][max_size]u8 = undefined;
        var dst_bytes: [8][max_size + 1]u8 = undefined;
        var srcs: [8][]const u8 = undefined;
        var dsts: [8][]u8 = undefined;
        for (0..cols) |c| {
            random.bytes(src_bytes[c][0..size]);
            srcs[c] = src_bytes[c][0..size];
        }
        for (0..rows) |r| {
            @memset(&dst_bytes[r], 0xaa);
            dsts[r] = dst_bytes[r][0..size];
        }
        job.reset();
        var steps: usize = 0;
        while (!job.step(plan, srcs[0..cols], dsts[0..rows], size, 1)) steps += 1;
        try testing.expectEqual((size - 1) / rs.strip_len, steps);
        try testing.expectEqual(size, job.at);
        for (0..rows) |r| {
            for (0..size) |i| {
                var sum: u8 = 0;
                for (0..cols) |c| sum ^= rs.mul(plan.row(r)[c], srcs[c][i]);
                try testing.expectEqual(sum, dsts[r][i]);
            }
            // Nothing past the segment is written.
            try testing.expectEqual(@as(u8, 0xaa), dst_bytes[r][size]);
        }
    }
}

test "any K chunks give the others" {
    const plan = try testing.allocator.create(rs.Plan);
    defer testing.allocator.destroy(plan);
    const job = try testing.allocator.create(rs.Combine);
    defer testing.allocator.destroy(job);
    const code = try testing.allocator.create(Code);
    defer testing.allocator.destroy(code);
    const rebuilt = try testing.allocator.create(Code);
    defer testing.allocator.destroy(rebuilt);
    var prng = std.Random.DefaultPrng.init(0xc0de);
    const random = prng.random();

    const shapes = [_][3]usize{ .{ 1, 2, 9 }, .{ 2, 4, 40 }, .{ 3, 6, 257 }, .{ 7, 14, 100 }, .{ 16, 32, 64 }, .{ 128, 256, 5 }, .{ 5, 9, 31 }, .{ 100, 256, 7 } };
    for (shapes) |shape| {
        const k = shape[0];
        const n = shape[1];
        code.* = .{ .k = k, .n = n, .size = shape[2] };
        random.bytes(code.bytes[0 .. k * code.size]);
        // The parity of a code that is not `(k, 2k)` in two parts, each
        // within the plan's bound.
        var all: [256]u8 = undefined;
        for (0..n) |i| all[i] = @intCast(i);
        var at: usize = k;
        while (at < n) {
            const rows = @min(n - at, rs.max_coefficients / k);
            plan.set(all[0..k], all[at..][0..rows]);
            var srcs: [256][]const u8 = undefined;
            var dsts: [256][]u8 = undefined;
            for (0..k) |i| srcs[i] = code.segment(i);
            for (0..rows) |r| dsts[r] = code.segment(at + r);
            job.reset();
            try testing.expect(job.step(plan, srcs[0..k], dsts[0..rows], code.size, 1 << 20));
            at += rows;
        }

        // The first K, the last K, and K at random.
        for (0..4) |round| {
            var order: [256]u8 = all;
            switch (round) {
                0 => {},
                1 => std.mem.reverse(u8, order[0..n]),
                else => random.shuffle(u8, order[0..n]),
            }
            const held = order[0..k];
            const lost = order[k..n];
            rebuilt.* = .{ .k = k, .n = n, .size = code.size };
            var srcs: [256][]const u8 = undefined;
            for (held, 0..) |point, i| srcs[i] = code.segment(point);
            var done: usize = 0;
            while (done < lost.len) {
                const rows = @min(lost.len - done, rs.max_coefficients / k);
                plan.set(held, lost[done..][0..rows]);
                var dsts: [256][]u8 = undefined;
                for (lost[done..][0..rows], 0..) |point, r| dsts[r] = rebuilt.segment(point);
                job.reset();
                try testing.expect(job.step(plan, srcs[0..k], dsts[0..rows], code.size, 1 << 20));
                done += rows;
            }
            for (lost) |point| try testing.expectEqualSlices(u8, code.segment(point), rebuilt.segment(point));
        }
    }
}
