//! Keccak-f[1600] (FIPS 202 section 3) on `width` states at once.

/// States permuted at once, set per row by `keccak_rows` in build.zig.
pub const width: usize = @import("options").width;

/// One word of every state. At width 1 it is a plain `u64`: LLVM keeps a `@Vector(1, u64)` in
/// vector registers on aarch64, which is slower, and Zig's own x86_64 backend makes it 16 bytes.
pub const Word = if (width == 1) u64 else @Vector(width, u64);

const round_constants = [24]u64{
    0x0000000000000001, 0x0000000000008082, 0x800000000000808a, 0x8000000080008000,
    0x000000000000808b, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008a, 0x0000000000000088, 0x0000000080008009, 0x000000008000000a,
    0x000000008000808b, 0x800000000000008b, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800a, 0x800000008000000a,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
};

/// `state[x + 5y]` is word (x, y) of every state. No step moves data between states.
pub inline fn permute(state: *[25]Word) void {
    const rho = [25]u6{
        0,  1,  62, 28, 27,
        36, 44, 6,  55, 20,
        3,  10, 43, 25, 39,
        41, 45, 15, 21, 8,
        18, 2,  61, 56, 14,
    };
    var a = state.*;

    for (round_constants) |round_constant| {
        var parity: [5]Word = undefined;
        inline for (0..5) |x| {
            parity[x] = a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20];
        }
        var b: [25]Word = undefined;
        inline for (0..5) |x| {
            const theta = parity[(x + 4) % 5] ^ rotateLeft(parity[(x + 1) % 5], 1);
            inline for (0..5) |y| {
                const i = x + 5 * y;
                b[y + 5 * ((2 * x + 3 * y) % 5)] = rotateLeft(a[i] ^ theta, rho[i]);
            }
        }
        inline for (0..5) |y| {
            const row = b[5 * y ..][0..5];
            inline for (0..5) |x| {
                a[5 * y + x] = row[x] ^ (~row[(x + 1) % 5] & row[(x + 2) % 5]);
            }
        }
        if (width == 1) {
            a[0] ^= round_constant;
        } else {
            // Not `@splat`: in Debug builds, Zig 0.17.1's x86_64 backend stores a splat wider
            // than 32 bytes with aligned moves while the stack is only aligned to 16, and faults.
            inline for (0..width) |k| a[0][k] ^= round_constant;
        }
    }

    state.* = a;
}

/// Like `std.math.rotl`. std is compiled without the row's CPU features, so vectors cannot be
/// passed to it.
inline fn rotateLeft(word: Word, comptime count: u6) Word {
    if (width == 1) return (word << count) | (word >> -%count);
    const left: @Vector(width, u6) = @splat(count);
    const right: @Vector(width, u6) = @splat(-%count);
    return (word << left) | (word >> right);
}
