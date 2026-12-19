//! Helpers of the post-quantum keys from Izar: leanXMSS signatures and VRF proofs.

const std = @import("std");
const c = @import("constants");
const Shake256 = std.crypto.hash.sha3.Shake256;
const xmss = @import("xmss");

pub const XmssPubkey = [c.XMSS_PUBKEY_SIZE]u8;
pub const XmssSignature = [c.XMSS_SIGNATURE_SIZE]u8;
pub const VrfValue = [c.VRF_VALUE_SIZE]u8;
pub const VrfProof = [c.VRF_TREE_DEPTH + 1]VrfValue;

/// The first `out.len` bytes of the SHAKE256 output of the concatenation of `parts`.
pub fn shake256(out: []u8, parts: []const []const u8) void {
    var hasher = Shake256.init(.{});
    for (parts) |part| hasher.update(part);
    hasher.squeeze(out);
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

test {
    _ = @import("pq_test.zig");
}
