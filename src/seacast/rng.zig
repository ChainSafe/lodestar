const std = @import("std");

const InlineVec = @import("collections.zig").InlineVec;

/// The helpers below take any `rng` with `nextU64(*Rng) u64`, by pointer.
pub const SplitMix64 = struct {
    state: u64,

    pub fn init(seed: u64) SplitMix64 {
        return .{ .state = seed };
    }

    pub fn nextU64(self: *SplitMix64) u64 {
        self.state +%= 0x9e3779b97f4a7c15;
        var z = self.state;
        z = (z ^ (z >> 30)) *% 0xbf58476d1ce4e5b9;
        z = (z ^ (z >> 27)) *% 0x94d049bb133111eb;
        return z ^ (z >> 31);
    }
};

/// A draw in `[0, n)`, or zero where `n` is zero. One draw either way.
pub fn below(rng: anytype, n: u64) u64 {
    const draw: u64 = rng.nextU64();
    return if (n == 0) 0 else draw % n;
}

/// A draw in `[low, high)`, or `low` where the range is empty.
pub fn uniform(rng: anytype, low: u64, high: u64) u64 {
    return low + below(rng, high -| low);
}

/// Fisher-Yates, from the last element down.
pub fn shuffle(rng: anytype, comptime T: type, items: []T) void {
    var i = items.len;
    while (i > 1) {
        i -= 1;
        const j: usize = @intCast(below(rng, i + 1));
        std.mem.swap(T, &items[i], &items[j]);
    }
}

/// Moves a sample of `min(k, items.len)` elements to the front of `items`.
pub fn sampleInPlace(rng: anytype, comptime T: type, items: []T, k: usize) void {
    for (0..@min(k, items.len)) |i| {
        const j: usize = i + @as(usize, @intCast(below(rng, items.len - i)));
        std.mem.swap(T, &items[i], &items[j]);
    }
}

/// A sample of up to `k` of the first `cap` elements of `items`.
pub fn sampleWithoutReplacement(
    rng: anytype,
    comptime T: type,
    comptime cap: usize,
    items: []const T,
    k: usize,
) InlineVec(T, cap) {
    var pool: InlineVec(T, cap) = .fromSlice(items);
    sampleInPlace(rng, T, pool.slice(), k);
    pool.truncate(k);
    return pool;
}

pub fn choice(rng: anytype, comptime T: type, items: []const T) ?*const T {
    if (items.len == 0) return null;
    return &items[@intCast(below(rng, items.len))];
}

test {
    _ = @import("rng_test.zig");
}
