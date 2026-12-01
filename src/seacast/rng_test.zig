const std = @import("std");
const testing = std.testing;

const rng_mod = @import("rng.zig");
const SplitMix64 = rng_mod.SplitMix64;

test "splitmix64 reference outputs" {
    var rng = SplitMix64.init(42);
    try testing.expectEqual(@as(u64, 0xbdd732262feb6e95), rng.nextU64());
    try testing.expectEqual(@as(u64, 0x28efe333b266f103), rng.nextU64());
    try testing.expectEqual(@as(u64, 0x47526757130f9f52), rng.nextU64());
}

test "below and uniform stay in range and always draw" {
    var rng = SplitMix64.init(1);
    var reference = SplitMix64.init(1);
    for (0..1000) |i| {
        const n = i % 17;
        const draw = rng_mod.below(&rng, n);
        _ = reference.nextU64();
        try testing.expect(n == 0 or draw < n);
        if (n == 0) try testing.expectEqual(@as(u64, 0), draw);
    }
    try testing.expectEqual(reference.nextU64(), rng.nextU64());

    for (0..1000) |_| {
        const draw = rng_mod.uniform(&rng, 10, 15);
        try testing.expect(draw >= 10 and draw < 15);
    }
    try testing.expectEqual(@as(u64, 7), rng_mod.uniform(&rng, 7, 7));
    try testing.expectEqual(@as(u64, 7), rng_mod.uniform(&rng, 7, 3));
}

fn expectPermutation(items: []const u32) !void {
    var seen: [32]bool = @splat(false);
    for (items) |item| {
        try testing.expect(!seen[item]);
        seen[item] = true;
    }
}

test "shuffle permutes and is the same for the same seed" {
    var a: [20]u32 = undefined;
    var b: [20]u32 = undefined;
    for (&a, &b, 0..) |*x, *y, i| {
        x.* = @intCast(i);
        y.* = @intCast(i);
    }
    var rng_a = SplitMix64.init(7);
    var rng_b = SplitMix64.init(7);
    rng_mod.shuffle(&rng_a, u32, &a);
    rng_mod.shuffle(&rng_b, u32, &b);
    try testing.expectEqualSlices(u32, &a, &b);
    try expectPermutation(&a);
    try testing.expect(!std.sort.isSorted(u32, &a, {}, std.sort.asc(u32)));

    var none: [0]u32 = .{};
    var one = [_]u32{5};
    rng_mod.shuffle(&rng_a, u32, &none);
    rng_mod.shuffle(&rng_a, u32, &one);
    try testing.expectEqual(rng_b.nextU64(), rng_a.nextU64());
}

test "sample in place and by value make the same draws" {
    var items: [10]u32 = undefined;
    for (&items, 0..) |*x, i| x.* = @intCast(i);
    var rng_a = SplitMix64.init(3);
    var rng_b = SplitMix64.init(3);

    const sample = rng_mod.sampleWithoutReplacement(&rng_a, u32, 16, &items, 4);
    rng_mod.sampleInPlace(&rng_b, u32, &items, 4);
    try testing.expectEqualSlices(u32, items[0..4], sample.constSlice());
    try expectPermutation(&items);
    try testing.expectEqual(rng_b.nextU64(), rng_a.nextU64());
}

test "sample is bounded by its capacity and its source" {
    var items: [10]u32 = undefined;
    for (&items, 0..) |*x, i| x.* = @intCast(i);
    var rng = SplitMix64.init(9);

    const capped = rng_mod.sampleWithoutReplacement(&rng, u32, 6, &items, 9);
    try testing.expectEqual(@as(usize, 6), capped.len);
    try expectPermutation(capped.constSlice());
    for (capped.constSlice()) |item| try testing.expect(item < 6);

    const short = rng_mod.sampleWithoutReplacement(&rng, u32, 16, items[0..3], 9);
    try testing.expectEqual(@as(usize, 3), short.len);
    const none = rng_mod.sampleWithoutReplacement(&rng, u32, 16, &.{}, 2);
    try testing.expectEqual(@as(usize, 0), none.len);
    rng_mod.sampleInPlace(&rng, u32, items[0..0], 5);
}

test "choice" {
    var rng = SplitMix64.init(5);
    try testing.expectEqual(@as(?*const u32, null), rng_mod.choice(&rng, u32, &.{}));
    const items = [_]u32{ 4, 8, 15 };
    var hits: [3]u32 = @splat(0);
    for (0..300) |_| {
        const picked = rng_mod.choice(&rng, u32, &items).?;
        hits[std.mem.indexOfScalar(u32, &items, picked.*).?] += 1;
    }
    for (hits) |count| try testing.expect(count > 50);
}
