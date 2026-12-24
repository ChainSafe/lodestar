//! The leaves in a subtree share the upper 22 siblings of their authentication
//! paths. The subtree owns those siblings and the nodes below its root.
//! Signers can share it read-only.

const std = @import("std");
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const tree = @import("tree.zig");
const verify = @import("verify.zig").verify;
const wots = @import("wots.zig");
const Subtree = @This();

public_key: layout.PublicKey,
/// The original key range is part of seed derivation.
key_leaves: tree.LeafRange,
/// The indices this subtree can sign.
leaves: tree.LeafRange,
nodes: tree.SubtreeNodes,

pub const cache_heights = tree.cache_heights;

/// The public parameter depends on both the seed and the leaf range.
/// With a trusted key, a match at another size means the cache bounds are wrong.
pub fn validateCacheRange(
    seed: *const params.Seed,
    key: *const layout.PublicKey,
    leaves: tree.LeafRange,
) error{ InvalidCache, WrongSeed }!void {
    if (!leaves.isKeyRange()) return error.InvalidCache;
    const parameter = hash.deriveParameter(seed, leaves.last);
    if (std.mem.eql(u8, &parameter, &key.parameter)) return;

    for (0..params.tree_height + 1) |b| {
        const candidate = tree.LeafRange.forKey(@intCast(b)) catch unreachable;
        if (candidate.last == leaves.last) continue;
        const other = hash.deriveParameter(seed, candidate.last);
        if (std.mem.eql(u8, &other, &key.parameter)) return error.InvalidCache;
    }
    return error.WrongSeed;
}

/// `cache.leaves` covers the first 2^b leaves. Its `readNodes(height, first, out)`
/// fills a slice of hashes starting at an absolute node index. Each group
/// is authenticated from the trusted public key down to the subtree root.
pub fn fromCache(
    seed: *const params.Seed,
    key: *const layout.PublicKey,
    index: u32,
    cache: anytype,
) !Subtree {
    const leaves = cache.leaves;
    try validateCacheRange(seed, key, leaves);
    if (!leaves.contains(index)) return error.LeafOutOfRange;
    var result: Subtree = undefined;
    result.public_key = key.*;
    result.key_leaves = leaves;
    result.leaves = try result.nodes.prepareCached(key, seed, leaves, index, cache);
    return result;
}

/// The caller must durably reserve `index` before signing, across all
/// signers and restarts. Preparing a subtree does not reserve its leaves.
pub fn sign(
    self: *const Subtree,
    seed: *const params.Seed,
    index: u32,
    message: *const params.Message,
) !layout.Signature {
    if (!self.leaves.contains(index)) return error.LeafOutOfRange;
    const parameter = &self.public_key.parameter;
    var sig: layout.Signature = undefined;
    errdefer std.crypto.secureZero(u8, std.mem.asBytes(&sig));
    {
        var material: layout.SigningMaterial = undefined;
        defer std.crypto.secureZero(u8, &material.prf);
        hash.deriveSigningMaterial(seed, self.key_leaves.last, &material);
        if (!std.mem.eql(u8, &material.parameter, parameter)) return error.WrongSeed;
        try wots.sign(&self.public_key, seed, &material.prf, index, message, &sig.randomizer, &sig.chains);
    }
    sig.leaf_index = layout.be32(index);
    self.nodes.authenticationPath(index, &sig.path);

    if (!verify(&self.public_key, message, &sig)) return error.SignatureFault;
    return sig;
}

test {
    _ = @import("Subtree_test.zig");
}
