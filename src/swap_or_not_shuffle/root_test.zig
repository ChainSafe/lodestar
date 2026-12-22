//! Vector provenance:
//!  - shuffle round-trip and the 100-index spec vector: the upstream repo's
//!    unit tests (test/unit/shuffle.test.ts)
//!  - out-of-range wrapping vector: captured from @chainsafe/swap-or-not-shuffle
//!    v1.2.1 (see the test)
//!  - validation-order and error-path cases: written for this port;
//!    https://github.com/ChainSafe/swap-or-not-shuffle crashes on those
//!    inputs, so it has no equivalent
//!  - parallel unshuffle: checked against the serial unshuffle

const std = @import("std");
const shuffle = @import("./root.zig");

const SEED_SIZE = shuffle.SEED_SIZE;

test "innerShuffleList roundtrip matches reference vector" {
    var input = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7, 8 };
    const seed = @as([SEED_SIZE]u8, @splat(0));
    const rounds = 32;

    try shuffle.unshuffleList(u32, input[0..], seed[0..], rounds);
    // checked against @chainsafe/swap-or-not-shuffle
    const expected = [_]u32{ 6, 2, 3, 5, 1, 7, 8, 0, 4 };
    try std.testing.expectEqualSlices(u32, expected[0..], input[0..]);

    try shuffle.shuffleList(u32, input[0..], seed[0..], rounds);
    const expected_input = [_]u32{ 0, 1, 2, 3, 4, 5, 6, 7, 8 };
    try std.testing.expectEqualSlices(u32, expected_input[0..], input[0..]);
}

test "innerShuffleList generic over u64" {
    var input: [100]u64 = undefined;
    for (0..input.len) |i| input[i] = if (i % 2 == 0) std.math.maxInt(u64) - i else i;
    var actual = input;
    var seed: [SEED_SIZE]u8 = undefined;
    for (0..SEED_SIZE) |i| seed[i] = @intCast(i * 7 % 256);

    var reference = try shuffle.ComputeShuffledIndex.init(&seed, input.len, 90);

    try shuffle.shuffleList(u64, &actual, &seed, 90);
    for (input, 0..) |value, i| {
        try std.testing.expectEqual(value, actual[reference.get(@intCast(i))]);
    }
    try shuffle.unshuffleList(u64, &actual, &seed, 90);
    try std.testing.expectEqualSlices(u64, &input, &actual);
}

test "list shuffle matches ComputeShuffledIndex across pair and source hash boundaries" {
    // Several seeds, so that pivots also fall on the ends of the list and of a source block
    for ([_]u8{ 0x5a, 0x00, 0x13, 0xff }) |seed_byte| try expectListShuffleMatchesComputeShuffledIndex(@splat(seed_byte));
}

fn expectListShuffleMatchesComputeShuffledIndex(seed: [SEED_SIZE]u8) !void {
    const allocator = std.testing.allocator;
    const rounds = shuffle.SHUFFLE_ROUNDS_MAINNET;
    const list_sizes =
        // Sizes below 16 only swap one pair at a time; longer lists also take eight-pair steps.
        [_]u32{
            2,  3,  4,  5,  6,  7,  8,  9,  10, 11, 12, 13, 14, 15, 16,
            17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
            32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46,
            47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61,
            62, 63, 64,
        } ++
        // One source hash decides 256 positions.
        [_]u32{ 255, 256, 257, 511, 512, 513, 1023, 1024, 1025 };

    for (list_sizes) |list_size| {
        var reference = try shuffle.ComputeShuffledIndex.init(&seed, list_size, rounds);

        const positions = try allocator.alloc(u32, list_size);
        defer allocator.free(positions);

        for (positions, 0..) |*position, i| position.* = @intCast(i);
        try shuffle.unshuffleList(u32, positions, &seed, rounds);
        for (positions, 0..) |position, i| {
            try std.testing.expectEqual(reference.get(@intCast(i)), position);
        }

        try shuffle.shuffleList(u32, positions, &seed, rounds);
        for (positions, 0..) |position, i| {
            try std.testing.expectEqual(@as(u32, @intCast(i)), position);
        }
    }
}

test "unshuffleList matches spec test vector" {
    // seed 0x4fe91d85d6bc19b20413659c61f3c690a1c4d48be41cab8363a130cebabada97
    const seed = [_]u8{
        0x4f, 0xe9, 0x1d, 0x85, 0xd6, 0xbc, 0x19, 0xb2, 0x04, 0x13, 0x65, 0x9c, 0x61, 0xf3, 0xc6, 0x90,
        0xa1, 0xc4, 0xd4, 0x8b, 0xe4, 0x1c, 0xab, 0x83, 0x63, 0xa1, 0x30, 0xce, 0xba, 0xba, 0xda, 0x97,
    };
    const rounds = 10;

    var input: [100]u32 = undefined;
    for (0..input.len) |i| input[i] = @intCast(i);

    try shuffle.unshuffleList(u32, input[0..], seed[0..], rounds);

    const expected = [_]u32{
        99, 71, 51, 5,  78, 61, 12, 17, 30, 3,  59, 47, 6,  9,  1,  41, 18, 37, 55, 43, 20, 31, 38, 79, 29,
        69, 70, 54, 53, 36, 34, 62, 77, 87, 39, 96, 56, 92, 16, 82, 40, 27, 58, 14, 68, 76, 80, 13, 28, 81,
        64, 26, 19, 60, 90, 2,  98, 67, 66, 52, 46, 95, 49, 72, 8,  21, 75, 57, 97, 83, 84, 88, 86, 7,  74,
        32, 63, 85, 23, 65, 24, 91, 0,  48, 35, 15, 44, 25, 22, 73, 93, 45, 4,  33, 89, 94, 10, 42, 11, 50,
    };
    try std.testing.expectEqualSlices(u32, expected[0..], input[0..]);
}

test "innerShuffleList no-op conditions match reference validation order" {
    const good_seed = @as([SEED_SIZE]u8, @splat(0));
    const bad_seed = @as([31]u8, @splat(0xac));

    // rounds == 0 returns before any validation
    var list = [_]u32{ 0, 1, 2, 3, 4 };
    try shuffle.innerShuffleList(u32, list[0..], bad_seed[0..], 0, false);
    try std.testing.expectEqualSlices(u32, &[_]u32{ 0, 1, 2, 3, 4 }, list[0..]);

    // list length <= 1 returns before seed/rounds validation
    var single = [_]u32{7};
    try shuffle.innerShuffleList(u32, single[0..], bad_seed[0..], -1, false);
    try std.testing.expectEqual(@as(u32, 7), single[0]);
    var empty = [_]u32{};
    try shuffle.innerShuffleList(u32, empty[0..], bad_seed[0..], 300, true);

    // invalid seed is checked before invalid rounds
    var multi = [_]u32{ 0, 1, 2 };
    try std.testing.expectError(error.InvalidSeedLength, shuffle.innerShuffleList(u32, multi[0..], bad_seed[0..], -1, false));

    const long_seed = @as([33]u8, @splat(0xac));
    try std.testing.expectError(error.InvalidSeedLength, shuffle.innerShuffleList(u32, multi[0..], long_seed[0..], 10, false));

    try std.testing.expectError(error.InvalidNumberOfRounds, shuffle.innerShuffleList(u32, multi[0..], good_seed[0..], -1, false));
    try std.testing.expectError(error.InvalidNumberOfRounds, shuffle.innerShuffleList(u32, multi[0..], good_seed[0..], 256, false));
}

test "ComputeShuffledIndex matches reference vector" {
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const index_count = 1000;
    const rounds = 90;

    var instance = try shuffle.ComputeShuffledIndex.init(seed[0..], index_count, rounds);

    const expected = [_]u32{
        789, 161, 541, 509, 498, 445, 270, 2,   505, 621, 947, 550, 338, 814, 285, 597,
        169, 819, 644, 638, 751, 514, 750, 523, 303, 231, 391, 982, 409, 396, 641, 837,
    };
    for (expected, 0..) |want, i| {
        try std.testing.expectEqual(want, instance.get(@intCast(i)));
    }
}

test "ComputeShuffledIndex rejects invalid seed" {
    const bad_seed = @as([31]u8, @splat(1));
    try std.testing.expectError(
        error.InvalidSeedLength,
        shuffle.ComputeShuffledIndex.init(bad_seed[0..], 1000, 90),
    );
}

test "ComputeShuffledIndex.get wraps like the reference for out-of-range indices" {
    const seed = @as([SEED_SIZE]u8, @splat(1));
    const index_count = 10;
    const rounds = 90;

    var instance = try shuffle.ComputeShuffledIndex.init(seed[0..], index_count, rounds);

    // checked against @chainsafe/swap-or-not-shuffle:
    // node -e "const r = require('@chainsafe/swap-or-not-shuffle');
    //   const c = new r.ComputeShuffledIndex(new Uint8Array(32).fill(1), 10, 90);
    //   console.log(c.get(100))"
    const result = instance.get(100);
    try std.testing.expectEqual(@as(u32, 1), result);
}

test "ComputeShuffledIndex repeats its rounds every 256 rounds" {
    const seed = @as([SEED_SIZE]u8, @splat(0x3c));
    const index_count = 1000;

    // A round hashes only its low byte, so rounds 256..511 apply rounds 0..255 again.
    var once = try shuffle.ComputeShuffledIndex.init(&seed, index_count, 256);
    var twice = try shuffle.ComputeShuffledIndex.init(&seed, index_count, 512);
    for (0..index_count) |i| {
        const index: u32 = @intCast(i);
        try std.testing.expectEqual(once.get(once.get(index)), twice.get(index));
    }
}

test "unshuffleListParallel matches unshuffleList" {
    const allocator = std.testing.allocator;
    // 2 * pairs_per_task keeps each range in one task, 2 * pairs_per_task + 3 can split off a
    // one-pair task, and the larger sizes split each range into several tasks whose starts fall
    // on and off the 8-pair blocks.
    const sizes = [_]usize{ 2, 3, 2 * shuffle.pairs_per_task, 2 * shuffle.pairs_per_task + 3, 8 * shuffle.pairs_per_task + 3, 20_011 };
    for (sizes) |size| {
        for (0..8) |seed_byte| {
            const seed = @as([SEED_SIZE]u8, @splat(@intCast(seed_byte)));
            const expected = try allocator.alloc(u32, size);
            defer allocator.free(expected);
            const actual = try allocator.alloc(u32, size);
            defer allocator.free(actual);
            for (expected, actual, 0..) |*e, *a, i| {
                e.* = @intCast(i);
                a.* = @intCast(i);
            }

            try shuffle.unshuffleList(u32, expected, &seed, 90);
            try shuffle.unshuffleListParallel(u32, std.testing.io, actual, &seed, 90);
            try std.testing.expectEqualSlices(u32, expected, actual);
        }
    }
}
