const std = @import("std");
const testing = std.testing;
const Sha256 = std.crypto.hash.sha2.Sha256;

const Bytes32 = @import("../types.zig").Bytes32;
const merkle = @import("merkle.zig");

fn digestOf(parts: []const []const u8) Bytes32 {
    var hasher = Sha256.init(.{});
    for (parts) |part| hasher.update(part);
    var digest: Bytes32 = undefined;
    hasher.final(&digest);
    return digest;
}

test "a leaf is hashed under 0x00 and a node under 0x01" {
    const left = merkle.leafHash("left");
    const right = merkle.leafHash("right");
    try testing.expectEqualSlices(u8, &digestOf(&.{ "\x00", "left" }), &left);
    try testing.expectEqualSlices(u8, &digestOf(&.{ "\x01", &left, &right }), &merkle.nodeHash(&left, &right));
    try testing.expect(!std.mem.eql(u8, &merkle.nodeHash(&left, &right), &merkle.nodeHash(&right, &left)));
}

test "the width of a tree is the next power of two, of any count a peer names" {
    const cases = [_][2]u64{ .{ 0, 1 }, .{ 1, 1 }, .{ 2, 2 }, .{ 3, 4 }, .{ 4, 4 }, .{ 5, 8 }, .{ 256, 256 }, .{ 257, 512 }, .{ 1024, 1024 } };
    for (cases) |case| try testing.expectEqual(case[1], merkle.treeWidth(@intCast(case[0])));
    try testing.expectEqual(@as(u64, 1 << 32), merkle.treeWidth(std.math.maxInt(u32)));
    try testing.expectEqual(@as(usize, 32), merkle.proofLen(std.math.maxInt(u32)));
    try testing.expectEqual(@as(usize, 0), merkle.proofLen(1));
    try testing.expectEqual(@as(usize, 7), merkle.proofLen(128));
}

test "the tree is the one hashed node by node over leaves padded with zero digests" {
    var tree = try merkle.Tree.init(testing.allocator);
    defer tree.deinit(testing.allocator);
    var leaves: [70]Bytes32 = undefined;
    for (&leaves, 0..) |*leaf, i| leaf.* = merkle.leafHash(&.{ @intCast(i), 1, 2 });

    for (0..leaves.len + 1) |count| {
        const width: usize = @intCast(merkle.treeWidth(@intCast(count)));
        var level: [128]Bytes32 = @splat(@splat(0));
        @memcpy(level[0..count], leaves[0..count]);
        var len = width;
        while (len > 1) : (len /= 2) {
            for (0..len / 2) |i| level[i] = merkle.nodeHash(&level[2 * i], &level[2 * i + 1]);
        }
        tree.build(leaves[0..count]);
        try testing.expectEqualSlices(u8, &level[0], &tree.root());

        var buffer: merkle.Proof = undefined;
        for (0..count) |i| {
            const index: u32 = @intCast(i);
            const proof = tree.proof(i, &buffer);
            try testing.expectEqual(merkle.proofLen(@intCast(count)), proof.len);
            try testing.expect(merkle.verifyLeafPath(&tree.root(), &leaves[i], index, @intCast(count), proof));
            try testing.expectEqualSlices(u8, &leaves[i], &tree.leaf(i));
        }
    }
}

test "a proof is of one leaf, one place and one count" {
    var tree = try merkle.Tree.init(testing.allocator);
    defer tree.deinit(testing.allocator);
    var leaves: [10]Bytes32 = undefined;
    for (&leaves, 0..) |*leaf, i| leaf.* = merkle.leafHash(&.{@intCast(i)});
    tree.build(&leaves);
    const root = tree.root();
    var buffer: merkle.Proof = undefined;
    const proof = tree.proof(3, &buffer);
    try testing.expectEqual(@as(usize, 4), proof.len);
    try testing.expect(merkle.verifyLeafPath(&root, &leaves[3], 3, 10, proof));

    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[4], 3, 10, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 2, 10, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 0, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 3, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 10, 10, proof));
    // A count of another width has a proof of another length.
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 8, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 17, proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 10, proof[0..3]));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, std.math.maxInt(u32), proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], std.math.maxInt(u32), std.math.maxInt(u32), proof));
    // A proof longer than the wire carries is refused whatever the count.
    const long: [merkle.max_proof_depth + 1]Bytes32 = @splat(@splat(0));
    try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 1 << 15, &long));

    // A padding leaf is no chunk: its place is past the count, though the
    // zero digest there has a path to the root.
    var padded: [16]Bytes32 = @splat(@splat(0));
    @memcpy(padded[0..10], &leaves);
    var wide = try merkle.Tree.init(testing.allocator);
    defer wide.deinit(testing.allocator);
    wide.build(&padded);
    try testing.expectEqualSlices(u8, &root, &wide.root());
    var pad_buffer: merkle.Proof = undefined;
    const pad_proof = wide.proof(10, &pad_buffer);
    try testing.expect(merkle.verifyLeafPath(&root, &padded[10], 10, 16, pad_proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &padded[10], 10, 10, pad_proof));
    try testing.expect(!merkle.verifyLeafPath(&root, &padded[10], 10, 9, pad_proof));

    var bad = buffer;
    for (0..proof.len) |step| {
        bad = buffer;
        bad[step][31] ^= 1;
        try testing.expect(!merkle.verifyLeafPath(&root, &leaves[3], 3, 10, bad[0..proof.len]));
    }
    var other = root;
    other[0] ^= 1;
    try testing.expect(!merkle.verifyLeafPath(&other, &leaves[3], 3, 10, proof));
}

test "one leaf is its own root" {
    var tree = try merkle.Tree.init(testing.allocator);
    defer tree.deinit(testing.allocator);
    const leaf = merkle.leafHash("only");
    tree.build(&.{leaf});
    try testing.expectEqualSlices(u8, &leaf, &tree.root());
    var buffer: merkle.Proof = undefined;
    try testing.expectEqual(@as(usize, 0), tree.proof(0, &buffer).len);
    try testing.expect(merkle.verifyLeafPath(&leaf, &leaf, 0, 1, &.{}));
}
