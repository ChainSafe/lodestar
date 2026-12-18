const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const xmss = @import("root.zig");
const SigningTree = xmss.SigningTree;
const LeafRange = xmss.LeafRange;
const max = std.math.maxInt(u32);

test "the last subtree root of the full key agrees with evm/xmss.py" {
    var seed: xmss.Seed = undefined;
    for (&seed, 0..) |*byte, i| byte.* = @intCast(i);
    const last = try LeafRange.all.subtreeCount() - 1;
    const root = try SigningTree.subtreeRoot(&seed, .all, last);
    try testing.expectEqualStrings("ce8c7a2d59dc782d28141a9b413ac0d7b7b2b25d", &std.fmt.bytesToHex(root, .lower));
}

test "pruned keys and deterministic signatures agree with ethereum/lean-xmss 5856693ec1 evm/xmss.py" {
    const cases = [_]struct {
        leaves: LeafRange,
        index: u32,
        public_key: []const u8,
        body_sha256: []const u8,
    }{
        .{
            .leaves = .{ .first = 7, .last = 7 },
            .index = 7,
            .public_key = "a8a8164029a65b6b2a277dcb41826914e4153709e077f0fb6b50d82478e52eb65557077379d41c8b",
            .body_sha256 = "0efb7ac4367b6cb487b5ed79a290bfa136b043fe03278be941821534512e96a9",
        },
        .{
            .leaves = .{ .first = 0, .last = 2 },
            .index = 0,
            .public_key = "e67bfa1be001ebb8a853531842c2d0623f11c080759263eb242695d39f49223722d55669ecb8d0ee",
            .body_sha256 = "0d109a5147bb16b34ade2454caa0c1616934ee41b60e251617277a1099303339",
        },
        .{
            .leaves = .{ .first = 1020, .last = 1030 },
            .index = 1024,
            .public_key = "aa8c1740a128259bd31393dcbf6d160700cc29d356f6061df4b27a7e77175d22869e082d720fac32",
            .body_sha256 = "3944e25a04e698e94b8ddf2a20affa5a938a2f2872f8dd45ea7aadb3b1dd1a7e",
        },
        .{
            .leaves = .{ .first = max - 2, .last = max },
            .index = max,
            .public_key = "d922b715dfdab85b5cfc05de667411a3c557a71ed596bb428b64c308bc2646d43d3799927530d739",
            .body_sha256 = "07da93a5cf3455eec4315dfe2d0536f2eb4f0302d0576e64c12aefc4e4c6916e",
        },
        .{
            .leaves = .{ .first = 0x7fff_ffff, .last = 0x8000_0000 },
            .index = 0x7fff_ffff,
            .public_key = "18e60e5d80ca95d9d1d31e100bb54cc83edbd136cd47bd874809aee1d6a334c87c7a4bd307e911ed",
            .body_sha256 = "470bf691ea062359ce716991c151d7bc12bafb07d2fd05051a84916a417d2f85",
        },
        .{
            .leaves = .{ .first = 1018, .last = 2050 },
            .index = 1200,
            .public_key = "e74e942bed5f2ba702ade6d6d408eea99d613412558092d63d3d02a87116a4f3ca111a961d9bf12e",
            .body_sha256 = "c883bead5e289dbfa1aa185c1452f30e1414086deeb6a64dd42d6d91f8b2b19d",
        },
        .{
            .leaves = .{ .first = max - 8, .last = max },
            .index = max,
            .public_key = "fcbf101b2b49da374292fd518857ce479f1511b758b071965ac95eb1553c78d329aa01ec7f077b40",
            .body_sha256 = "19edf5f47a15a2454d31971282a70ccba0d04347016c2d12c5141456dd466606",
        },
    };
    var message: xmss.Message = undefined;
    for (&message, 0..) |*byte, i| byte.* = @intCast(3 * i + 7);
    var keys: [cases.len]xmss.PublicKey = undefined;
    var signatures: [cases.len]xmss.Signature = undefined;
    var items: [cases.len]xmss.Verification = undefined;
    for (cases, 0..) |case, k| {
        const index = case.index;
        errdefer std.debug.print("case {d}, index {d}\n", .{ k, index });
        const seed: xmss.Seed = @splat(@intCast(k));
        var tree = try SigningTree.generatePruned(allocator, testing.io, &seed, case.leaves, .none);
        defer tree.deinit(allocator);
        try testing.expectEqualStrings(case.public_key, &std.fmt.bytesToHex(tree.public_key.asBytes().*, .lower));
        const sig = try tree.sign(&seed, index, &message);
        var digest: [32]u8 = undefined;
        try testing.expectEqual(index, std.mem.readInt(u32, sig.asBytes()[0..4], .little));
        std.crypto.hash.sha2.Sha256.hash(sig.asBytes()[4..], &digest, .{});
        try testing.expectEqualStrings(case.body_sha256, &std.fmt.bytesToHex(digest, .lower));
        keys[k] = tree.public_key;
        signatures[k] = sig;
        items[k] = .{ .public_key = &keys[k], .message = &message, .signature = &signatures[k] };
    }
    var valid: [cases.len]bool = undefined;
    try xmss.verifyMany(&items, &valid);
    try testing.expectEqual(@as([cases.len]bool, @splat(true)), valid);
}

test "parallel generation matches a tree restored from independent subtrees" {
    const seed: xmss.Seed = @splat(9);
    const leaves: LeafRange = .{ .first = 0x1_03f0, .last = 0x1_0810 };
    var roots: [3]xmss.Hash = undefined;
    try testing.expectEqual(roots.len, try leaves.subtreeCount());
    for ([_]usize{ 2, 0, 1 }) |i| roots[i] = try SigningTree.subtreeRoot(&seed, leaves, i);

    var tree = try SigningTree.fromSubtrees(allocator, &seed, leaves, &roots);
    defer tree.deinit(allocator);
    var generated = try SigningTree.generatePruned(allocator, testing.io, &seed, leaves, .none);
    defer generated.deinit(allocator);
    try testing.expectEqual(tree.public_key, generated.public_key);

    var expected: [60]u8 = undefined;
    _ = try std.fmt.hexToBytes(&expected, "98a6c8b08c9784ff44a17148e7ae16a741eaa625" ++
        "e4e5bc4fc9e1a2860dbf67b2c7efc2a447bb8460" ++
        "5c5e359b6944b518c7e4202acdf957ee9a7c51f5");
    try testing.expectEqualSlices(u8, &expected, std.mem.sliceAsBytes(&roots));
    @memset(&roots, @splat(0));
    try testing.expectEqualSlices(xmss.Hash, generated.storage, tree.storage);

    const message: xmss.Message = @splat(1);
    const original = try generated.sign(&seed, leaves.last, &message);
    const restored = try tree.sign(&seed, leaves.last, &message);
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
    const leaves: LeafRange = .{ .first = 1023, .last = 1024 };
    try testing.expectError(error.Canceled, SigningTree.generatePruned(allocator, io, &seed, leaves, .none));
    try testing.expectEqual(1, state.completed);
}

test "signing rejects out-of-range indices, a wrong seed and a corrupted root" {
    const seed: xmss.Seed = @splat(0);
    const leaves: LeafRange = .{ .first = 7, .last = 7 };
    var tree = try SigningTree.generatePruned(allocator, testing.io, &seed, leaves, .none);
    defer tree.deinit(allocator);
    const message: xmss.Message = @splat(0);
    try testing.expectError(error.LeafOutOfRange, tree.sign(&seed, 6, &message));
    try testing.expectError(error.LeafOutOfRange, tree.sign(&seed, 8, &message));
    try testing.expectError(error.WrongSeed, tree.sign(&@splat(1), 7, &message));

    tree.public_key.root[0] ^= 1;
    try testing.expectError(error.SignatureFault, tree.sign(&seed, 7, &message));
}

test "invalid ranges and subtree counts fail before allocation" {
    const seed: xmss.Seed = @splat(0);
    const fail = testing.failing_allocator;
    try testing.expectEqual(1 << 22, try LeafRange.all.subtreeCount());
    try testing.expectError(error.InvalidRange, SigningTree.generatePruned(fail, testing.io, &seed, .{ .first = 9, .last = 8 }, .none));
    try testing.expectError(error.InvalidSubtree, SigningTree.subtreeRoot(&seed, .all, 1 << 22));
    try testing.expectError(error.InvalidSubtreeCount, SigningTree.fromSubtrees(fail, &seed, .all, &.{}));
    try testing.expectError(error.OutOfMemory, SigningTree.generate(fail, testing.io, &seed, .none));
}
