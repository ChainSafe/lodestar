//! Helpers of the post-quantum keys from Izar: leanXMSS signatures, VRF proofs and the
//! derivation of keys named by deposits and execution layer requests.

const std = @import("std");
const c = @import("constants");
const Shake256 = std.crypto.hash.sha3.Shake256;
const xmss = @import("xmss");
const leanvm = @import("leanvm");

pub const XmssPubkey = [c.XMSS_PUBKEY_SIZE]u8;
pub const XmssSignature = [c.XMSS_SIGNATURE_SIZE]u8;
pub const VrfValue = [c.VRF_VALUE_SIZE]u8;
pub const VrfProof = [c.VRF_TREE_DEPTH + 1]VrfValue;

const deposit_prefix: [c.XMSS_DEPOSIT_PREFIX_LENGTH]u8 = @splat(0);

/// The first `out.len` bytes of the SHAKE256 output of the concatenation of `parts`.
pub fn shake256(out: []u8, parts: []const []const u8) void {
    var hasher = Shake256.init(.{});
    for (parts) |part| hasher.update(part);
    hasher.squeeze(out);
}

fn shake256Digest(parts: []const []const u8) [c.XMSS_PUBKEY_SIZE]u8 {
    var out: [c.XMSS_PUBKEY_SIZE]u8 = undefined;
    shake256(&out, parts);
    return out;
}

/// The message leanXMSS signs for a signing root: the root padded with zero bytes.
pub fn xmssMessage(signing_root: *const [32]u8) [c.XMSS_MESSAGE_SIZE]u8 {
    return signing_root.* ++ @as([c.XMSS_MESSAGE_SIZE - 32]u8, @splat(0));
}

/// True only if `signature` is `pubkey`'s over the message of `signing_root`, at the leaf it carries.
pub fn xmssVerify(pubkey: *const XmssPubkey, signing_root: *const [32]u8, signature: *const XmssSignature) bool {
    const message = xmssMessage(signing_root);
    return xmss.verify(pubkey, &message, signature);
}

/// A compressed BLS public key always has the top bit of its first byte set, so it never starts
/// with the zero prefix that names an XMSS key.
pub fn isLegacyPubkey(pubkey: *const [48]u8) bool {
    return !std.mem.eql(u8, pubkey[0..c.XMSS_DEPOSIT_PREFIX_LENGTH], &deposit_prefix);
}

/// How a deposit or an execution layer request names an XMSS public key.
pub fn requestPubkey(pubkey: *const XmssPubkey) [48]u8 {
    return deposit_prefix ++ pubkey.*;
}

/// The XMSS public key that a request names. The caller has checked it is not legacy, or does
/// not care: a legacy key cannot match a registered XMSS key.
pub fn requestXmssPubkey(pubkey: *const [48]u8) XmssPubkey {
    return pubkey[c.XMSS_DEPOSIT_PREFIX_LENGTH..48].*;
}

pub fn computeLegacyXmssPubkey(pubkey: *const [48]u8) XmssPubkey {
    return shake256Digest(&.{ pubkey, &.{c.LEGACY_XMSS_PUBKEY_DOMAIN} });
}

pub fn computeLegacyVrfRoot(pubkey: *const [48]u8) VrfValue {
    var out: VrfValue = undefined;
    shake256(&out, &.{ pubkey, &.{c.LEGACY_VRF_ROOT_DOMAIN} });
    return out;
}

/// The XMSS public key that a builder deposit naming `pubkey` is for.
pub fn computeDepositPubkey(pubkey: *const [48]u8) XmssPubkey {
    if (isLegacyPubkey(pubkey)) return computeLegacyXmssPubkey(pubkey);
    return requestXmssPubkey(pubkey);
}

/// The XMSS public key that a validator deposit naming `pubkey` with `withdrawal_credentials` is
/// for. A legacy key is bound to its withdrawal credentials, so an earlier deposit with other
/// credentials cannot take it.
pub fn computeValidatorDepositPubkey(pubkey: *const [48]u8, withdrawal_credentials: *const [32]u8) XmssPubkey {
    if (isLegacyPubkey(pubkey)) {
        return shake256Digest(&.{ pubkey, withdrawal_credentials, &.{c.LEGACY_DEPOSIT_PUBKEY_DOMAIN} });
    }
    return requestXmssPubkey(pubkey);
}

/// The VRF root of the validator that a deposit creates.
pub fn computeDepositVrfRoot(pubkey: *const [48]u8, signature: *const [96]u8) VrfValue {
    if (isLegacyPubkey(pubkey)) return computeLegacyVrfRoot(pubkey);
    return signature[0..c.VRF_VALUE_SIZE].*;
}

pub fn computeVrfLeaf(secret: *const VrfValue, index: u64) VrfValue {
    var index_bytes: [8]u8 = undefined;
    std.mem.writeInt(u64, &index_bytes, index, .little);
    var out: VrfValue = undefined;
    shake256(&out, &.{ c.VRF_LEAF_DOMAIN, secret, &index_bytes });
    return out;
}

/// Checks that `proof` reveals the secret that the leaf at index `slot` of the tree under
/// `vrf_root` commits to.
pub fn isValidVrfProof(vrf_root: *const VrfValue, slot: u64, proof: *const VrfProof) bool {
    var value = computeVrfLeaf(&proof[0], slot);
    for (proof[1..], 0..) |*sibling, height| {
        const is_right = (slot >> @intCast(height)) & 1 == 1;
        var next: VrfValue = undefined;
        if (is_right) shake256(&next, &.{ sibling, &value }) else shake256(&next, &.{ &value, sibling });
        value = next;
    }
    return std.mem.eql(u8, &value, vrf_root);
}

/// A claim that `public_key` signed `message`, the unit a leanVM proof of attestations proves.
pub const Claim = leanvm.xmss.Claim;

/// The claim that the validator with `public_key` signed `signing_root`.
pub fn attestationClaim(public_key: *const XmssPubkey, signing_root: *const [32]u8) Claim {
    return .{ .public_key = public_key.*, .message = xmssMessage(signing_root) };
}

/// Checks that `proof` proves a signature for every claim. Sorts `claims` and drops duplicates: a
/// leanVM proof is of a set of claims, at leaves it does not record.
pub fn verifyAttestationProof(claims: []Claim, proof: []const u8) error{Unavailable}!bool {
    std.mem.sortUnstable(Claim, claims, {}, Claim.lessThan);
    var len: usize = 0;
    for (claims) |claim| {
        if (len > 0 and std.mem.eql(u8, std.mem.asBytes(&claims[len - 1]), std.mem.asBytes(&claim))) continue;
        claims[len] = claim;
        len += 1;
    }
    if (len == 0) return proof.len == 0;

    const decoded = leanvm.Proof.fromBytes(proof, claims[0..len]) catch |err| switch (err) {
        error.Unavailable => return error.Unavailable,
        else => return false,
    };
    defer decoded.deinit();
    decoded.verify() catch |err| switch (err) {
        error.Unavailable => return error.Unavailable,
        else => return false,
    };
    return true;
}

test {
    _ = @import("pq_test.zig");
}
