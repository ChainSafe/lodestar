//! A validator's VRF tree (the PQ consensus spec): a Merkle tree of depth `VRF_TREE_DEPTH`,
//! hashed with SHAKE256, with one leaf per slot that commits to the validator's secret for that
//! slot. The validator registers the root, and its RANDAO reveal for a slot is the slot's secret
//! followed by the Merkle branch of the slot's leaf.
//!
//! `isValidProof` and the hashes are the spec's. `Tree` derives a tree from a seed the way
//! Lighthouse does for interop validators, which is not the spec's `compute_vrf_root`: see there.

const std = @import("std");
const c = @import("constants");
const Shake256 = std.crypto.hash.sha3.Shake256;

pub const Value = [c.VRF_VALUE_SIZE]u8;
pub const Seed = [32]u8;
/// A secret, then the Merkle branch of the leaf that commits to it, from the bottom up.
pub const Proof = [c.VRF_TREE_DEPTH + 1]Value;

pub const secret_domain = "VRF_SECRET";
/// The secrets of this many consecutive indices come from one SHAKE256 output stream.
pub const secret_batch_size = 1024;

/// The first `out.len` bytes of the SHAKE256 output of the concatenation of `parts`. The spec's
/// `shake256` with `out.len == VRF_VALUE_SIZE`.
pub fn shake256(out: []u8, parts: []const []const u8) void {
    var hasher = Shake256.init(.{});
    for (parts) |part| hasher.update(part);
    hasher.squeeze(out);
}

/// The parent of two nodes.
pub fn hashNodes(left: *const Value, right: *const Value) Value {
    var out: Value = undefined;
    shake256(&out, &.{ left, right });
    return out;
}

/// The leaf at `index`, which commits to `secret` (the spec's `compute_vrf_leaf`).
pub fn computeLeaf(secret: *const Value, index: u64) Value {
    var index_bytes: [8]u8 = undefined;
    std.mem.writeInt(u64, &index_bytes, index, .little);
    var out: Value = undefined;
    shake256(&out, &.{ c.VRF_LEAF_DOMAIN, secret, &index_bytes });
    return out;
}

/// The output stream that holds the secrets of `batch`, one after the other.
fn secretStream(seed: *const Seed, batch: u64) Shake256 {
    var batch_bytes: [8]u8 = undefined;
    std.mem.writeInt(u64, &batch_bytes, batch, .little);
    var hasher = Shake256.init(.{});
    hasher.update(secret_domain);
    hasher.update(seed);
    hasher.update(&batch_bytes);
    return hasher;
}

/// The secret for `index` of the tree of `seed` (the spec's `compute_vrf_secret`).
pub fn computeSecret(seed: *const Seed, index: u64) Value {
    var stream = secretStream(seed, index / secret_batch_size);
    defer std.crypto.secureZero(u8, std.mem.asBytes(&stream));
    // The secrets before this one in its batch.
    var skipped: [Shake256.block_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &skipped);
    var skip: usize = (index % secret_batch_size) * @sizeOf(Value);
    while (skip > 0) {
        const n = @min(skip, skipped.len);
        stream.squeeze(skipped[0..n]);
        skip -= n;
    }
    var out: Value = undefined;
    stream.squeeze(&out);
    return out;
}

/// The first `out.len` secrets of `batch`: those of the indices from
/// `batch * secret_batch_size` on. `out.len` is at most `secret_batch_size`.
pub fn computeSecretBatch(seed: *const Seed, batch: u64, out: []Value) void {
    std.debug.assert(out.len <= secret_batch_size);
    var stream = secretStream(seed, batch);
    defer std.crypto.secureZero(u8, std.mem.asBytes(&stream));
    stream.squeeze(std.mem.sliceAsBytes(out));
}

/// The root that `proof` gives for the leaf at index `slot`.
pub fn computeProofRoot(slot: u64, proof: *const Proof) Value {
    var value = computeLeaf(&proof[0], slot);
    for (proof[1..], 0..) |*sibling, height| {
        const parent = if ((slot >> @intCast(height)) & 1 == 1) hashNodes(sibling, &value) else hashNodes(&value, sibling);
        value = parent;
    }
    return value;
}

/// Whether `proof` reveals the secret that the leaf at index `slot` of the tree under `root`
/// commits to (the spec's `is_valid_vrf_proof`, given the validator's VRF root).
pub fn isValidProof(root: *const [c.VRF_VALUE_SIZE]u8, slot: u64, proof: *const [c.VRF_TREE_DEPTH + 1][c.VRF_VALUE_SIZE]u8) bool {
    return std.mem.eql(u8, &computeProofRoot(slot, proof), root);
}

/// The roots of the trees of zero leaves, by height: `zero_roots[0]` is the zero leaf.
pub fn zeroRoots() [c.VRF_TREE_DEPTH]Value {
    var roots: [c.VRF_TREE_DEPTH]Value = undefined;
    roots[0] = @splat(0);
    for (roots[1..], roots[0 .. roots.len - 1]) |*root, *below| root.* = hashNodes(below, below);
    return roots;
}

/// The deepest `Tree.init` builds: `2^24` slots, years of them. Building one hashes about
/// `2^25` times.
pub const max_populated_depth = 24;
/// The subtrees whose roots a `Tree` keeps have one batch of secrets each.
const subtree_depth = std.math.log2_int(u64, secret_batch_size);

/// The VRF tree of `seed` with only the leaves of the first `2^populated_depth` slots
/// populated, as Lighthouse's `VrfTree`.
///
/// The spec's tree has a leaf for each of `2^VRF_TREE_DEPTH` slots, which takes billions of
/// hashes to derive. Here the leaves from `2^populated_depth` on are zero, so the root differs
/// from the spec's `compute_vrf_root(seed)` unless `populated_depth` is `VRF_TREE_DEPTH`. That is
/// a valid tree: a proof verifies against its root at every populated slot, and the validator
/// cannot propose at a later one.
///
/// The tree keeps the nodes above its subtrees of `secret_batch_size` leaves, and rebuilds one
/// subtree for each proof.
pub const Tree = struct {
    allocator: std.mem.Allocator,
    seed: Seed,
    populated_depth: u8,
    /// The nodes above the populated subtrees as a binary heap: node 1 is the root of the
    /// populated part, and the subtree roots start at `nodes.len / 2`.
    nodes: []Value,
    zero_roots: [c.VRF_TREE_DEPTH]Value,
    root: Value,

    /// Hashes about `2 * 2^populated_depth` times, on the calling thread.
    pub fn init(allocator: std.mem.Allocator, seed: *const Seed, populated_depth: u8) (std.mem.Allocator.Error || error{InvalidDepth})!Tree {
        if (populated_depth > max_populated_depth) return error.InvalidDepth;
        const leaves_depth = @min(populated_depth, subtree_depth);
        const subtrees = @as(usize, 1) << @intCast(populated_depth - leaves_depth);

        const nodes = try allocator.alloc(Value, 2 * subtrees);
        errdefer allocator.free(nodes);
        const leaves = try allocator.alloc(Value, @as(usize, 1) << @intCast(leaves_depth));
        defer {
            std.crypto.secureZero(u8, std.mem.sliceAsBytes(leaves));
            allocator.free(leaves);
        }

        for (nodes[subtrees..], 0..) |*subtree_root, index| {
            subtree_root.* = buildSubtree(seed, leaves, index, null);
        }
        var index = subtrees;
        while (index > 1) {
            index -= 1;
            nodes[index] = hashNodes(&nodes[2 * index], &nodes[2 * index + 1]);
        }

        const zero_roots = zeroRoots();
        var root = nodes[1];
        for (zero_roots[populated_depth..]) |*zero| {
            const parent = hashNodes(&root, zero);
            root = parent;
        }
        return .{
            .allocator = allocator,
            .seed = seed.*,
            .populated_depth = populated_depth,
            .nodes = nodes,
            .zero_roots = zero_roots,
            .root = root,
        };
    }

    pub fn deinit(self: *Tree) void {
        std.crypto.secureZero(u8, &self.seed);
        self.allocator.free(self.nodes);
        self.* = undefined;
    }

    /// The number of slots the tree has a proof for.
    pub fn populatedSlots(self: *const Tree) u64 {
        return @as(u64, 1) << @intCast(self.populated_depth);
    }

    /// The VRF proof for `slot` (the spec's `compute_vrf_proof` of this tree): its secret, then
    /// the Merkle branch of its leaf. May run on several threads at once.
    pub fn proof(self: *const Tree, slot: u64) (std.mem.Allocator.Error || error{SlotNotPopulated})!Proof {
        if (slot >= self.populatedSlots()) return error.SlotNotPopulated;
        const leaves_depth = @min(self.populated_depth, subtree_depth);
        const leaves = try self.allocator.alloc(Value, @as(usize, 1) << @intCast(leaves_depth));
        defer {
            std.crypto.secureZero(u8, std.mem.sliceAsBytes(leaves));
            self.allocator.free(leaves);
        }

        var out: Proof = undefined;
        out[0] = computeSecret(&self.seed, slot);
        const subtree_index: usize = @intCast(slot >> @intCast(leaves_depth));
        _ = buildSubtree(&self.seed, leaves, subtree_index, .{
            .leaf = @intCast(slot & (leaves.len - 1)),
            .branch = out[1..][0..leaves_depth],
        });

        var node = self.nodes.len / 2 + subtree_index;
        for (out[1 + leaves_depth ..][0 .. self.populated_depth - leaves_depth]) |*sibling| {
            sibling.* = self.nodes[node ^ 1];
            node /= 2;
        }
        @memcpy(out[1 + self.populated_depth ..], self.zero_roots[self.populated_depth..]);
        return out;
    }

    const Path = struct {
        leaf: usize,
        /// One sibling per level of the subtree.
        branch: []Value,
    };

    /// The root of subtree `index`, with `leaves` as scratch for its leaves. Writes the branch of
    /// `path.leaf` to `path.branch` if given.
    fn buildSubtree(seed: *const Seed, leaves: []Value, index: usize, path: ?Path) Value {
        const first: u64 = @as(u64, index) * leaves.len;
        computeSecretBatch(seed, first / secret_batch_size, leaves);
        for (leaves, first..) |*value, leaf_index| {
            const leaf = computeLeaf(value, leaf_index);
            value.* = leaf;
        }

        var width = leaves.len;
        var height: usize = 0;
        while (width > 1) : (height += 1) {
            if (path) |p| p.branch[height] = leaves[(p.leaf >> @intCast(height)) ^ 1];
            for (0..width / 2) |i| {
                const parent = hashNodes(&leaves[2 * i], &leaves[2 * i + 1]);
                leaves[i] = parent;
            }
            width /= 2;
        }
        return leaves[0];
    }
};

/// The populated depth of the VRF tree of an interop validator, as Lighthouse's
/// `genesis::INTEROP_VRF_TREE_DEPTH`: it can propose in the first `2^14` slots.
pub const interop_populated_depth = 14;

/// The VRF seed of an interop validator, `sha256("vrf-seed" || bls_secret_key)`, with the secret
/// key in its 32-byte big-endian encoding.
pub fn interopSeed(bls_secret_key: *const [32]u8) Seed {
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    hasher.update("vrf-seed");
    hasher.update(bls_secret_key);
    return hasher.finalResult();
}

test {
    _ = @import("root_test.zig");
}
