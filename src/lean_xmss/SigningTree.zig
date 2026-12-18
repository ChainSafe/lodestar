//! A signing tree owns the subtree roots and their ancestors in one allocation.
//! For repeated signing in the same block of 1,024 leaves, keep the result
//! of `prepareSubtree`. Both types hold only public data.

const std = @import("std");
const Allocator = std.mem.Allocator;
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const tree = @import("tree.zig");
const Subtree = @import("Subtree.zig");
const Hash = params.Hash;
const Seed = params.Seed;
const LeafRange = tree.LeafRange;
const SigningTree = @This();

public_key: layout.PublicKey,
leaves: LeafRange,
levels: tree.UpperLevels,
storage: []const Hash,

/// Generate all 2^32 leaves from a uniformly random, secret seed.
/// Subtrees can run in parallel on `io`. Cancellation waits for submitted work.
/// A child of `progress` counts each subtree and one final step for the upper
/// levels. Pass `.none` to disable reporting.
pub fn generate(
    allocator: Allocator,
    io: std.Io,
    seed: *const Seed,
    progress: std.Progress.Node,
) !SigningTree {
    return generateRange(allocator, io, seed, .all, progress);
}

/// Generate a test key for an inclusive leaf range. Restricting the range
/// changes the public key even with the same seed. Use `prepareSubtree`
/// to cache leaves of an existing key.
pub fn generatePruned(
    allocator: Allocator,
    io: std.Io,
    seed: *const Seed,
    leaves: LeafRange,
    progress: std.Progress.Node,
) !SigningTree {
    return generateRange(allocator, io, seed, leaves, progress);
}

fn generateRange(
    allocator: Allocator,
    io: std.Io,
    seed: *const Seed,
    leaves: LeafRange,
    progress: std.Progress.Node,
) !SigningTree {
    const count = try leaves.subtreeCount();
    try io.checkCancel();
    const storage = try allocator.alloc(Hash, tree.storedNodeCount(leaves));
    errdefer allocator.free(storage);
    const parameter = hash.deriveParameter(seed, leaves.first, leaves.last);
    const node = progress.start("Generating leanXMSS key", count + 1);
    defer node.end();

    // An Io implementation may defer all submitted work until await.
    const max_pending = 64;
    var offset: usize = 0;
    while (offset < count) {
        const end = @min(offset + max_pending, count);
        var group: std.Io.Group = .init;
        errdefer group.cancel(io);
        for (storage[offset..end], offset..) |*root, i| {
            try io.checkCancel();
            group.async(io, generateSubtree, .{ &parameter, seed, leaves, i, root, node });
        }
        try group.await(io);
        offset = end;
    }

    try io.checkCancel();
    const result = init(seed, leaves, parameter, storage);
    node.completeOne();
    return result;
}

/// Compute one subtree root independently for checkpointed key generation.
/// Offsets start at 0 within the range. For the two leaves 2047 and 2048,
/// offsets 0 and 1 select subtrees 1 and 2 of the full tree.
pub fn subtreeRoot(seed: *const Seed, leaves: LeafRange, offset: usize) !Hash {
    if (offset >= try leaves.subtreeCount()) return error.InvalidSubtree;
    const parameter = hash.deriveParameter(seed, leaves.first, leaves.last);
    return tree.subtreeRoot(&parameter, seed, leaves, offset);
}

fn generateSubtree(
    parameter: *const Hash,
    seed: *const Seed,
    leaves: LeafRange,
    offset: usize,
    root: *Hash,
    progress: std.Progress.Node,
) void {
    root.* = tree.subtreeRoot(parameter, seed, leaves, offset);
    progress.completeOne();
}

/// Supply trusted outputs of `subtreeRoot` in increasing offset order for
/// this seed and range. The tree owns a copy of the roots.
pub fn fromSubtrees(allocator: Allocator, seed: *const Seed, leaves: LeafRange, roots: []const Hash) !SigningTree {
    if (roots.len != try leaves.subtreeCount()) return error.InvalidSubtreeCount;
    const parameter = hash.deriveParameter(seed, leaves.first, leaves.last);
    const storage = try allocator.alloc(Hash, tree.storedNodeCount(leaves));
    @memcpy(storage[0..roots.len], roots);
    return init(seed, leaves, parameter, storage);
}

fn init(seed: *const Seed, leaves: LeafRange, parameter: Hash, storage: []Hash) SigningTree {
    const levels = tree.buildUpperLevels(&parameter, seed, leaves, storage);
    return .{
        .public_key = .{ .root = levels[levels.len - 1].nodes[0], .parameter = parameter },
        .leaves = leaves,
        .levels = levels,
        .storage = storage,
    };
}

pub fn deinit(self: *SigningTree, allocator: Allocator) void {
    allocator.free(self.storage);
    self.* = undefined;
}

/// Nodes in increasing index order, borrowed until deinit.
pub fn nodesAtHeight(self: *const SigningTree, comptime height: u5) []const Hash {
    return self.levels[height - tree.cache_heights[0]].nodes;
}

/// Prepare the aligned block of 1,024 leaves containing `index`, clipped
/// to this key's range. The result can outlive the signing tree.
pub fn prepareSubtree(self: *const SigningTree, seed: *const Seed, index: u32) !Subtree {
    if (!self.leaves.contains(index)) return error.LeafOutOfRange;
    const parameter = hash.deriveParameter(seed, self.leaves.first, self.leaves.last);
    if (!std.mem.eql(u8, &parameter, &self.public_key.parameter)) return error.WrongSeed;

    var result: Subtree = undefined;
    result.public_key = self.public_key;
    result.key_leaves = self.leaves;
    result.leaves = try result.nodes.prepare(&parameter, seed, self.leaves, &self.levels, index);
    return result;
}

/// Rebuilds the subtree on each call. The caller must reserve `index`
/// durably before signing and never use it again with this key.
pub fn sign(
    self: *const SigningTree,
    seed: *const Seed,
    index: u32,
    message: *const params.Message,
) !layout.Signature {
    const subtree = try self.prepareSubtree(seed, index);
    return subtree.sign(seed, index, message);
}

test {
    _ = @import("SigningTree_test.zig");
}
