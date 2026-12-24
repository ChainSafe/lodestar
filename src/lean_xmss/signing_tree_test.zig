const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const xmss = @import("root.zig");
const SigningTree = xmss.SigningTree;
const LeafRange = xmss.LeafRange;

test "the last subtree root of the full key agrees with evm/xmss.py" {
    var seed: xmss.Seed = undefined;
    for (&seed, 0..) |*byte, i| byte.* = @intCast(i);
    const last = LeafRange.all.subtreeCount() - 1;
    const root = try SigningTree.subtreeRoot(&seed, 32, last);
    try testing.expectEqualStrings("ce8c7a2d59dc782d28141a9b413ac0d7b7b2b25d", &std.fmt.bytesToHex(root, .lower));
}

// ethereum/lean-xmss-specs 1ae569807d, evm/xmss.py. For each b use b repeated
// 32 times as the seed and sign the message below at leaf 2^b - 1.
test "key generation and signing the last leaf agree with the Python signer" {
    const cases = [_]struct {
        log_leaves: u6,
        public_key: []const u8,
        signature_sha256: []const u8,
    }{
        .{
            .log_leaves = 0,
            .public_key = "dc8d14eca256f9c02d4a22ddbff043966bdba7cc24618c85972255eaf40671ed5e66894b7505e739",
            .signature_sha256 = "431bb971e593b23b72441d0ad5f9c33b8166f81b16dd26b029a7f09ef128d55a",
        },
        .{
            .log_leaves = 1,
            .public_key = "51fbab1ed396573804825d4232747317eb9abfb968d6e5661048532600e977f744fb6fc9c75e2fb5",
            .signature_sha256 = "110d8c55cdd455dfebe9bdbb9f53b49119b9843aa8673775289d6ad954d44c90",
        },
        .{
            .log_leaves = 9,
            .public_key = "faf66a9f6422ddb26257e1ee3e26b63ac3f85a715f3e598eaa8edba073ff76a82628cf3b79829789",
            .signature_sha256 = "8a210eca547c67221d7eba6818ca935fc17fac12d0ffc5b472d83f3aec317551",
        },
        .{
            .log_leaves = 11,
            .public_key = "89967943509e44b68f2ad13ae25a8ff6a6d543a4f257b0f3c1144c63342314578904e533c4fb5137",
            .signature_sha256 = "e7debaf3d48ed211527679d75d5ae2ca85b0e9eb3565f38f244c032625ae946a",
        },
    };
    var message: xmss.Message = undefined;
    for (&message, 0..) |*byte, i| byte.* = @intCast(3 * i + 7);
    var keys: [cases.len]xmss.PublicKey = undefined;
    var signatures: [cases.len]xmss.Signature = undefined;
    var items: [cases.len]xmss.Verification = undefined;
    for (cases, 0..) |case, k| {
        const index = (@as(u32, 1) << @intCast(case.log_leaves)) - 1;
        errdefer std.debug.print("case {d}, index {d}\n", .{ k, index });
        const seed: xmss.Seed = @splat(case.log_leaves);
        var tree = try SigningTree.generate(allocator, testing.io, &seed, case.log_leaves, .none);
        defer tree.deinit(allocator);
        try testing.expectEqualStrings(case.public_key, &std.fmt.bytesToHex(tree.public_key.asBytes().*, .lower));
        const sig = try tree.sign(&seed, index, &message);
        var digest: [32]u8 = undefined;
        try testing.expectEqual(index, sig.leafIndex());
        std.crypto.hash.sha2.Sha256.hash(sig.asBytes(), &digest, .{});
        try testing.expectEqualStrings(case.signature_sha256, &std.fmt.bytesToHex(digest, .lower));
        keys[k] = tree.public_key;
        signatures[k] = sig;
        items[k] = .{ .public_key = &keys[k], .message = &message, .signature = &signatures[k] };
    }
    var valid: [cases.len]bool = undefined;
    try xmss.verifyMany(&items, &valid);
    try testing.expectEqual(@as([cases.len]bool, @splat(true)), valid);
}

test "parallel generation matches a tree restored from independent subtrees" {
    const seed: xmss.Seed = @splat(11);
    var roots: [2]xmss.Hash = undefined;
    for ([_]usize{ 1, 0 }) |i| roots[i] = try SigningTree.subtreeRoot(&seed, 11, i);
    var tree = try SigningTree.fromSubtrees(allocator, &seed, 11, &roots);
    defer tree.deinit(allocator);
    var generated = try SigningTree.generate(allocator, testing.io, &seed, 11, .none);
    defer generated.deinit(allocator);
    try testing.expectEqual(tree.public_key, generated.public_key);

    var expected: [40]u8 = undefined;
    _ = try std.fmt.hexToBytes(&expected, "f4f35689f9860944b4218b887401ad680aaf7593" ++
        "0a25bb408d42215b6209196da613f5c2ef6ddad3");
    try testing.expectEqualSlices(u8, &expected, std.mem.sliceAsBytes(&roots));
    @memset(&roots, @splat(0));
    try testing.expectEqualSlices(xmss.Hash, generated.storage, tree.storage);

    const message: xmss.Message = @splat(1);
    const original = try generated.sign(&seed, 1024, &message);
    const restored = try tree.sign(&seed, 1024, &message);
    try testing.expectEqualSlices(u8, original.asBytes(), restored.asBytes());
    try testing.expect(xmss.verify(&tree.public_key, &message, &restored));
}

test "cancellation between subtrees stops generation when tasks run inline" {
    const Inline = struct {
        completed: usize = 0,

        fn run(ctx: ?*anyopaque, _: *std.Io.Group, args: []const u8, _: std.mem.Alignment, start: *const fn (*const anyopaque) void) void {
            const self: *@This() = @ptrCast(@alignCast(ctx.?));
            start(args.ptr);
            self.completed += 1;
        }

        fn check(ctx: ?*anyopaque) std.Io.Cancelable!void {
            const self: *@This() = @ptrCast(@alignCast(ctx.?));
            if (self.completed != 0) return error.Canceled;
        }
    };
    var state: Inline = .{};
    var vtable = std.Io.failing.vtable.*;
    vtable.groupAsync = Inline.run;
    vtable.checkCancel = Inline.check;
    const io: std.Io = .{ .userdata = &state, .vtable = &vtable };
    const seed: xmss.Seed = @splat(0);
    try testing.expectError(error.Canceled, SigningTree.generate(allocator, io, &seed, 11, .none));
    try testing.expectEqual(1, state.completed);
}

test "signing rejects out-of-range indices, a wrong seed and a corrupted root" {
    const seed: xmss.Seed = @splat(0);
    var tree = try SigningTree.generate(allocator, testing.io, &seed, 3, .none);
    defer tree.deinit(allocator);
    const message: xmss.Message = @splat(0);
    try testing.expectError(error.LeafOutOfRange, tree.sign(&seed, 8, &message));
    try testing.expectError(error.WrongSeed, tree.sign(&@splat(1), 7, &message));

    tree.public_key.root[0] ^= 1;
    try testing.expectError(error.SignatureFault, tree.sign(&seed, 7, &message));
}

test "all key sizes cover exactly the first 2^b leaves" {
    for (0..xmss.tree_height + 1) |b| {
        errdefer std.debug.print("b = {d}\n", .{b});
        const leaves = try LeafRange.forKey(@intCast(b));
        try testing.expectEqual(0, leaves.first);
        try testing.expectEqual(@as(u64, 1) << @intCast(b), @as(u64, leaves.last) + 1);
        try testing.expect(leaves.isKeyRange());
        try testing.expectEqual(@as(usize, 1) << @intCast(b -| 10), leaves.subtreeCount());
    }
}

test "invalid key sizes and subtree counts fail before allocation" {
    const seed: xmss.Seed = @splat(0);
    const fail = testing.failing_allocator;
    try testing.expectError(error.InvalidKeySize, SigningTree.generate(fail, testing.io, &seed, 33, .none));
    try testing.expectError(error.InvalidKeySize, SigningTree.subtreeRoot(&seed, 33, 0));
    try testing.expectError(error.InvalidKeySize, SigningTree.fromSubtrees(fail, &seed, 33, &.{}));
    try testing.expectError(error.InvalidSubtree, SigningTree.subtreeRoot(&seed, 32, 1 << 22));
    try testing.expectError(error.InvalidSubtreeCount, SigningTree.fromSubtrees(fail, &seed, 32, &.{}));
    try testing.expectError(error.OutOfMemory, SigningTree.generate(fail, testing.io, &seed, 32, .none));
}
