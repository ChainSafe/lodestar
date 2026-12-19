const std = @import("std");
const scheme = @import("xmss");
const leanvm = @import("root.zig");
const xmss = leanvm.xmss;

test "sign, aggregate, verify" {
    if (!leanvm.available) {
        try std.testing.expectError(error.Unavailable, leanvm.setup());
        return;
    }
    const allocator = std.testing.allocator;
    try std.testing.expect(leanvm.cpuSupported());
    try leanvm.setup();
    try std.testing.expect(try leanvm.protocolVersion() > 0);

    // Three signatures by two keys over two messages, the keys over a few leaves only.
    var first = try scheme.SecretKey.generatePruned(&@splat(1), 0, 15);
    defer first.deinit();
    var second = try scheme.SecretKey.generatePruned(&@splat(2), 0, 15);
    defer second.deinit();

    const message_a: xmss.Message = @splat(0xaa);
    const message_b: xmss.Message = @splat(0xbb);
    const signed = [_]xmss.Signed{
        .{ .public_key = first.publicKey(), .message = message_a, .signature = try first.sign(&message_a, 7) },
        .{ .public_key = second.publicKey(), .message = message_a, .signature = try second.sign(&message_a, 7) },
        .{ .public_key = first.publicKey(), .message = message_b, .signature = try first.sign(&message_b, 8) },
    };
    for (&signed) |*s| try std.testing.expect(scheme.verify(&s.public_key, &s.message, &s.signature));

    // Two leaves, then a root over both, onto the wire and back.
    const left = try leanvm.aggregate(.{ .signed = signed[0..2] }, 2);
    defer left.deinit();
    const right = try leanvm.aggregate(.{ .signed = signed[2..] }, 2);
    defer right.deinit();
    const root = try leanvm.aggregate(.{ .children = &.{ left, right } }, 2);
    defer root.deinit();

    const claims = try root.claims(allocator);
    defer allocator.free(claims);
    var expected: [signed.len]xmss.Claim = undefined;
    for (&expected, &signed) |*claim, *s| claim.* = .{ .public_key = s.public_key, .message = s.message };
    std.mem.sort(xmss.Claim, &expected, {}, xmss.Claim.lessThan);
    try std.testing.expectEqualSlices(xmss.Claim, &expected, claims);

    const bytes = try root.toBytes(allocator);
    defer allocator.free(bytes);
    const received = try leanvm.Proof.fromBytes(bytes, claims);
    defer received.deinit();
    try received.verify();

    // The same bytes do not prove one claim fewer, the claims in another order, or a claim of
    // a message its key did not sign.
    const fewer = try leanvm.Proof.fromBytes(bytes, claims[1..]);
    defer fewer.deinit();
    try std.testing.expectError(error.InvalidProof, fewer.verify());
    const unsorted = try leanvm.Proof.fromBytes(bytes, &.{ claims[1], claims[0], claims[2] });
    defer unsorted.deinit();
    try std.testing.expectError(error.InvalidProof, unsorted.verify());
    var wrong = expected;
    wrong[0].message[0] ^= 1;
    std.mem.sort(xmss.Claim, &wrong, {}, xmss.Claim.lessThan);
    const forged_claim = try leanvm.Proof.fromBytes(bytes, &wrong);
    defer forged_claim.deinit();
    try std.testing.expectError(error.InvalidProof, forged_claim.verify());
    try std.testing.expectError(error.MalformedEncoding, leanvm.Proof.fromBytes(bytes[0..7], claims));

    // Narrowing to the claims on one message.
    var on_a: [2]xmss.Claim = undefined;
    var n: usize = 0;
    for (claims) |claim| if (std.mem.eql(u8, &claim.message, &message_a)) {
        on_a[n] = claim;
        n += 1;
    };
    try std.testing.expectEqual(on_a.len, n);
    const narrowed = try leanvm.aggregate(.{ .children = &.{received}, .declare = &on_a }, 2);
    defer narrowed.deinit();
    try narrowed.verify();
    const kept = try narrowed.claims(allocator);
    defer allocator.free(kept);
    try std.testing.expectEqualSlices(xmss.Claim, &on_a, kept);

    try std.testing.expectError(error.InvalidInput, leanvm.aggregate(.{}, 2));
    try std.testing.expectError(error.InvalidInput, leanvm.aggregate(.{ .signed = signed[2..] }, leanvm.max_log_inv_rate + 1));
    try std.testing.expectError(error.InvalidInput, leanvm.aggregate(.{ .signed = signed[2..], .declare = &on_a }, 2));

    // A signature that does not verify is refused before proving.
    var forged = signed[1];
    forged.signature = signed[0].signature;
    try std.testing.expectError(error.InvalidSignature, leanvm.aggregate(.{ .signed = &.{forged} }, 2));
}
