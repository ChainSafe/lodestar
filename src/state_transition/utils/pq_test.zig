const std = @import("std");
const c = @import("constants");
const pq = @import("pq.zig");

fn hex(comptime s: []const u8) [s.len / 2]u8 {
    var out: [s.len / 2]u8 = undefined;
    _ = std.fmt.hexToBytes(&out, s) catch unreachable;
    return out;
}

// Reference values computed with Python's hashlib.shake_256 from the spec formulas: a tree with
// leaves 0 to 3 of seed 0x00..0x1f populated and zero leaves elsewhere.
const root = hex("01fa74333b88c3a5ec0d7d7c28000dfe3d4add9b62bcdbf47fe0dfc6c649f05636ab6a5a08380f4b");
const secret_2 = hex("47212274c5ffbb655bcea0525b00aa1e372f55e1f8bc85291881b29f3a533842a58a3cb0cdb0a156");
const leaf_3 = hex("52a123829e5b72ff28470d99fbc5d7d3662c490c2e17d3247840aba2e68fed80fb5b05f2e11dc3ac");
const node_1_0 = hex("0456dde48c593440beeec432154f914ae2d5d82f69bad5961cdcfbdcafb6a2bd8f3d6cb23766a04a");

fn proofOfSlot2() pq.VrfProof {
    var proof: pq.VrfProof = undefined;
    proof[0] = secret_2;
    proof[1] = leaf_3;
    proof[2] = node_1_0;
    var zero: pq.VrfValue = @splat(0);
    for (0..c.VRF_TREE_DEPTH) |height| {
        if (height >= 2) proof[height + 1] = zero;
        var next: pq.VrfValue = undefined;
        pq.shake256(&next, &.{ &zero, &zero });
        zero = next;
    }
    return proof;
}

test "VRF proof opens its slot only" {
    var proof = proofOfSlot2();
    try std.testing.expect(pq.isValidVrfProof(&root, 2, &proof));
    try std.testing.expect(!pq.isValidVrfProof(&root, 3, &proof));
    try std.testing.expect(!pq.isValidVrfProof(&root, 2 + (1 << 31), &proof));
    proof[0][0] ^= 1;
    try std.testing.expect(!pq.isValidVrfProof(&root, 2, &proof));
}

test "legacy keys are derived with SHAKE256" {
    var bls_pubkey: [48]u8 = undefined;
    for (&bls_pubkey, 0..) |*b, i| b.* = @intCast(i);
    bls_pubkey[0] = 0xa0;
    var withdrawal_credentials: [32]u8 = @splat(0);
    withdrawal_credentials[0] = 2;
    for (withdrawal_credentials[12..], 0..) |*b, i| b.* = @intCast(i);

    try std.testing.expect(pq.isLegacyPubkey(&bls_pubkey));
    try std.testing.expectEqualSlices(u8, &hex("b252831b81777106bf80818c04f7a210c93cc2102ef1eeef9716e0ab8a15e7e6c44eefeee9830f12"), &pq.computeDepositPubkey(&bls_pubkey));
    try std.testing.expectEqualSlices(u8, &hex("b4173b0d987704d7d6c3fa0b66c37c57e93fd68eddfa6e15d219ca2458823df5a57e5630435ae6e1"), &pq.computeLegacyVrfRoot(&bls_pubkey));
    try std.testing.expectEqualSlices(u8, &hex("1ebca8ca2b756376e0e44dadcfc25fecdc6847f48988c41bc64c22188423a65b17405a0273293a87"), &pq.computeValidatorDepositPubkey(&bls_pubkey, &withdrawal_credentials));

    const xmss_pubkey: pq.XmssPubkey = @splat(7);
    const request = pq.requestPubkey(&xmss_pubkey);
    try std.testing.expect(!pq.isLegacyPubkey(&request));
    try std.testing.expectEqualSlices(u8, &xmss_pubkey, &pq.computeValidatorDepositPubkey(&request, &withdrawal_credentials));
}
