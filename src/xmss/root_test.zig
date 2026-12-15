const std = @import("std");
const xmss = @import("root.zig");

const Sha256 = std.crypto.hash.sha2.Sha256;

// The leaves of the pyspec's test keys (`TEST_KEY_FIRST_LEAF`, `TEST_KEY_LEAVES`).
const first_leaf: xmss.LeafIndex = (1 << 15) - (1 << 9);
const last_leaf: xmss.LeafIndex = first_leaf + (1 << 10) - 1;

fn hex(comptime len: usize, comptime string: []const u8) [len]u8 {
    var out: [len]u8 = undefined;
    _ = std.fmt.hexToBytes(&out, string) catch unreachable;
    return out;
}

fn sha256(bytes: []const u8) [32]u8 {
    var out: [32]u8 = undefined;
    Sha256.hash(bytes, &out, .{});
    return out;
}

// Keys and signatures of `py-lean-pq` 0.23.0b3, the leanXMSS library the pyspec signs with, at
// leanVM bindings-v0.19.2: Lighthouse's `matches_the_pyspec_library` (sigp/lighthouse `pq-fast`,
// crypto/xmss/src/lib.rs). The public key of `from_seed_pruned(seed, first, last)`, and the
// SHA-256 of its signature at `leaf` and of its cache.
test "keys, signatures and caches are those of the pyspec's library" {
    const Vector = struct {
        seed: u8,
        message: u8,
        first: xmss.LeafIndex,
        last: xmss.LeafIndex,
        leaf: xmss.LeafIndex,
        public_key: []const u8,
        signature_digest: []const u8,
        cache_digest: []const u8,
    };
    const vectors = [_]Vector{
        .{
            .seed = 0x01,
            .message = 0x02,
            .first = first_leaf,
            .last = last_leaf,
            .leaf = first_leaf + 7,
            .public_key = "4e6dec21c8ccb92860ed841750146ced94d0d15696e656c657358f1f7beb82d9d5f9723e",
            .signature_digest = "d2f63ea99960f68f78eb852857f77e2477fec6fc6ff4a46798c38114328d9d3f",
            .cache_digest = "ddd064370fc6125194176aae8404349094b354de36af17d5aa7a4d2d94255311",
        },
        .{
            .seed = 0x34,
            .message = 0xf2,
            .first = first_leaf,
            .last = last_leaf,
            .leaf = last_leaf,
            .public_key = "7c25f8f881f52b6fce6d972a6b2b7697cbdb3b025f61f4ca31d5a6841bcdd4d9a1ee827d",
            .signature_digest = "e28f521f110ccdf63444fef3b1ab91a7c0f93e859d440520ae8518fe1ef79282",
            .cache_digest = "ddfcff09c0463020c7466e7005edba5275a2641bb6063df4625f44fbe921fd9e",
        },
        .{
            .seed = 0x34,
            .message = 0xf2,
            .first = 0,
            .last = 15,
            .leaf = 3,
            .public_key = "8b04689f0e1d4281460bf4a8c20d4b4ed9bdb954ca5386edc7a4d40c21d35a6d688fe50a",
            .signature_digest = "fecb7e2a7e8374879b6a75b4336a7b544db97a93621ad72e59b3bb91e1a06449",
            .cache_digest = "ba5afe1c1d2a6ca2cd78ea5b35d10f1a77fe315913e9094f2694c13a4656853c",
        },
        // A range over two of the subtrees a signature recomputes.
        .{
            .seed = 0x34,
            .message = 0xf2,
            .first = 1020,
            .last = 1030,
            .leaf = 1024,
            .public_key = "f50f0355783a40827bd2fc881d87b40881e7f185b651281673caafc6b7004b623ff3ea04",
            .signature_digest = "5fb709d45f9032665ebbb21162917fe9f9da628db1fe1ec102569ed1ada8cdd5",
            .cache_digest = "f248e75ec1ce182eb7744d175b6f554a0946d6741f56acd05df86dfb1ed3a193",
        },
    };
    for (vectors) |vector| {
        const seed: xmss.Seed = @splat(vector.seed);
        const message: xmss.Message = @splat(vector.message);
        var key = try xmss.SecretKey.generatePruned(&seed, vector.first, vector.last);
        defer key.deinit();

        var public_key: xmss.PublicKey = undefined;
        _ = try std.fmt.hexToBytes(&public_key, vector.public_key);
        try std.testing.expectEqual(public_key, key.publicKey());

        const signature = try key.sign(&message, vector.leaf);
        try std.testing.expectEqual(vector.leaf, xmss.signatureLeafIndex(&signature));
        try std.testing.expectEqualStrings(vector.signature_digest, &std.fmt.bytesToHex(sha256(&signature), .lower));
        try std.testing.expect(xmss.verify(&public_key, &message, &signature));

        const cache = try key.cache(std.testing.allocator);
        defer std.testing.allocator.free(cache);
        try std.testing.expectEqualStrings(vector.cache_digest, &std.fmt.bytesToHex(sha256(cache), .lower));
    }
}

// The known answer the pyspec verifies with (`eth_consensus_specs/utils/xmss_kat.json`, as
// Lighthouse's `crypto/xmss/test_vectors` holds it for bindings-v0.19.2). Its key cannot be
// generated here, so it is verified only.
test "the pyspec's known answer verifies" {
    const Kat = struct {
        seed: []const u8,
        leaf_index: xmss.LeafIndex,
        message: []const u8,
        pubkey: []const u8,
        signature: []const u8,
    };
    const parsed = try std.json.parseFromSlice(Kat, std.testing.allocator, @embedFile("xmss_kat.json"), .{});
    defer parsed.deinit();
    var public_key: xmss.PublicKey = undefined;
    _ = try std.fmt.hexToBytes(&public_key, parsed.value.pubkey);
    var message: xmss.Message = undefined;
    _ = try std.fmt.hexToBytes(&message, parsed.value.message);
    var signature: xmss.Signature = undefined;
    _ = try std.fmt.hexToBytes(&signature, parsed.value.signature);

    try std.testing.expectEqual(@as(xmss.LeafIndex, 0xA5C3_7E19), parsed.value.leaf_index);
    try std.testing.expectEqual(parsed.value.leaf_index, xmss.signatureLeafIndex(&signature));
    try std.testing.expect(xmss.verify(&public_key, &message, &signature));

    try std.testing.expect(!xmss.verify(&public_key, &@as(xmss.Message, @splat(0)), &signature));
    var other_key = public_key;
    other_key[0] ^= 1;
    try std.testing.expect(!xmss.verify(&other_key, &message, &signature));
}

test "a signature verifies for its key, message and leaf only" {
    const seed: xmss.Seed = @splat(1);
    const message: xmss.Message = @splat(2);
    var key = try xmss.SecretKey.generatePruned(&seed, first_leaf, last_leaf);
    defer key.deinit();
    const public_key = key.publicKey();
    try std.testing.expectEqual(xmss.LeafRange{ .first = first_leaf, .last = last_leaf }, key.leafRange());

    const leaf = first_leaf + 7;
    const signature = try key.sign(&message, leaf);
    try std.testing.expect(xmss.verify(&public_key, &message, &signature));
    // Deterministic.
    try std.testing.expectEqual(signature, try key.sign(&message, leaf));

    try std.testing.expect(!xmss.verify(&public_key, &@as(xmss.Message, @splat(3)), &signature));
    var other = try xmss.SecretKey.generatePruned(&@as(xmss.Seed, @splat(9)), first_leaf, last_leaf);
    defer other.deinit();
    try std.testing.expect(!xmss.verify(&other.publicKey(), &message, &signature));
    // The same seed over other leaves is another key.
    var narrower = try xmss.SecretKey.generatePruned(&seed, first_leaf, last_leaf - 1);
    defer narrower.deinit();
    try std.testing.expect(!std.mem.eql(u8, &public_key, &narrower.publicKey()));
    try std.testing.expect(!xmss.verify(&narrower.publicKey(), &message, &signature));

    // The signature relabelled with another leaf.
    var relabelled = signature;
    std.mem.writeInt(xmss.LeafIndex, relabelled[0..4], leaf + 1, .little);
    try std.testing.expect(!xmss.verify(&public_key, &message, &relabelled));
    var flipped = signature;
    flipped[flipped.len - 1] ^= 1;
    try std.testing.expect(!xmss.verify(&public_key, &message, &flipped));

    for ([_]xmss.LeafIndex{ 0, first_leaf - 1, last_leaf + 1, std.math.maxInt(xmss.LeafIndex) }) |outside| {
        try std.testing.expectError(error.LeafOutOfRange, key.sign(&message, outside));
    }
    try std.testing.expectError(error.EmptyLeafRange, xmss.SecretKey.generatePruned(&seed, 5, 4));
}

test "a key loaded from its cache signs as the one that built it" {
    const allocator = std.testing.allocator;
    const seed: xmss.Seed = @splat(0x34);
    const message: xmss.Message = @splat(0xf2);
    var key = try xmss.SecretKey.generatePruned(&seed, 1020, 1030);
    defer key.deinit();
    const public_key = key.publicKey();

    const cache = try key.cache(allocator);
    defer allocator.free(cache);
    // The ends of the range, then one 18-byte node for each of the two subtrees.
    try std.testing.expectEqual(@as(usize, 8 + 2 * 18), cache.len);
    try std.testing.expectEqual(@as(u32, 1020), std.mem.readInt(u32, cache[0..4], .little));
    try std.testing.expectEqual(@as(u32, 1030), std.mem.readInt(u32, cache[4..8], .little));

    var loaded = try xmss.SecretKey.fromCache(&seed, &public_key, cache);
    defer loaded.deinit();
    try std.testing.expectEqual(public_key, loaded.publicKey());
    try std.testing.expectEqual(key.leafRange(), loaded.leafRange());
    for ([_]xmss.LeafIndex{ 1020, 1023, 1024, 1030 }) |leaf| {
        try std.testing.expectEqual(try key.sign(&message, leaf), try loaded.sign(&message, leaf));
    }
    try std.testing.expectError(error.LeafOutOfRange, loaded.sign(&message, 1031));

    var wrong_len: [1]u8 = undefined;
    try std.testing.expectError(error.InvalidCache, key.writeCache(&wrong_len));

    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&seed, &public_key, cache[0 .. cache.len - 1]));
    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&seed, &public_key, cache[0..7]));
    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&seed, &public_key, &.{}));
    var tampered = try allocator.dupe(u8, cache);
    defer allocator.free(tampered);
    tampered[8] ^= 1;
    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&seed, &public_key, tampered));
    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&@as(xmss.Seed, @splat(0x35)), &public_key, cache));
    try std.testing.expectError(error.InvalidCache, xmss.SecretKey.fromCache(&seed, &@as(xmss.PublicKey, @splat(0)), cache));
}

test "a batch verifies only if every set does" {
    const allocator = std.testing.allocator;
    const count = 40;
    var keys: [2]xmss.SecretKey = undefined;
    keys[0] = try xmss.SecretKey.generatePruned(&@as(xmss.Seed, @splat(1)), 0, 63);
    defer keys[0].deinit();
    keys[1] = try xmss.SecretKey.generatePruned(&@as(xmss.Seed, @splat(2)), 0, 63);
    defer keys[1].deinit();
    const public_keys = [2]xmss.PublicKey{ keys[0].publicKey(), keys[1].publicKey() };

    const messages = try allocator.alloc(xmss.Message, count);
    defer allocator.free(messages);
    const signatures = try allocator.alloc(xmss.Signature, count);
    defer allocator.free(signatures);
    var sets: [count]xmss.SignatureSet = undefined;
    for (&sets, messages, signatures, 0..) |*set, *message, *signature, i| {
        message.* = @splat(@intCast(i));
        signature.* = try keys[i % 2].sign(message, @intCast(i / 2));
        set.* = .{ .pubkey = &public_keys[i % 2], .message = message, .signature = signature };
    }

    try std.testing.expect(xmss.verifyBatch(&sets));
    for ([_]usize{ 1, 2, 3, 64 }) |threads| {
        try std.testing.expect(xmss.verifyBatchOnThreads(&sets, threads));
    }
    try std.testing.expect(xmss.verifyBatch(&.{}));
    try std.testing.expect(xmss.verifyBatch(sets[0..1]));

    // One set with another key's public key, at the start, the middle or the end.
    for ([_]usize{ 0, count / 2, count - 1 }) |bad| {
        var swapped = sets;
        swapped[bad].pubkey = &public_keys[(bad + 1) % 2];
        try std.testing.expect(!xmss.verifyBatch(&swapped));
        try std.testing.expect(!xmss.verifyBatchOnThreads(&swapped, 1));
    }
}

// Interop validator 0, whose BLS secret key is the standard eth2 interop key 0. The seed is
// Python's sha256 of the domain and the key, as Lighthouse's `genesis::interop_xmss_seed`. The
// public key is this implementation's, whose pruned keys are the pyspec library's above.
test "interop keys come from the BLS secret key" {
    const bls_secret_key = hex(32, "25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866");
    try std.testing.expectEqual(
        hex(32, "502bd73e01cb0f7580841b8aff3f1f574d8a8bdbe70bcbbc1007801363fb985b"),
        xmss.interopSeed(&bls_secret_key),
    );

    var key = try xmss.generateInterop(&bls_secret_key);
    defer key.deinit();
    try std.testing.expectEqual(xmss.interop_leaf_range, key.leafRange());
    try std.testing.expectEqual(
        hex(36, "a7653c13ffc9b7f3590946c8f9dd458c0b321cbae2d20c590c638b63ece47b283265f266"),
        key.publicKey(),
    );

    const message: xmss.Message = @splat(7);
    for ([_]xmss.LeafIndex{ 0, (1 << 15) - 1 }) |leaf| {
        const signature = try key.sign(&message, leaf);
        try std.testing.expect(xmss.verify(&key.publicKey(), &message, &signature));
    }
    try std.testing.expectError(error.LeafOutOfRange, key.sign(&message, 1 << 15));
}
