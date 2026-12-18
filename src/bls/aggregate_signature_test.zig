//! Tests for `AggregateSignature.zig`.

const std = @import("std");
const AggregateSignature = @import("AggregateSignature.zig");
const SecretKey = @import("SecretKey.zig");
const Signature = @import("root.zig").Signature;
const DST = @import("root.zig").DST;

const sig_count = 5;

fn testSignatures() ![sig_count]Signature {
    var sigs: [sig_count]Signature = undefined;
    const signing_root: [32]u8 = @splat(0x42);
    for (&sigs, 0..) |*sig, i| {
        var ikm: [32]u8 = @splat(0x5a);
        ikm[0] = @intCast(i);
        sig.* = (try SecretKey.keyGen(&ikm, null)).sign(&signing_root, DST, null);
    }
    return sigs;
}

test "fromSignature and add should match aggregate" {
    const sigs = try testSignatures();

    for (1..sig_count + 1) |count| {
        const expected = try AggregateSignature.aggregate(sigs[0..count], true);

        var agg_sig = AggregateSignature.fromSignature(&sigs[0]);
        for (sigs[1..count]) |*sig| agg_sig.add(sig);

        try std.testing.expectEqualSlices(
            u8,
            &expected.toSignature().compress(),
            &agg_sig.toSignature().compress(),
        );
    }

    // Adding a signature to itself takes the doubling path.
    var doubled = AggregateSignature.fromSignature(&sigs[0]);
    doubled.add(&sigs[0]);
    const expected_doubled = try AggregateSignature.aggregate(&.{ sigs[0], sigs[0] }, false);
    try std.testing.expectEqualSlices(
        u8,
        &expected_doubled.toSignature().compress(),
        &doubled.toSignature().compress(),
    );
}
