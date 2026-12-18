//! The sponge construction shared by Keccak-256 and SHAKE256.
//!
//! Each pass hashes up to `width` messages in parallel. Equal input and
//! output lengths keep the states in lockstep during absorption and squeezing.
//!
//! Keccak-256 and SHAKE256 use the same sponge with different delimited suffixes.
//!
//! build.zig compiles a copy of this file as one module for each row of its
//! `keccak_rows`, with the row's `width` and CPU features.

const std = @import("std");
const native_endian = @import("builtin").cpu.arch.endian();
const assert = std.debug.assert;
const permutation = @import("permute.zig");

/// Inputs hashed at once.
pub const width = permutation.width;

const Word = permutation.Word;

/// Bytes absorbed or squeezed per permutation.
const rate = 136;

/// Hashes a nonempty slice of inputs, `width` at a time, with one output per input.
/// `delimiter` is 0x01 for Keccak-256 and 0x1f for SHAKE256.
pub fn hashMany(
    comptime delimiter: u8,
    comptime in_len: usize,
    comptime out_len: usize,
    inputs: []const [in_len]u8,
    outputs: [][out_len]u8,
) void {
    comptime assert(out_len >= 1);
    assert(inputs.len == outputs.len);
    assert(inputs.len > 0);
    var state: [25]Word = undefined;
    defer std.crypto.secureZero(Word, &state);
    var done: usize = 0;
    while (done < inputs.len) {
        const count = @min(inputs.len - done, width);
        // When fewer than `width` inputs are left, the idle states hash the first of them again
        // and write the same output.
        var of_state: [width]*const [in_len]u8 = undefined;
        var to_state: [width]*[out_len]u8 = undefined;
        inline for (0..width) |k| {
            of_state[k] = &inputs[done + if (k < count) k else 0];
            to_state[k] = &outputs[done + if (k < count) k else 0];
        }
        absorb(delimiter, in_len, &of_state, &state);
        squeeze(out_len, &to_state, &state);
        done += count;
    }
}

/// Zeroes the states, then absorbs input k and its padding into state k.
fn absorb(
    comptime delimiter: u8,
    comptime in_len: usize,
    inputs: *const [width]*const [in_len]u8,
    state: *[25]Word,
) void {
    state.* = @splat(splat(0));
    for (0..in_len / rate) |block| {
        xorIn(in_len, inputs, block * rate, rate, state);
        permutation.permute(state);
    }
    // Padding takes at least one byte, so an input that fills its last block gets one more block.
    const rest_len = in_len % rate;
    xorIn(in_len, inputs, in_len - rest_len, rest_len, state);
    state[rest_len / 8] ^= splat(@as(u64, delimiter) << (8 * (rest_len % 8)));
    state[rate / 8 - 1] ^= splat(0x80 << 56);
    permutation.permute(state);
}

/// XORs the `len` bytes at `offset` of input k into the first words of state k.
fn xorIn(
    comptime in_len: usize,
    inputs: *const [width]*const [in_len]u8,
    offset: usize,
    comptime len: usize,
    state: *[25]Word,
) void {
    comptime var at: usize = 0;
    inline while (at < len) : (at += 8 * width) {
        const take: usize = @min(8 * width, len - at);
        var of_input: [width]Word = undefined;
        inline for (0..width) |k| {
            of_input[k] = loadWords(take, inputs[k][offset + at ..][0..take]);
        }
        const of_word = transpose(of_input);
        inline for (0..(take + 7) / 8) |j| state[at / 8 + j] ^= of_word[j];
    }
}

/// Squeezes output k from state k.
fn squeeze(
    comptime out_len: usize,
    outputs: *const [width]*[out_len]u8,
    state: *[25]Word,
) void {
    const last_len = (out_len - 1) % rate + 1;
    for (0..(out_len - last_len) / rate) |block| {
        copyOut(out_len, outputs, block * rate, rate, state);
        permutation.permute(state);
    }
    copyOut(out_len, outputs, out_len - last_len, last_len, state);
}

/// Copies the first `len` bytes of state k to `offset` of output k.
fn copyOut(
    comptime out_len: usize,
    outputs: *const [width]*[out_len]u8,
    offset: usize,
    comptime len: usize,
    state: *const [25]Word,
) void {
    comptime var at: usize = 0;
    inline while (at < len) : (at += 8 * width) {
        const take: usize = @min(8 * width, len - at);
        var of_word: [width]Word = undefined;
        inline for (0..(take + 7) / 8) |j| of_word[j] = state[at / 8 + j];
        const of_output = transpose(of_word);
        inline for (0..width) |k| {
            storeWords(take, of_output[k], outputs[k][offset + at ..][0..take]);
        }
    }
}

/// Returns `bytes` as little-endian words, zero-padded to `width` words.
inline fn loadWords(comptime len: usize, bytes: *const [len]u8) Word {
    if (native_endian == .little and len == 8 * width) {
        // Not `@bitCast`: from a byte array, LLVM copies one byte at a time.
        return fromArray(std.mem.bytesAsValue([width]u64, bytes).*);
    }
    var words: [width]u64 = @splat(0);
    inline for (0..len / 8) |j| {
        words[j] = std.mem.readInt(u64, bytes[8 * j ..][0..8], .little);
    }
    if (len % 8 != 0) {
        var last: [8]u8 = @splat(0);
        last[0 .. len % 8].* = bytes[len - len % 8 ..].*;
        words[len / 8] = std.mem.readInt(u64, &last, .little);
    }
    return fromArray(words);
}

/// Writes the first `len` bytes of the little-endian `words` to `bytes`.
inline fn storeWords(comptime len: usize, words: Word, bytes: *[len]u8) void {
    if (native_endian == .little and len == 8 * width) {
        std.mem.bytesAsValue([width]u64, bytes).* = toArray(words);
        return;
    }
    const array: [width]u64 = toArray(words);
    inline for (0..len / 8) |j| {
        std.mem.writeInt(u64, bytes[8 * j ..][0..8], array[j], .little);
    }
    if (len % 8 != 0) {
        var last: [8]u8 = undefined;
        std.mem.writeInt(u64, &last, array[len / 8], .little);
        bytes[len - len % 8 ..].* = last[0 .. len % 8].*;
    }
}

inline fn splat(word: u64) Word {
    return if (width == 1) word else @splat(word);
}

inline fn fromArray(words: [width]u64) Word {
    return if (width == 1) words[0] else words;
}

inline fn toArray(words: Word) [width]u64 {
    return if (width == 1) .{words} else words;
}

/// Element j of vector k becomes element k of vector j. Each of the log2(width) steps interleaves
/// vector i with vector i + width / 2, low halves then high halves.
fn transpose(vectors: [width]Word) [width]Word {
    comptime assert(std.math.isPowerOfTwo(width));
    const half = width / 2;
    const low, const high = comptime masks: {
        var low: [width]i32 = undefined;
        var high: [width]i32 = undefined;
        for (0..half) |i| {
            low[2 * i] = i;
            low[2 * i + 1] = ~@as(i32, i);
            high[2 * i] = half + i;
            high[2 * i + 1] = ~@as(i32, half + i);
        }
        break :masks .{ low, high };
    };
    var current = vectors;
    inline for (0..comptime std.math.log2_int(usize, width)) |_| {
        var next: [width]Word = undefined;
        inline for (0..half) |i| {
            next[2 * i] = @shuffle(u64, current[i], current[i + half], low);
            next[2 * i + 1] = @shuffle(u64, current[i], current[i + half], high);
        }
        current = next;
    }
    return current;
}
