//! Systematic Reed-Solomon over GF(2^8), polynomial 0x11d (seacast-lite.md
//! 1): chunk `i` of a group is the value at the point `i` of the polynomial
//! below degree `K` whose values at the points `0..K` are the data segments.
//! Any `K` chunks give every other one, each as a fixed combination of the
//! `K` held (`Plan`), computed a strip of every segment at a time
//! (`Combine`).
//!
//! Cost. A strip of `strip_len` bytes is `rows * cols * strip_len` byte
//! products, at most 2 MiB of them for the widest code (128 rows, 128
//! columns). `Combine.step` does a number of strips and returns, so that no
//! call is longer than its caller allows.

const std = @import("std");
const assert = std.debug.assert;

pub const polynomial: u16 = 0x11d;

/// The points of the field: the most chunks of a code.
pub const max_points: usize = 256;

/// The most coefficients of a combination: `rows * cols` is at most
/// `(n - k) * k`, which `n = 256, k = 128` makes largest.
pub const max_coefficients: usize = 128 * 128;

/// The most rows of a combination `Combine` takes.
pub const max_rows: usize = max_points - 1;

pub const strip_len: usize = 128;

const Tables = struct {
    exp: [510]u8,
    log: [256]u8,
};

const tables: Tables = blk: {
    @setEvalBranchQuota(4096);
    var made: Tables = .{ .exp = @splat(0), .log = @splat(0) };
    var x: u16 = 1;
    for (0..255) |i| {
        made.exp[i] = @intCast(x);
        made.exp[i + 255] = @intCast(x);
        made.log[x] = @intCast(i);
        x <<= 1;
        if (x & 0x100 != 0) x ^= polynomial;
    }
    break :blk made;
};

pub fn mul(a: u8, b: u8) u8 {
    if (a == 0 or b == 0) return 0;
    return tables.exp[@as(usize, tables.log[a]) + tables.log[b]];
}

/// `a` is not zero.
pub fn inv(a: u8) u8 {
    assert(a != 0);
    return tables.exp[255 - @as(usize, tables.log[a])];
}

/// A combination: row `r` gives the chunk at the point `targets[r]` from the
/// chunks at the points `held`, column `c` the coefficient of `held[c]`.
pub const Plan = struct {
    rows: usize = 0,
    cols: usize = 0,
    coefficients: [max_coefficients]u8 = undefined,

    /// `held` are distinct, as are `targets`, and no target is held: the
    /// Lagrange basis of `held` at each target. `targets.len * held.len` is
    /// at most `max_coefficients`.
    pub fn set(self: *Plan, held: []const u8, targets: []const u8) void {
        assert(held.len >= 1 and held.len <= max_points);
        assert(targets.len <= max_rows);
        assert(targets.len * held.len <= max_coefficients);
        self.rows = targets.len;
        self.cols = held.len;

        var denominators: [max_points]u32 = undefined;
        for (held, 0..) |s, i| {
            var sum: u32 = 0;
            for (held) |t| {
                if (t != s) sum += tables.log[s ^ t];
            }
            denominators[i] = sum % 255;
        }
        for (targets, 0..) |c, r| {
            var numerator: u32 = 0;
            for (held) |t| {
                assert(t != c);
                numerator += tables.log[c ^ t];
            }
            numerator %= 255;
            const out_row = self.coefficients[r * held.len ..][0..held.len];
            for (out_row, held, 0..) |*out, s, i| {
                const exponent = numerator + (255 - @as(u32, tables.log[c ^ s])) + (255 - denominators[i]);
                out.* = tables.exp[exponent % 255];
            }
        }
    }

    pub fn row(self: *const Plan, r: usize) []const u8 {
        assert(r < self.rows);
        return self.coefficients[r * self.cols ..][0..self.cols];
    }
};

const vector_len: usize = @min(64, std.simd.suggestVectorLength(u8) orelse 16);
const Vector = @Vector(vector_len, u8);

comptime {
    assert(strip_len % vector_len == 0);
}

/// The products of a strip with the sixteen low nibbles, then with the
/// sixteen high ones: a product is the sum of one of each.
const Products = [32][strip_len]u8;

fn timesX(v: Vector) Vector {
    const carry = v >= @as(Vector, @splat(0x80));
    const reduce: Vector = @splat(@truncate(polynomial));
    const zero: Vector = @splat(0);
    return (v << @splat(1)) ^ @select(u8, carry, reduce, zero);
}

fn fillProducts(products: *Products, src: []const u8) void {
    assert(src.len >= 1 and src.len <= strip_len);
    @memcpy(products[1][0..src.len], src);
    @memset(products[1][src.len..], 0);
    products[0] = @splat(0);
    products[16] = @splat(0);

    inline for (0..strip_len / vector_len) |i| {
        const at = i * vector_len;
        var power: Vector = products[1][at..][0..vector_len].*;
        inline for (.{ 2, 4, 8, 17, 18, 20, 24 }) |slot| {
            power = timesX(power);
            products[slot][at..][0..vector_len].* = power;
        }
        inline for (.{ 0, 16 }) |half| {
            inline for (.{ 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15 }) |nibble| {
                const rest: Vector = products[half + (nibble & (nibble - 1))][at..][0..vector_len].*;
                const low: Vector = products[half + (1 << @ctz(@as(u8, nibble)))][at..][0..vector_len].*;
                products[half + nibble][at..][0..vector_len].* = rest ^ low;
            }
        }
    }
}

fn addProduct(products: *const Products, coefficient: u8, sum: *[strip_len]u8, comptime first: bool) void {
    const low = &products[coefficient & 15];
    const high = &products[16 + @as(usize, coefficient >> 4)];
    inline for (0..strip_len / vector_len) |i| {
        const at = i * vector_len;
        const a: Vector = low[at..][0..vector_len].*;
        const b: Vector = high[at..][0..vector_len].*;
        const before: Vector = if (first) @splat(0) else sum[at..][0..vector_len].*;
        sum[at..][0..vector_len].* = before ^ a ^ b;
    }
}

/// `dsts[r] = sum over c of plan[r][c] * srcs[c]`, every segment `size`
/// bytes, done in steps. A destination is no source.
///
/// A strip of every destination is summed side by side in `sums` and then
/// copied out: segments of one buffer lie a multiple of a cache's way apart,
/// and strips summed in place would evict each other at every source. The
/// strips are aligned so that no vector of them straddles two cache lines.
pub const Combine = struct {
    at: usize = 0,
    sums: [max_rows][strip_len]u8 align(64) = undefined,
    products: Products align(64) = undefined,

    pub fn reset(self: *Combine) void {
        self.at = 0;
    }

    /// Does up to `strips` strips more. Returns whether all is done.
    pub fn step(
        self: *Combine,
        plan: *const Plan,
        srcs: []const []const u8,
        dsts: []const []u8,
        size: usize,
        strips: usize,
    ) bool {
        assert(srcs.len == plan.cols and dsts.len == plan.rows);
        assert(self.at <= size and strips > 0);
        for (srcs) |src| assert(src.len == size);
        for (dsts) |dst| assert(dst.len == size);

        for (0..strips) |_| {
            if (self.at == size) break;
            const end = @min(size, self.at + strip_len);
            for (srcs, 0..) |src, c| {
                fillProducts(&self.products, src[self.at..end]);
                const column = plan.coefficients[c..];
                if (c == 0) {
                    for (self.sums[0..dsts.len], 0..) |*sum, r| addProduct(&self.products, column[r * plan.cols], sum, true);
                } else {
                    for (self.sums[0..dsts.len], 0..) |*sum, r| addProduct(&self.products, column[r * plan.cols], sum, false);
                }
            }
            for (dsts, self.sums[0..dsts.len]) |dst, *sum| {
                @memcpy(dst[self.at..end], sum[0 .. end - self.at]);
            }
            self.at = end;
        }
        return self.at == size;
    }
};

test {
    _ = @import("reed_solomon_test.zig");
}
