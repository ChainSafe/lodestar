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

// Keys and signatures of `py-lean-pq` 0.24.0b1, the leanVM bindings-v0.24.0-beta.1 library the
// pyspec signs with: the public key of `XmssSecretKey.from_seed_pruned(seed, first, last)`, and
// the SHA-256 of its signature at `leaf` and of its `cache_to_bytes()`.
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
            .public_key = "b1980b7268e2fdd18d339125486cd62e4492a8b1ebca437c4df3c3e6cf2d7f5f56f72d62021a6ce5",
            .signature_digest = "7a37abecb4f0ed2775fc7899caddd60630978d176518a4e0a871cdbaa485bc79",
            .cache_digest = "87b08de2be12d830f627151edf29a1d9e73e5f1b26714e7b798e97a0cb1a2101",
        },
        .{
            .seed = 0x34,
            .message = 0xf2,
            .first = 0,
            .last = 15,
            .leaf = 3,
            .public_key = "6852db0526b7f3fe67601bc02cf56bb642ccd43e13bb80d0acbf1419e2bc24cc8770229036f262b0",
            .signature_digest = "ba4c074d78642eb5beb6b95af144ac81fb7db6c0e69e4af3142d534c0279895b",
            .cache_digest = "68a3779a9e4117f550d06fe3fa4dc8a819291da7afe90916ae8156b774904a36",
        },
        // A range over two of the subtrees a signature recomputes.
        .{
            .seed = 0x34,
            .message = 0xf2,
            .first = 1020,
            .last = 1030,
            .leaf = 1024,
            .public_key = "40d4a35eb16c3ea0b3b4e8931db558d536b269b26d0f963fd81d1d83efbca902dc75845340e7c892",
            .signature_digest = "395ae0c8d4edf1d63c5cbff267041b558c546da3750547a8b1f945f8cf66c1f5",
            .cache_digest = "0245d1c3009f55a68eb67841538090b27e583bbb2ec6844765035f5ff2244682",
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

// The leaves `0..=2^16 - 1` that orb-devnet-0 builds keys over: the public key `py-lean-pq` 0.24.0b1
// gives for this seed.
test "a key over the devnet's leaves is the pyspec library's" {
    var key = try xmss.SecretKey.generatePruned(&@as(xmss.Seed, @splat(7)), 0, (1 << 16) - 1);
    defer key.deinit();
    try std.testing.expectEqual(
        hex(40, "9529fbd70a538b3ed774b126b98d058c1db2bab311ad9c542f1c42625beed45c251012a321f87c17"),
        key.publicKey(),
    );
}

// The known answer the pyspec verifies with (`eth_consensus_specs/utils/xmss_kat.json` at
// consensus-specs 03107a1c5). Its key cannot be generated here, so it is verified only.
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
    // The ends of the range, then one 20-byte node for each of the two subtrees.
    try std.testing.expectEqual(@as(usize, 8 + 2 * 20), cache.len);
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
// Python's sha256 of the domain and the key, as Lighthouse's `genesis::interop_xmss_seed`, the
// public key `py-lean-pq` 0.24.0b1's for that seed.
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
        hex(40, "83771dd0212963fba206cffa6c08de5816b97d923d2084440bfe6ff8765883c73f0660539291185b"),
        key.publicKey(),
    );

    const message: xmss.Message = @splat(7);
    for ([_]xmss.LeafIndex{ 0, (1 << 15) - 1 }) |leaf| {
        const signature = try key.sign(&message, leaf);
        try std.testing.expect(xmss.verify(&key.publicKey(), &message, &signature));
    }
    try std.testing.expectError(error.LeafOutOfRange, key.sign(&message, 1 << 15));
}
