const std = @import("std");
const crypto = @import("crypto.zig");

const curve_order: u256 = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;

test "secret keys of zero and the curve order are rejected while one and order minus one load" {
    try std.testing.expectError(error.InvalidSecretKey, crypto.keyPairFromSecret(&scalarBytes(0)));
    try std.testing.expectError(error.InvalidSecretKey, crypto.keyPairFromSecret(&scalarBytes(curve_order)));
    const one = try crypto.keyPairFromSecret(&scalarBytes(1));
    try std.testing.expectEqual(
        hexBytes(33, "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
        one.public_key.toCompressedSec1(),
    );
    const last = try crypto.keyPairFromSecret(&scalarBytes(curve_order - 1));
    try std.testing.expectEqual(
        hexBytes(33, "0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
        last.public_key.toCompressedSec1(),
    );
}

test "secret keys above the curve order are rejected at load" {
    for ([_]u256{ curve_order + 1, std.math.maxInt(u256) }) |scalar| {
        try std.testing.expectError(error.InvalidSecretKey, crypto.keyPairFromSecret(&scalarBytes(scalar)));
    }
}

test "verify rejects signature scalars outside the curve order and the high-S counterpart" {
    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "fb757dc581730490a1d7a00deea65e9b1936924caaea8f44d476014856b68736"));
    const public_key = key_pair.public_key.toCompressedSec1();
    const digest: [32]u8 = @splat(0x42);
    const signature = try crypto.sign(&digest, &key_pair);
    _ = try crypto.verify(&digest, &signature, &public_key);

    for ([_]u256{ 0, curve_order, std.math.maxInt(u256) }, 0..) |scalar, index| {
        errdefer std.debug.print("scalar case {d}\n", .{index});
        var bad_r = signature;
        bad_r[0..32].* = scalarBytes(scalar);
        try std.testing.expectError(error.InvalidSignature, crypto.verify(&digest, &bad_r, &public_key));
        var bad_s = signature;
        bad_s[32..64].* = scalarBytes(scalar);
        try std.testing.expectError(error.InvalidSignature, crypto.verify(&digest, &bad_s, &public_key));
    }

    var high_s = signature;
    high_s[32..64].* = scalarBytes(curve_order - std.mem.readInt(u256, signature[32..64], .big));
    try std.testing.expectError(error.InvalidSignature, crypto.verify(&digest, &high_s, &public_key));
}

test "ECDH rejects a public key with an invalid prefix or an x coordinate off the curve" {
    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "fb757dc581730490a1d7a00deea65e9b1936924caaea8f44d476014856b68736"));
    var bad_prefix = hexBytes(33, "039961e4c2356d61bedb83052c115d311acb3a96f5777296dcf297351130266231");
    _ = try crypto.ecdh(&bad_prefix, &key_pair);
    bad_prefix[0] = 0x05;
    try std.testing.expectError(error.InvalidPublicKey, crypto.ecdh(&bad_prefix, &key_pair));

    const off_curve = [_]u8{0x02} ++ scalarBytes(5);
    try std.testing.expectError(error.InvalidPublicKey, crypto.ecdh(&off_curve, &key_pair));
    try std.testing.expectError(error.InvalidPublicKey, crypto.uncompressedPublicKey(&off_curve));
}

fn scalarBytes(value: u256) [32]u8 {
    var result: [32]u8 = undefined;
    std.mem.writeInt(u256, &result, value, .big);
    return result;
}

fn hexBytes(comptime length: usize, comptime encoded: []const u8) [length]u8 {
    var result: [length]u8 = undefined;
    _ = std.fmt.hexToBytes(&result, encoded) catch unreachable;
    return result;
}
