const std = @import("std");
const c = @import("constants");
const vrf = @import("root.zig");

const Shake256 = std.crypto.hash.sha3.Shake256;

fn hex(comptime len: usize, comptime string: []const u8) [len]u8 {
    var out: [len]u8 = undefined;
    _ = std.fmt.hexToBytes(&out, string) catch unreachable;
    return out;
}

fn le64(value: u64) [8]u8 {
    var out: [8]u8 = undefined;
    std.mem.writeInt(u64, &out, value, .little);
    return out;
}

test "shake256 is FIPS 202's, truncated" {
    var out: vrf.Value = undefined;
    vrf.shake256(&out, &.{});
    try std.testing.expectEqual(hex(36, "46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762fd75dc4dd"), out);

    var joined: [100]u8 = undefined;
    var parts: [100]u8 = undefined;
    vrf.shake256(&parts, &.{ "ab", "c" });
    Shake256.hash("abc", &joined, .{});
    try std.testing.expectEqualSlices(u8, &joined, &parts);
}

test "secrets and leaves are the spec's" {
    const seed: vrf.Seed = @splat(7);
    // index, batch, index in batch
    const cases = [_][3]u64{ .{ 5, 0, 5 }, .{ 1023, 0, 1023 }, .{ 1024, 1, 0 }, .{ 3000, 2, 952 } };
    var stream: [36 * 1024]u8 = undefined;
    var batch: [vrf.secret_batch_size]vrf.Value = undefined;
    for (cases) |case| {
        const index, const batch_index, const in_batch = case;
        const offset = 36 * in_batch;
        var secret_stream = Shake256.init(.{});
        secret_stream.update("VRF_SECRET");
        secret_stream.update(&seed);
        secret_stream.update(&le64(batch_index));
        secret_stream.squeeze(stream[0 .. offset + 36]);
        const secret = vrf.computeSecret(&seed, index);
        try std.testing.expectEqualSlices(u8, stream[offset..][0..36], &secret);
        vrf.computeSecretBatch(&seed, batch_index, &batch);
        try std.testing.expectEqual(secret, batch[in_batch]);

        var leaf: vrf.Value = undefined;
        var leaf_hash = Shake256.init(.{});
        leaf_hash.update("VRF_LEAF");
        leaf_hash.update(&secret);
        leaf_hash.update(&le64(index));
        leaf_hash.squeeze(&leaf);
        try std.testing.expectEqual(leaf, vrf.computeLeaf(&secret, index));
    }

    // Python's hashlib, as the roots of the next test.
    const secret = vrf.computeSecret(&@as(vrf.Seed, @splat(9)), 3000);
    try std.testing.expectEqual(hex(36, "e4dfff7ea624edddf88eb0dbd15c6ed807d8ece51d7aa8eac570241f5eb964740da3a09a"), secret);
    try std.testing.expectEqual(hex(36, "706d4bac130fb6c938eff5b541502057fe4134e8d848724f1faff98fcf1f2dfc51cf91f2"), vrf.computeLeaf(&secret, 3000));
}

// Roots computed with Python's hashlib from the spec's `compute_vrf_secret`, `compute_vrf_leaf`
// and `compute_vrf_node`, with the leaves from `2^populated_depth` on zero, as Lighthouse's
// `tree_matches_the_reference_nodes`.
test "a tree has the root of the spec's formulas over its populated leaves" {
    const allocator = std.testing.allocator;
    const seed: vrf.Seed = @splat(9);
    const zero_roots = vrf.zeroRoots();
    try std.testing.expectEqual(
        hex(36, "57b72628a398040669505d53ebb87f809a7897a8e7220aad12b195331fd248a6a056a247"),
        zero_roots[c.VRF_TREE_DEPTH - 1],
    );

    const cases = [_]struct { u8, []const u8 }{
        .{ 0, "808b7cc6fb460017712654b7e64a1ef53d0a194596376a572d17aca1631f08f1b332dfae" },
        .{ 3, "619a5149644806ca3a678832edcb5d957536557a8681be5508e456a9fca70375293bb4bf" },
        .{ 10, "3be9e426c07b393be4bd6f27f5964572fda81797bc77b64c6a6dd96b0b923d5b548ef23f" },
        .{ 12, "b4c1948071a7f0fb0a564708fa9b8a2486bf0f7d17e575d9c814c5c731e94916265ea6ec" },
    };
    for (cases) |case| {
        const populated_depth, const expected = case;
        var tree = try vrf.Tree.init(allocator, &seed, populated_depth);
        defer tree.deinit();
        var root: vrf.Value = undefined;
        _ = try std.fmt.hexToBytes(&root, expected);
        try std.testing.expectEqual(root, tree.root);

        const populated = tree.populatedSlots();
        try std.testing.expectEqual(@as(u64, 1) << @intCast(populated_depth), populated);
        for ([_]u64{ 0, 1, populated / 2, populated - 1 }) |slot| {
            if (slot >= populated) continue;
            const proof = try tree.proof(slot);
            try std.testing.expectEqual(vrf.computeSecret(&seed, slot), proof[0]);
            try std.testing.expect(vrf.isValidProof(&tree.root, slot, &proof));
        }
        try std.testing.expectError(error.SlotNotPopulated, tree.proof(populated));
    }

    // Every element of a proof, against the reference's.
    var tree = try vrf.Tree.init(allocator, &seed, 12);
    defer tree.deinit();
    const proof = try tree.proof(1234);
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(std.mem.asBytes(&proof), &digest, .{});
    try std.testing.expectEqual(hex(32, "5d6302905d351d12ec38001b08d60c2af654bedf4fdb1f883c441386836e7486"), digest);

    try std.testing.expectError(error.InvalidDepth, vrf.Tree.init(allocator, &seed, vrf.max_populated_depth + 1));
}

test "a proof verifies at its slot against its root only" {
    var tree = try vrf.Tree.init(std.testing.allocator, &@as(vrf.Seed, @splat(3)), 11);
    defer tree.deinit();
    for ([_]u64{ 0, 5, 1023, 1024, 2047 }) |slot| {
        const proof = try tree.proof(slot);
        try std.testing.expect(vrf.isValidProof(&tree.root, slot, &proof));
        try std.testing.expect(!vrf.isValidProof(&tree.root, slot ^ 1, &proof));
        try std.testing.expect(!vrf.isValidProof(&tree.root, slot + (1 << 20), &proof));
        try std.testing.expect(!vrf.isValidProof(&@as(vrf.Value, @splat(0)), slot, &proof));

        var forged = proof;
        forged[0] = vrf.computeSecret(&tree.seed, slot + 1);
        try std.testing.expect(!vrf.isValidProof(&tree.root, slot, &forged));
        forged = proof;
        forged[c.VRF_TREE_DEPTH] = @splat(1);
        try std.testing.expect(!vrf.isValidProof(&tree.root, slot, &forged));
    }
}

// Interop validators 0 and 1, whose BLS secret keys are the standard eth2 interop keys. The VRF
// seed is as Lighthouse's `genesis::interop_vrf_seed`, the roots from the Python reference.
test "interop VRF trees come from the BLS secret key" {
    const cases = [_][3][]const u8{
        .{
            "25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866",
            "a393b251fe7d3a03cc3375339f7b63afb880fb85838ab0a5eb111ab368db58c7",
            "0e9725ba6d74ae9b3c1a09d4ad9d7ef01164cfb201d3757accf5bcbaf3b7048c1b4d0b00",
        },
        .{
            "51d0b65185db6989ab0b560d6deed19c7ead0e24b9b6372cbecb1f26bdfad000",
            "54097a9e0cc087c06b3ca121c83011fcf1e3e9ff97a25456a3900b6a5070e0fe",
            "8cf7bc27ebc0d04fb6545eaa864e3a935b5f1d67be908c2928655218e25a232c2b166312",
        },
    };
    for (cases) |case| {
        var bls_secret_key: [32]u8 = undefined;
        _ = try std.fmt.hexToBytes(&bls_secret_key, case[0]);
        var seed: vrf.Seed = undefined;
        _ = try std.fmt.hexToBytes(&seed, case[1]);
        try std.testing.expectEqual(seed, vrf.interopSeed(&bls_secret_key));

        var tree = try vrf.Tree.init(std.testing.allocator, &seed, vrf.interop_populated_depth);
        defer tree.deinit();
        var root: vrf.Value = undefined;
        _ = try std.fmt.hexToBytes(&root, case[2]);
        try std.testing.expectEqual(root, tree.root);
    }
}
