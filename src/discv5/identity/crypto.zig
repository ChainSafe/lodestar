//! secp256k1 primitives for the v4 identity scheme. Signing is deterministic and produces
//! low-S signatures without the high-S malleable counterpart.

const std = @import("std");

const Secp256k1 = std.crypto.ecc.Secp256k1;
const Ecdsa = std.crypto.sign.ecdsa.EcdsaSecp256k1Sha256;
const scalar_order = Secp256k1.scalar.field_order;
const half_scalar_order = scalar_order / 2;

pub const Error = error{
    EcdhFailed,
    InvalidPublicKey,
    InvalidSecretKey,
    InvalidSignature,
    SigningFailed,
};

pub const KeyPair = Ecdsa.KeyPair;
pub const PublicKey = Ecdsa.PublicKey;

pub fn keyPairFromSecret(secret: *const [32]u8) Error!KeyPair {
    Secp256k1.scalar.rejectNonCanonical(secret.*, .big) catch return error.InvalidSecretKey;
    var secret_key = Ecdsa.SecretKey.fromBytes(secret.*) catch
        return error.InvalidSecretKey;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&secret_key));
    return KeyPair.fromSecretKey(secret_key) catch return error.InvalidSecretKey;
}

pub fn compressedPublicKey(key_pair: *const KeyPair) [33]u8 {
    return key_pair.public_key.toCompressedSec1();
}

pub fn uncompressedPublicKey(compressed: *const [33]u8) Error![65]u8 {
    const public_key = Ecdsa.PublicKey.fromSec1(compressed) catch
        return error.InvalidPublicKey;
    return public_key.toUncompressedSec1();
}

pub fn ecdh(public_key: *const [33]u8, key_pair: *const KeyPair) Error![33]u8 {
    const peer = Secp256k1.fromSec1(public_key) catch return error.InvalidPublicKey;
    var secret = key_pair.secret_key.toBytes();
    defer std.crypto.secureZero(u8, &secret);
    var shared = peer.mul(secret, .big) catch return error.EcdhFailed;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&shared));
    return shared.toCompressedSec1();
}

pub fn sign(digest: *const [32]u8, key_pair: *const KeyPair) Error![64]u8 {
    const signature = key_pair.signPrehashed(digest.*, null) catch return error.SigningFailed;
    return signature.r ++ canonicalLowS(signature.s);
}

/// Rejects high-S signatures, since a third party could otherwise re-encode a valid one.
pub fn verify(
    digest: *const [32]u8,
    signature: *const [64]u8,
    public_key: *const [33]u8,
) Error!void {
    _ = try verifyAndDecode(digest, signature, public_key);
}

/// Returns the authenticated public point so identity derivation need not decode it again.
pub fn verifyAndDecode(digest: *const [32]u8, signature: *const [64]u8, public_key: *const [33]u8) Error!PublicKey {
    const s = std.mem.readInt(u256, signature[32..64], .big);
    if (s == 0 or s > half_scalar_order) return error.InvalidSignature;
    const key = PublicKey.fromSec1(public_key) catch return error.InvalidPublicKey;
    const parsed = Ecdsa.Signature.fromBytes(signature.*);
    parsed.verifyPrehashed(digest.*, key) catch return error.InvalidSignature;
    return key;
}

pub fn canonicalLowS(encoded: [32]u8) [32]u8 {
    const value = std.mem.readInt(u256, &encoded, .big);
    std.debug.assert(value > 0 and value < scalar_order);
    if (value <= half_scalar_order) return encoded;
    var low: [32]u8 = undefined;
    std.mem.writeInt(u256, &low, scalar_order - value, .big);
    return low;
}

comptime {
    std.debug.assert(@sizeOf(KeyPair) <= 256);
}

test {
    _ = @import("crypto_test.zig");
}
