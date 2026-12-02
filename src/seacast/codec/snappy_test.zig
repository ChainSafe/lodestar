const std = @import("std");
const testing = std.testing;

const snappy = @import("snappy.zig");

test "a block round trips, and what is not a block is refused" {
    var body: [5000]u8 = undefined;
    for (&body, 0..) |*byte, i| byte.* = @truncate(i / 7 % 13);
    var compressed: [6000]u8 = undefined;
    try testing.expect(snappy.maxCompressedLen(body.len) <= compressed.len);
    const len = snappy.compress(&body, &compressed);
    try testing.expect(len < body.len);
    try testing.expectEqual(@as(?usize, body.len), snappy.decompressedLen(compressed[0..len]));

    var out: [5000]u8 = undefined;
    try testing.expectEqual(@as(?usize, body.len), snappy.decompress(compressed[0..len], &out));
    try testing.expectEqualSlices(u8, &body, &out);

    try testing.expectEqual(@as(?usize, null), snappy.decompress(compressed[0..len], out[0 .. body.len - 1]));
    try testing.expectEqual(@as(?usize, null), snappy.decompress(compressed[0 .. len - 1], &out));
    try testing.expectEqual(@as(?usize, null), snappy.decompress(&.{}, &out));
    try testing.expectEqual(@as(?usize, null), snappy.decompressedLen(&.{ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff }));
    // A length the bytes do not bear out.
    try testing.expectEqual(@as(?usize, null), snappy.decompress(&.{ 0x80, 0x20, 0x00, 0x41 }, &out));
}

test "a block of garbage never decompresses past its bound" {
    var prng = std.Random.DefaultPrng.init(0x5a);
    const random = prng.random();
    var out: [4096 + 1]u8 = undefined;
    var garbage: [512]u8 = undefined;
    for (0..2000) |_| {
        const len = random.uintLessThan(usize, garbage.len);
        random.bytes(garbage[0..len]);
        out[4096] = 0xaa;
        if (snappy.decompress(garbage[0..len], out[0..4096])) |written| try testing.expect(written <= 4096);
        try testing.expectEqual(@as(u8, 0xaa), out[4096]);
    }
}
