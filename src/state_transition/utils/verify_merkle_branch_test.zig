//! Tests for `verify_merkle_branch.zig`.

const std = @import("std");
const types = @import("consensus_types");
const Sha256 = std.crypto.hash.sha2.Sha256;
const Root = types.primitive.Root.Type;
const verifyMerkleBranch = @import("verify_merkle_branch.zig").verifyMerkleBranch;

fn computeMerkleRoot(leaves: []const Root) Root {
    const depth = std.math.log2_int_ceil(usize, if (leaves.len <= 1) 2 else leaves.len);
    const width = @as(usize, 1) << @intCast(depth);
    var layer: [64]Root = undefined;
    const zero: Root = @splat(0);

    for (0..width) |i| {
        layer[i] = if (i < leaves.len) leaves[i] else zero;
    }

    var current_width = width;
    while (current_width > 1) {
        const half = current_width / 2;
        for (0..half) |i| {
            var tmp: [64]u8 = undefined;
            @memcpy(tmp[0..32], &layer[2 * i]);
            @memcpy(tmp[32..], &layer[2 * i + 1]);
            Sha256.hash(&tmp, &layer[i], .{});
        }
        current_width = half;
    }
    return layer[0];
}

fn computeMerkleProof(leaves: []const Root, index: usize, depth: usize) [33]Root {
    const width = @as(usize, 1) << @intCast(depth);
    var layers: [7][64]Root = undefined;
    const zero: Root = @splat(0);

    for (0..width) |i| {
        layers[0][i] = if (i < leaves.len) leaves[i] else zero;
    }

    for (1..depth + 1) |d| {
        const prev_width = @as(usize, 1) << @intCast(depth - d + 1);
        const half = prev_width / 2;
        for (0..half) |i| {
            var tmp: [64]u8 = undefined;
            @memcpy(tmp[0..32], &layers[d - 1][2 * i]);
            @memcpy(tmp[32..], &layers[d - 1][2 * i + 1]);
            Sha256.hash(&tmp, &layers[d][i], .{});
        }
    }

    var proof: [33]Root = @splat(zero);
    var idx = index;
    for (0..depth) |d| {
        const sibling = if (idx % 2 == 0) idx + 1 else idx - 1;
        proof[d] = layers[d][sibling];
        idx /= 2;
    }
    return proof;
}

test "verifyMerkleBranch accepts valid branches at depths 0..3" {
    const zero: Root = @splat(0);
    const empty_proof: [33]Root = @splat(zero);
    try std.testing.expect(verifyMerkleBranch(zero, &empty_proof, 0, 0, zero));
    const single_leaf: Root = @splat(0x42);
    try std.testing.expect(verifyMerkleBranch(single_leaf, &empty_proof, 0, 0, single_leaf));

    inline for (.{ 1, 2, 3 }) |depth| {
        const count = @as(usize, 1) << depth;
        var leaves: [count]Root = undefined;
        for (&leaves, 0..) |*leaf, i| @memset(leaf, @intCast(i + 0x10));

        const root = computeMerkleRoot(&leaves);
        for (0..count) |i| {
            const proof = computeMerkleProof(&leaves, i, depth);
            try std.testing.expect(verifyMerkleBranch(leaves[i], &proof, depth, i, root));
        }
    }
}

test "verifyMerkleBranch rejects wrong leaf, root, or index" {
    const zero: Root = @splat(0);
    var leaves: [4]Root = undefined;
    for (&leaves, 0..) |*leaf, i| @memset(leaf, @intCast(i + 1));

    const root = computeMerkleRoot(&leaves);
    const proof = computeMerkleProof(&leaves, 0, 2);
    const wrong_root: Root = @splat(0xFF);

    try std.testing.expect(!verifyMerkleBranch(leaves[1], &proof, 2, 0, root));
    try std.testing.expect(!verifyMerkleBranch(zero, &proof, 2, 0, root));
    try std.testing.expect(!verifyMerkleBranch(leaves[0], &proof, 2, 0, wrong_root));
    try std.testing.expect(!verifyMerkleBranch(leaves[0], &proof, 2, 1, root));
}
