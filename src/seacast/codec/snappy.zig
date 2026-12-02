//! Snappy's block format (`encoding` 1 of a descriptor, seacast-lite.md 1),
//! by the repository's snappy dependency. Every call works on the caller's
//! slices.
//!
//! Memory. `compress` has the library allocate its working memory, some 200
//! KiB, and free it before it returns: a publisher's call. `decompress` and
//! `decompressedLen`, a receiver's, allocate nothing.

const std = @import("std");
const assert = std.debug.assert;

const raw = @import("snappy").raw;

/// The most bytes the compression of `len` bytes takes.
pub fn maxCompressedLen(len: usize) usize {
    return raw.maxCompressedLength(len);
}

/// Compresses `input` into `out`, of at least `maxCompressedLen(input.len)`
/// bytes. Returns the bytes written.
pub fn compress(input: []const u8, out: []u8) usize {
    assert(out.len >= maxCompressedLen(input.len));
    return raw.compress(input, out) catch unreachable;
}

/// The length `compressed` says it decompresses to. Null: it says none.
/// `compressed` may be a peer's.
pub fn decompressedLen(compressed: []const u8) ?usize {
    return raw.uncompressedLength(compressed) catch null;
}

/// Decompresses `compressed` into `out`. Returns the bytes written. Null:
/// it is not a block, or decompresses to more than `out` holds.
/// `compressed` may be a peer's.
pub fn decompress(compressed: []const u8, out: []u8) ?usize {
    const len = decompressedLen(compressed) orelse return null;
    if (len > out.len) return null;
    const written = raw.uncompress(compressed, out[0..len]) catch return null;
    assert(written == len);
    return written;
}

test {
    _ = @import("snappy_test.zig");
}
