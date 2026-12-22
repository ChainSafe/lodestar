//! Port of https://github.com/ChainSafe/swap-or-not-shuffle/blob/main/src/lib.rs

const std = @import("std");
const builtin = @import("builtin");
pub const sha256 = @import("sha256.zig");

pub const SHUFFLE_ROUNDS_MINIMAL: u32 = 10;
pub const SHUFFLE_ROUNDS_MAINNET: u32 = 90;

pub const SEED_SIZE = 32;
const ROUND_SIZE = 1;
const POSITION_WINDOW_SIZE = 4;
const PIVOT_VIEW_SIZE = SEED_SIZE + ROUND_SIZE;
const TOTAL_SIZE = SEED_SIZE + ROUND_SIZE + POSITION_WINDOW_SIZE;

pub const ShufflingError = error{
    InvalidSeedLength,
    InvalidActiveIndicesLength,
    InvalidNumberOfRounds,
};

/// A helper struct to manage the buffer used during shuffling.
const ShufflingManager = struct {
    buf: [TOTAL_SIZE]u8,
    /// `source` decides the positions `source_block * 256 ..` in the current round, unless `source_block` is `no_block`
    source_block: usize = no_block,
    source: [sha256.digest_length]u8 = undefined,

    const no_block = std.math.maxInt(usize);

    fn init(seed: []const u8) ShufflingError!ShufflingManager {
        if (seed.len != SEED_SIZE) {
            return error.InvalidSeedLength;
        }
        var buf = @as([TOTAL_SIZE]u8, @splat(0));
        @memcpy(buf[0..SEED_SIZE], seed);
        return .{ .buf = buf };
    }

    /// Set the shuffling round.
    fn setRound(self: *ShufflingManager, round: u8) void {
        self.buf[SEED_SIZE] = round;
        self.source_block = no_block;
    }

    /// Returns the new pivot. It is "raw" because it has not modulo the list
    /// size (this must be done by the caller).
    fn rawPivot(self: *const ShufflingManager) u64 {
        var digest: [sha256.digest_length]u8 = undefined;
        sha256.hash(self.buf[0..PIVOT_VIEW_SIZE], &digest);
        return std.mem.readInt(u64, digest[0..@sizeOf(u64)], .little);
    }

    /// Add the current position into the buffer.
    fn mixInPosition(self: *ShufflingManager, position: usize) void {
        std.mem.writeInt(u32, self.buf[PIVOT_VIEW_SIZE..][0..POSITION_WINDOW_SIZE], @truncate(position), .little);
    }

    /// Hash the entire buffer.
    fn hash(self: *const ShufflingManager) [sha256.digest_length]u8 {
        var digest: [sha256.digest_length]u8 = undefined;
        sha256.hash(self.buf[0..TOTAL_SIZE], &digest);
        return digest;
    }

    /// The source hash of the current round for the positions `block * 256 ..`. Both pair ranges of a round can start
    /// in the same block, and a range that starts at the end of a block enters it again at its first pair, so the
    /// last one is kept.
    fn sourceFor(self: *ShufflingManager, block: usize) [sha256.digest_length]u8 {
        if (self.source_block != block) {
            self.mixInPosition(block);
            self.source = self.hash();
            self.source_block = block;
        }
        return self.source;
    }
};

inline fn maskedSwap(comptime T: type, out: []T, i: usize, j: usize, bit: u8) void {
    std.debug.assert(bit <= 1);

    // Bit 0 makes delta zero, preserving both values. Bit 1 makes delta left ^ right,
    // so left ^ delta = right and right ^ delta = left.
    const mask = @as(T, 0) -% @as(T, bit);
    const left = out[i];
    const right = out[j];
    const delta = (left ^ right) & mask;
    out[i] = left ^ delta;
    out[j] = right ^ delta;
}

const PAIRS_PER_SOURCE_BYTE = 8;

/// Swaps `out[low + k]` with `out[high - k]` for each k in 0..8 whose bit `7 - k` of
/// `source_byte` is set. Requires `high & 7 == 7`, so one source byte decides all eight pairs.
inline fn maskedSwapBlock(
    comptime T: type,
    out: []T,
    low: usize,
    high: usize,
    source_byte: u8,
) void {
    const Block = @Vector(PAIRS_PER_SOURCE_BYTE, T);
    const Bits = @Vector(PAIRS_PER_SOURCE_BYTE, u8);
    const lane_bit: Bits = .{ 1, 2, 4, 8, 16, 32, 64, 128 };

    std.debug.assert(high & 0x07 == 0x07);
    const high_start = high - (PAIRS_PER_SOURCE_BYTE - 1);
    std.debug.assert(low + PAIRS_PER_SOURCE_BYTE <= high_start);

    const low_block: Block = out[low..][0..PAIRS_PER_SOURCE_BYTE].*;
    const high_block: Block = out[high_start..][0..PAIRS_PER_SOURCE_BYTE].*;
    // Lane m of the high block is pair `7 - m`, which bit m decides. Reversing the low block
    // puts its half of each pair in the same lane.
    const low_reversed = std.simd.reverseOrder(low_block);
    const swap = (@as(Bits, @splat(source_byte)) & lane_bit) != @as(Bits, @splat(0));

    out[low..][0..PAIRS_PER_SOURCE_BYTE].* =
        std.simd.reverseOrder(@select(T, swap, high_block, low_reversed));
    out[high_start..][0..PAIRS_PER_SOURCE_BYTE].* = @select(T, swap, low_reversed, high_block);
}

/// Applies the current round's swap-or-not to `pair_count` pairs, walking up from `low_first`
/// and down from `high_first`. The high position of a pair selects its decision bit.
fn swapOrNotPairs(
    comptime T: type,
    out: []T,
    manager: *ShufflingManager,
    low_first: usize,
    high_first: usize,
    pair_count: usize,
) void {
    std.debug.assert(high_first < out.len);
    std.debug.assert(low_first + 2 * pair_count <= high_first + 1);
    if (pair_count == 0) return;

    var source = manager.sourceFor(high_first >> 8);
    var byte_v = source[(high_first & 0xff) >> 3];

    var pair: usize = 0;
    while (pair < pair_count) {
        const i = low_first + pair;
        const j = high_first - pair;

        if (j & 0xff == 0xff) {
            source = manager.sourceFor(j >> 8);
        }

        if (j & 0x07 == 0x07) {
            byte_v = source[(j & 0xff) >> 3];
            if (pair_count - pair >= PAIRS_PER_SOURCE_BYTE) {
                maskedSwapBlock(T, out, i, j, byte_v);
                pair += PAIRS_PER_SOURCE_BYTE;
                continue;
            }
        }
        const bit_v = (byte_v >> @intCast(j & 0x07)) & 0x01;

        maskedSwap(T, out, i, j, bit_v);
        pair += 1;
    }
}

/// Shuffles an entire list in-place, equivalent to running
/// `compute_shuffled_index` over every index but ~250x faster on large lists.
/// Algorithm by [@protolambda](https://github.com/protolambda).
///
/// Shuffles if `forwards`, otherwise un-shuffles; each is the other's inverse.
///
/// `T` is `u32` for the JS binding and `ValidatorIndex`/`u64` for Zig callers.
pub fn innerShuffleList(comptime T: type, out: []T, seed: []const u8, rounds: i32, forwards: bool) ShufflingError!void {
    shuffleRounds(T, null, out, seed, rounds, forwards) catch |err| switch (err) {
        // `Canceled` only comes from awaiting tasks on an io, and the io here is null.
        error.Canceled => unreachable,
        else => |e| return e,
    };
}

/// `unshuffleList` with each round's swap-or-not pairs split across tasks on `io`.
pub fn unshuffleListParallel(comptime T: type, io: std.Io, out: []T, seed: []const u8, rounds: i32) (ShufflingError || std.Io.Cancelable)!void {
    return shuffleRounds(T, io, out, seed, rounds, false);
}

/// Pairs per task when a round runs on an io. Within a round the pairs are disjoint, so tasks never
/// touch the same element; rounds still run one after another. Small in tests so that test lists
/// split into many tasks with unaligned starts.
pub const pairs_per_task: usize = if (builtin.is_test) 1 << 10 else 1 << 16;

fn SwapPairsTask(comptime T: type) type {
    return struct {
        fn run(out: []T, manager: ShufflingManager, low_first: usize, high_first: usize, pair_count: usize) void {
            var task_manager = manager;
            swapOrNotPairs(T, out, &task_manager, low_first, high_first, pair_count);
        }
    };
}

fn swapOrNotPairsOnGroup(
    comptime T: type,
    io: std.Io,
    group: *std.Io.Group,
    out: []T,
    manager: *ShufflingManager,
    low_first: usize,
    high_first: usize,
    pair_count: usize,
) void {
    if (pair_count <= pairs_per_task) {
        swapOrNotPairs(T, out, manager, low_first, high_first, pair_count);
        return;
    }
    var start: usize = 0;
    while (start < pair_count) : (start += pairs_per_task) {
        const task_pair_count = @min(pairs_per_task, pair_count - start);
        group.async(io, SwapPairsTask(T).run, .{ out, manager.*, low_first + start, high_first - start, task_pair_count });
    }
}

fn shuffleRounds(
    comptime T: type,
    io: ?std.Io,
    out: []T,
    seed: []const u8,
    rounds: i32,
    forwards: bool,
) (ShufflingError || std.Io.Cancelable)!void {
    if (rounds == 0) {
        // no shuffling rounds
        return;
    }

    const list_size = out.len;

    if (list_size <= 1) {
        // nothing to (un)shuffle
        return;
    }

    if (list_size > std.math.maxInt(u32)) {
        return error.InvalidActiveIndicesLength;
    }

    var manager = try ShufflingManager.init(seed);

    if (rounds < 0 or rounds > std.math.maxInt(u8)) {
        return error.InvalidNumberOfRounds;
    }

    const rounds_u8: u8 = @intCast(rounds);
    var current_round: u8 = if (forwards) 0 else rounds_u8 - 1;

    while (true) {
        manager.setRound(current_round);

        // get raw pivot and modulo by list size to account for wrap around to
        // guarantee pivot is within length
        const pivot = manager.rawPivot() % list_size;

        // swap-or-not from beginning of list to mirror point
        const mirror_low = (pivot + 1) >> 1;
        // swap-or-not from just past the pivot to the mirror point of the rest of the list
        const mirror_high = (pivot + list_size + 1) >> 1;

        if (io) |task_io| {
            const high_pair_count = mirror_high - (pivot + 1);
            var group: std.Io.Group = .init;
            // The smaller range may run inline, so spawn the larger one's tasks first.
            if (mirror_low >= high_pair_count) {
                swapOrNotPairsOnGroup(T, task_io, &group, out, &manager, 0, pivot, mirror_low);
                swapOrNotPairsOnGroup(T, task_io, &group, out, &manager, pivot + 1, list_size - 1, high_pair_count);
            } else {
                swapOrNotPairsOnGroup(T, task_io, &group, out, &manager, pivot + 1, list_size - 1, high_pair_count);
                swapOrNotPairsOnGroup(T, task_io, &group, out, &manager, 0, pivot, mirror_low);
            }
            try group.await(task_io);
        } else {
            swapOrNotPairs(T, out, &manager, 0, pivot, mirror_low);
            swapOrNotPairs(T, out, &manager, pivot + 1, list_size - 1, mirror_high - (pivot + 1));
        }

        // update current_round and stop when reaching the end of the
        // predetermined rounds
        if (forwards) {
            current_round += 1;
            if (current_round == rounds_u8) {
                break;
            }
        } else {
            if (current_round == 0) {
                break;
            }
            current_round -= 1;
        }
    }
}

/// Forwards-shuffles `out` in-place.
pub fn shuffleList(comptime T: type, out: []T, seed: []const u8, rounds: i32) ShufflingError!void {
    return innerShuffleList(T, out, seed, rounds, true);
}

/// Un-shuffles `out` in-place (inverse of `shuffleList`).
pub fn unshuffleList(comptime T: type, out: []T, seed: []const u8, rounds: i32) ShufflingError!void {
    return innerShuffleList(T, out, seed, rounds, false);
}

/// `compute_shuffled_index` for single indices of one seed. Each round's pivot is computed once;
/// the source hashes repeat too rarely across lookups for a cache to pay off.
/// It allocates nothing, so each thread can use its own copy.
pub const ComputeShuffledIndex = struct {
    /// A round hashes only its low byte, so the pivots repeat every 256 rounds.
    const distinct_rounds = 256;

    pivots: [distinct_rounds]u32,
    /// 32 bytes seed + 1 byte round + 4 bytes position_div
    source_buffer: [TOTAL_SIZE]u8,
    index_count: u32,
    rounds: u32,

    pub fn init(seed: []const u8, index_count: u32, rounds: u32) ShufflingError!ComputeShuffledIndex {
        if (seed.len != SEED_SIZE) return error.InvalidSeedLength;
        if (index_count == 0) return error.InvalidActiveIndicesLength;

        var self: ComputeShuffledIndex = .{
            .pivots = undefined,
            .source_buffer = undefined,
            .index_count = index_count,
            .rounds = rounds,
        };
        var pivot_buffer: [PIVOT_VIEW_SIZE]u8 = undefined;
        @memcpy(pivot_buffer[0..SEED_SIZE], seed);
        for (self.pivots[0..@min(rounds, distinct_rounds)], 0..) |*pivot, round| {
            pivot_buffer[SEED_SIZE] = @intCast(round);
            var digest: [sha256.digest_length]u8 = undefined;
            sha256.hash(&pivot_buffer, &digest);
            pivot.* = @intCast(std.mem.readInt(u64, digest[0..8], .little) % index_count);
        }
        @memcpy(self.source_buffer[0..SEED_SIZE], seed);
        return self;
    }

    /// u32 wrapping arithmetic mirrors the reference's release-mode u32 arithmetic: for valid
    /// inputs (index < index_count) it is identical to non-wrapping math, so out-of-range indices
    /// produce the same (garbage but deterministic) values as the reference instead of panicking.
    pub fn get(self: *ComputeShuffledIndex, index: u32) u32 {
        const index_count = self.index_count;
        var permuted: u32 = index;
        for (0..self.rounds) |round| {
            const round_byte: u8 = @truncate(round);
            const pivot = self.pivots[round_byte];
            const flip = (pivot +% index_count -% permuted) % index_count;
            const position = @max(permuted, flip);
            self.source_buffer[SEED_SIZE] = round_byte;
            std.mem.writeInt(u32, self.source_buffer[PIVOT_VIEW_SIZE..][0..POSITION_WINDOW_SIZE], position / 256, .little);
            var source: [sha256.digest_length]u8 = undefined;
            sha256.hash(&self.source_buffer, &source);

            const bit = (source[position % 256 / 8] >> @intCast(position % 8)) & 1;
            permuted = if (bit == 1) flip else permuted;
        }
        return permuted;
    }
};

test {
    _ = @import("root_test.zig");
}
