//! Bodies and a compressor for the tests of the codec, the same as the
//! generator of the blueprint's vectors has them.

const std = @import("std");
const assert = std.debug.assert;

/// `body[i] = (31 i) mod 251`.
pub fn fillLinear(body: []u8) void {
    for (body, 0..) |*byte, i| byte.* = @intCast(@as(u64, i) * 31 % 251);
}

/// `body[i] = (i / 7) mod 251`: the body of the groups Prysm built.
pub fn fillSteps(body: []u8) void {
    for (body, 0..) |*byte, i| byte.* = @intCast(i / 7 % 251);
}

/// Bytes that do not compress: the low bytes of a xorshift.
pub fn fillNoise(body: []u8) void {
    var x: u64 = 0x9e37_79b9_7f4a_7c15;
    for (body) |*byte| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        byte.* = @truncate(x);
    }
}

const literal_block: usize = 1 << 16;

pub fn literalLen(len: usize) usize {
    return 5 + len + 3 * (len / literal_block + 1);
}

/// A snappy block of literals alone, of at most 64 KiB each: what any
/// decoder reads, and what any implementation writes the same.
pub fn literalCompress(input: []const u8, out: []u8) usize {
    assert(out.len >= literalLen(input.len));
    var at: usize = 0;
    var rest = input.len;
    while (rest >= 0x80) : (rest >>= 7) {
        out[at] = @as(u8, @truncate(rest)) | 0x80;
        at += 1;
    }
    out[at] = @intCast(rest);
    at += 1;
    var from: usize = 0;
    while (from < input.len) {
        const part = input[from..@min(input.len, from + literal_block)];
        const tag = part.len - 1;
        if (tag < 60) {
            out[at] = @intCast(tag << 2);
            at += 1;
        } else if (tag < 256) {
            out[at] = 60 << 2;
            out[at + 1] = @intCast(tag);
            at += 2;
        } else {
            out[at] = 61 << 2;
            std.mem.writeInt(u16, out[at + 1 ..][0..2], @intCast(tag), .little);
            at += 3;
        }
        @memcpy(out[at..][0..part.len], part);
        at += part.len;
        from += part.len;
    }
    return at;
}
