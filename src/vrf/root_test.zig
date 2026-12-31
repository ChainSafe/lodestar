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

fn proofDigest(proof: *const vrf.Proof) [64]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(std.mem.asBytes(proof), &digest, .{});
    return std.fmt.bytesToHex(digest, .lower);
}

test "shake256 is FIPS 202's, truncated" {
    var out: vrf.Value = undefined;
    vrf.shake256(&out, &.{});
    try std.testing.expectEqual(hex(40, "46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762fd75dc4ddd8c0f200"), out);

    var joined: [100]u8 = undefined;
    var parts: [100]u8 = undefined;
    vrf.shake256(&parts, &.{ "ab", "c" });
    Shake256.hash("abc", &joined, .{});
    try std.testing.expectEqualSlices(u8, &joined, &parts);
}

test "secrets, leaves and surrogates are leanVRF's" {
    const seed: vrf.Seed = @splat(7);
    // index, batch, index in batch
    const cases = [_][3]u64{ .{ 5, 0, 5 }, .{ 1023, 0, 1023 }, .{ 1024, 1, 0 }, .{ 3000, 2, 952 } };
    var stream: [40 * 1024]u8 = undefined;
    var batch: [vrf.secret_batch_size]vrf.Value = undefined;
    for (cases) |case| {
        const index, const batch_index, const in_batch = case;
        const offset = 40 * in_batch;
        var secret_stream = Shake256.init(.{});
        secret_stream.update("VRF_SECRET");
        secret_stream.update(&seed);
        secret_stream.update(&le64(batch_index));
        secret_stream.squeeze(stream[0 .. offset + 40]);
        const secret = vrf.computeSecret(&seed, index);
        try std.testing.expectEqualSlices(u8, stream[offset..][0..40], &secret);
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

    // Python's hashlib.
    const other: vrf.Seed = @splat(9);
    const secret = vrf.computeSecret(&other, 3000);
    try std.testing.expectEqual(hex(40, "76f709c0788f0dd2c5b79942cf4ee5432da0abba77578969027ceab4916619458244f6a14359b70d"), secret);
    try std.testing.expectEqual(hex(40, "3fa7c3aa05e031bc4a40048455052f726dc444f1324ed13af77720981e346c069b5a1a4eb1415e1a"), vrf.computeLeaf(&secret, 3000));
    try std.testing.expectEqual(hex(40, "9be3227b33abf576890f80892b81852d6ad5da1f5a4c148e49ce5d7f39325bf55db7e16820b32c31"), vrf.computeSurrogate(&other, 5, 77));
}

// Roots and the SHA-256 of proofs of `py-lean-pq` 0.24.0b1's `VrfKey.from_seed_pruned(seed, first,
// last)`, which a Python implementation of leanVRF's formulas with hashlib reproduces.
test "a pruned tree has the root and proofs of leanVRF" {
    const Case = struct {
        seed: u8,
        range: vrf.SlotRange,
        root: []const u8,
        proofs: []const struct { u64, []const u8 },
    };
    const cases = [_]Case{
        .{
            .seed = 9,
            .range = .{ .first = 0, .last = 0 },
            .root = "4e984d57a749e5c6ea617e4af8fe730ca110fae371e939982bc3d602b4caa9a3c3c05037b96f6456",
            .proofs = &.{.{ 0, "699ec0984dd55f2cc82f737335fa20ddc909005f81a80a456938f2bbfe7a1e81" }},
        },
        .{
            .seed = 9,
            .range = .{ .first = 0, .last = 4095 },
            .root = "a3c39f6f8f708b2122e0c1076b6046cb755e57753d671352d57602ea7fbddfdc19ced7f2a2410984",
            .proofs = &.{
                .{ 0, "4271973d8be725fc19710983392989ac7647f78c4a128a50cb8867ab0787c007" },
                .{ 1234, "afa5a730277584d4146fa5a1d97e3494de605d2813002beb75278343547bd107" },
                .{ 4095, "f3b5775767cb2c44655da9e2685abe257cd867864c7140079643d69b779c7ca4" },
            },
        },
        // Ends inside subtrees, so surrogates stand beside them.
        .{
            .seed = 9,
            .range = .{ .first = 5, .last = 1500 },
            .root = "9a3b1372d881427265347b98101658a1d03a65932cb35edc89e493f0ee2192349c458077b88d9e8b",
            .proofs = &.{
                .{ 5, "7e2353679ee2cb413d12fb3ac1509bb14051356269ead8dae76b7b9a9cf97d8a" },
                .{ 6, "327fa78d2413dcfcb64b0014e5c2134813b235da6ffa02054788e3ea89ef3c5a" },
                .{ 1023, "35c8db9f7af98fc1da160078010ff81570cdca6bf52212e0b69c701e35a7a7c9" },
                .{ 1024, "1b8757ddc175c08d50b8bfe71f7014e2290bc80d85d941a79216ec19c654238e" },
                .{ 1500, "ee9d3ab9519a4033b203aea5b7df9636cf081bea7697bd8a204c19874cf8a3ea" },
            },
        },
        .{
            .seed = 3,
            .range = .{ .first = 1000, .last = 1000 },
            .root = "dddde1ecd071eb0fe4ed3ae35fb7c21c8cdff0293f902002bfce9c90fa9f94ccd212c1b004640052",
            .proofs = &.{.{ 1000, "dd499b238f99ebedc89e4d9ad4823632dd9ebb8661189eddceb065641e457849" }},
        },
        .{
            .seed = 3,
            .range = .{ .first = 70000, .last = 200000 },
            .root = "64a141d5dee33a4750f9670442ef6c088967624e36bb744687f550015afedc5da03f32c84ca2353b",
            .proofs = &.{
                .{ 70000, "b9297f8752e56cc32bed5a712d2ba940e804a920f8d06a8cbe638320a2242377" },
                .{ 131071, "43725c815faeda890e4de75b2d1031c4acf9786bf71c5d3c19b67df373a26bb0" },
                .{ 131072, "f5f00dfc8c2e9040683431aadfaedf76f12407b9a283440c5ddd0dbe8605dd0b" },
                .{ 200000, "82eff4ad2749fc968aaf87520f7519d26a761beab8ad4ac1cf781e856539ba01" },
            },
        },
        // The last slots a tree has.
        .{
            .seed = 3,
            .range = .{ .first = std.math.maxInt(u32) - 2999, .last = std.math.maxInt(u32) },
            .root = "2c057a018d41bee0676308ae2324652554a4ac24d0c01752b0a5e112d400752bb2d9a9f0cfece72d",
            .proofs = &.{
                .{ std.math.maxInt(u32) - 2999, "4bc634668ff938ac54e44bf9e486c828cf04ee90683e65e09ea4c6fb22abfa27" },
                .{ std.math.maxInt(u32), "5bc332768816f7054447fd3d69bc35a694def1e61e05929461b82f3cb3b9814f" },
            },
        },
    };
    for (cases) |case| {
        const seed: vrf.Seed = @splat(case.seed);
        var tree = try vrf.Tree.init(std.testing.allocator, &seed, case.range);
        defer tree.deinit();
        var root: vrf.Value = undefined;
        _ = try std.fmt.hexToBytes(&root, case.root);
        try std.testing.expectEqual(root, tree.root);

        for (case.proofs) |slot_proof| {
            const slot, const digest = slot_proof;
            const proof = try tree.proof(slot);
            try std.testing.expectEqualStrings(digest, &proofDigest(&proof));
            try std.testing.expectEqual(vrf.computeSecret(&seed, slot), proof[0]);
            try std.testing.expect(vrf.isValidProof(&tree.root, slot, &proof));
        }
        if (case.range.first > 0) try std.testing.expectError(error.SlotOutOfRange, tree.proof(case.range.first - 1));
        try std.testing.expectError(error.SlotOutOfRange, tree.proof(@as(u64, case.range.last) + 1));
    }
}

test "a tree loads from leanVRF's cache of it" {
    const seed: vrf.Seed = @splat(3);
    // Ends inside subtrees, and the fewest slots whose cache holds the subtree roots
    const range: vrf.SlotRange = .{ .first = 1000, .last = 1000 + (1 << 18) };
    const subtrees = (range.last >> 10) - (range.first >> 10) + 1;
    var built = try vrf.Tree.init(std.testing.allocator, &seed, range);
    defer built.deinit();

    // leanVRF's `VrfKey::pruned(seed, range).cache_to_bytes()`, by its SHA-256, and its root.
    var cache: [8 + subtrees * @sizeOf(vrf.Value)]u8 = undefined;
    try std.testing.expectEqual(cache.len, built.cacheLen());
    try built.writeCache(&cache);
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(&cache, &digest, .{});
    try std.testing.expectEqualStrings("b90397f696adc053d6a92dd3e85b678789582b9169a82e4d094698ef0d337136", &std.fmt.bytesToHex(digest, .lower));
    const root = hex(40, "25580db2077eba08be24e9c343136afb36c842421ec08220d9137c790f7aa19131a30d82245ff995");
    try std.testing.expectEqual(root, built.root);

    var loaded = try vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &cache);
    defer loaded.deinit();
    try std.testing.expectEqual(range, loaded.range);
    try std.testing.expectEqual(root, loaded.root);
    for ([_]u64{ range.first, 5000, 131072, range.last }) |slot| {
        try std.testing.expectEqual(try built.proof(slot), try loaded.proof(slot));
    }

    const other_seed: vrf.Seed = @splat(4);
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &other_seed, &root, &cache));
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &@as(vrf.Value, @splat(0)), &cache));
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, cache[0 .. cache.len - 1]));
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, cache[0..7]));

    var tampered = cache;
    tampered[8 + 100 * @sizeOf(vrf.Value)] ^= 1;
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &tampered));
    // One more slot in the first subtree: the nodes still lead to the root, the first slot does not open.
    tampered = cache;
    std.mem.writeInt(u32, tampered[0..4], range.first - 1, .little);
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &tampered));
    tampered = cache;
    std.mem.writeInt(u32, tampered[4..8], range.last + 1, .little);
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &tampered));
    tampered = cache;
    std.mem.writeInt(u32, tampered[0..4], range.last + 1, .little);
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &tampered));

    // The tree doesn't keep the nodes of the cache of a smaller range
    var small = try vrf.Tree.init(std.testing.allocator, &seed, .{ .first = 0, .last = 4095 });
    defer small.deinit();
    const small_cache = try std.testing.allocator.alloc(u8, small.cacheLen());
    defer std.testing.allocator.free(small_cache);
    try std.testing.expectError(error.UnsupportedCacheHeight, small.writeCache(small_cache));
}

test "a tree loads from a cache of nodes below its subtree roots" {
    const seed: vrf.Seed = @splat(3);
    // The cache of eth-xmss-vrf 0.7.0 for these slots, on both sides of the end of a subtree
    const cache = hex(88, "ff030000000400006c7ed2249a99777aade6dd8926743e2cf8eb1d09bbd57fa52b4415257ff25cca69c132570b8f7c2c6ed018b94e569affdda3f162ef2a83f825b0e21becb70e60f958a350630f8ce1a4b2e2b543e3057b");
    const root = hex(40, "ea553a2fac9861476f39e6218448d31e835233b3e288f7becb6b869ddf56bdc8e19b3760a072d44e");
    var built = try vrf.Tree.init(std.testing.allocator, &seed, .{ .first = 1023, .last = 1024 });
    defer built.deinit();
    var loaded = try vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &cache);
    defer loaded.deinit();
    for ([_]u64{ 1023, 1024 }) |slot| {
        try std.testing.expectEqual(try built.proof(slot), try loaded.proof(slot));
    }

    var tampered = cache;
    tampered[cache.len - 1] ^= 1;
    try std.testing.expectError(error.InvalidCache, vrf.Tree.fromCache(std.testing.allocator, &seed, &root, &tampered));
}

test "a tree does not depend on the threads that build it" {
    const seed: vrf.Seed = @splat(3);
    const range: vrf.SlotRange = .{ .first = 700, .last = 9000 };
    var one = try vrf.Tree.initOnThreads(std.testing.allocator, &seed, range, 1);
    defer one.deinit();
    var many = try vrf.Tree.initOnThreads(std.testing.allocator, &seed, range, 5);
    defer many.deinit();
    try std.testing.expectEqual(one.root, many.root);
    try std.testing.expectEqual(try one.proof(4321), try many.proof(4321));

    const too_many: vrf.SlotRange = .{ .first = 0, .last = vrf.max_range_slots };
    try std.testing.expectError(error.InvalidRange, vrf.Tree.init(std.testing.allocator, &seed, too_many));
    try std.testing.expectError(error.InvalidRange, vrf.Tree.init(std.testing.allocator, &seed, .{ .first = 2, .last = 1 }));
}

test "a proof verifies at its slot against its root only" {
    var tree = try vrf.Tree.init(std.testing.allocator, &@as(vrf.Seed, @splat(3)), .{ .first = 0, .last = 2047 });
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
// seed is as Lighthouse's `genesis::interop_vrf_seed`, the roots `py-lean-pq` 0.24.0b1's over
// `interop_slot_range`.
test "interop VRF trees come from the BLS secret key" {
    const cases = [_][3][]const u8{
        .{
            "25295f0d1d592a90b333e26e85149708208e9f8e8bc18f6c77bd62f8ad7a6866",
            "a393b251fe7d3a03cc3375339f7b63afb880fb85838ab0a5eb111ab368db58c7",
            "69f2d6518c660b1e0db26ec4f310001da9f4c4d8c3539439dde02c16f84ef136abc06593df9afc57",
        },
        .{
            "51d0b65185db6989ab0b560d6deed19c7ead0e24b9b6372cbecb1f26bdfad000",
            "54097a9e0cc087c06b3ca121c83011fcf1e3e9ff97a25456a3900b6a5070e0fe",
            "e44d13a18e246c46c28c5b5297d1b738a25edf7b6fb083df678e6e20cd870e233e2e91e9bef15190",
        },
    };
    for (cases) |case| {
        var bls_secret_key: [32]u8 = undefined;
        _ = try std.fmt.hexToBytes(&bls_secret_key, case[0]);
        var seed: vrf.Seed = undefined;
        _ = try std.fmt.hexToBytes(&seed, case[1]);
        try std.testing.expectEqual(seed, vrf.interopSeed(&bls_secret_key));

        var tree = try vrf.Tree.init(std.testing.allocator, &seed, vrf.interop_slot_range);
        defer tree.deinit();
        var root: vrf.Value = undefined;
        _ = try std.fmt.hexToBytes(&root, case[2]);
        try std.testing.expectEqual(root, tree.root);
    }
}
