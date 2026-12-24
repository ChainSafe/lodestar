//! A signing tree owns the subtree roots and their ancestors in one allocation.
//! For repeated signing in the same block of 1,024 leaves, keep the result
//! of `prepareSubtree`. Both types hold only public data.

const std = @import("std");
const Allocator = std.mem.Allocator;
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const tree = @import("tree.zig");
const Checkpoint = @import("Checkpoint.zig");
const Subtree = @import("Subtree.zig");
const Hash = params.Hash;
const Seed = params.Seed;
const LeafRange = tree.LeafRange;
const SigningTree = @This();

public_key: layout.PublicKey,
leaves: LeafRange,
levels: tree.UpperLevels,
storage: []const Hash,

pub const GenerateOptions = struct {
    /// A child node counts each generated or restored subtree and one
    /// final step for the upper levels.
    progress: std.Progress.Node = .none,
    /// A private, trusted directory dedicated to this key. Repeat the call
    /// with the same seed and size to resume. Keep the directory until
    /// the public key and tree cache have been saved.
    checkpoint_dir: ?std.Io.Dir = null,
};

/// Generate a key for the first 2^log_leaves leaves. Pass 32 for the
/// full tree. Use a fresh, uniformly random seed for each key, even when
/// changing the number of leaves.
///
/// Subtrees can run in parallel on `io`. Cancellation waits for submitted work.
/// A checkpoint for a different key or format returns `error.InvalidCheckpoint`.
/// Concurrent use of the same checkpoint returns `error.CheckpointInUse`.
pub fn generate(
    allocator: Allocator,
    io: std.Io,
    seed: *const Seed,
    log_leaves: u6,
    options: GenerateOptions,
) !SigningTree {
    const leaves = try LeafRange.forKey(log_leaves);
    const count = leaves.subtreeCount();
    try io.checkCancel();
    const parameter = hash.deriveParameter(seed, leaves.last);
    const checkpoint = if (options.checkpoint_dir) |dir|
        try Checkpoint.open(io, dir, parameter, log_leaves)
    else
        null;
    defer if (checkpoint) |cp| cp.close(io);
    const storage = try allocator.alloc(Hash, tree.storedNodeCount(leaves));
    errdefer allocator.free(storage);
    const node = options.progress.start("Generating leanXMSS key", count + 1);
    defer node.end();

    var first: usize = 0;
    while (first < count) : (first += Checkpoint.roots_per_record) {
        const index: u32 = @intCast(first / Checkpoint.roots_per_record);
        const end = @min(first + Checkpoint.roots_per_record, count);
        const roots = storage[first..end];
        if (checkpoint) |cp| {
            try io.checkCancel();
            if (try cp.read(io, index, roots)) {
                node.setCompletedItems(end);
                continue;
            }
        }

        // An Io implementation may defer all submitted work until await.
        const max_pending = 64;
        var offset = first;
        while (offset < end) : (offset += max_pending) {
            var group: std.Io.Group = .init;
            errdefer group.cancel(io);
            const batch_end = @min(offset + max_pending, end);
            for (storage[offset..batch_end], offset..) |*root, i| {
                try io.checkCancel();
                group.async(io, generateSubtree, .{ &parameter, seed, leaves, i, root, node });
            }
            try group.await(io);
        }
        if (checkpoint) |cp| try cp.write(io, index, roots);
    }

    try io.checkCancel();
    const result = init(seed, leaves, parameter, storage);
    node.completeOne();
    return result;
}

/// Compute one subtree root independently for checkpointed key generation.
/// Use the same fresh seed and `log_leaves` for every offset of this key.
/// Offset i starts at leaf i * 1024.
pub fn subtreeRoot(seed: *const Seed, log_leaves: u6, offset: usize) !Hash {
    const leaves = try LeafRange.forKey(log_leaves);
    if (offset >= leaves.subtreeCount()) return error.InvalidSubtree;
    const parameter = hash.deriveParameter(seed, leaves.last);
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
/// this seed and `log_leaves`. The tree owns a copy of the roots.
pub fn fromSubtrees(allocator: Allocator, seed: *const Seed, log_leaves: u6, roots: []const Hash) !SigningTree {
    const leaves = try LeafRange.forKey(log_leaves);
    if (roots.len != leaves.subtreeCount()) return error.InvalidSubtreeCount;
    const parameter = hash.deriveParameter(seed, leaves.last);
    const storage = try allocator.alloc(Hash, tree.storedNodeCount(leaves));
    @memcpy(storage[0..roots.len], roots);
    return init(seed, leaves, parameter, storage);
}

fn init(seed: *const Seed, leaves: LeafRange, parameter: Hash, storage: []Hash) SigningTree {
    const levels = tree.buildUpperLevels(&parameter, seed, leaves, storage);
    return .{
        .public_key = .{ .parameter = parameter, .root = levels[levels.len - 1].nodes[0] },
        .leaves = leaves,
        .levels = levels,
        .storage = storage,
    };
}

pub fn deinit(self: *SigningTree, allocator: Allocator) void {
    allocator.free(self.storage);
    self.* = undefined;
}

/// Borrow the nodes at height 10 through 31 in increasing index order
/// until `deinit`. The root at height 32 is `public_key.root`.
pub fn nodesAtHeight(self: *const SigningTree, comptime height: u5) []const Hash {
    return self.levels[height - tree.cache_heights[0]].nodes;
}

/// Prepare the aligned block of 1,024 leaves containing `index`, clipped
/// to this key's range. The result can outlive the signing tree.
pub fn prepareSubtree(self: *const SigningTree, seed: *const Seed, index: u32) !Subtree {
    if (!self.leaves.contains(index)) return error.LeafOutOfRange;
    const parameter = hash.deriveParameter(seed, self.leaves.last);
    if (!std.mem.eql(u8, &parameter, &self.public_key.parameter)) return error.WrongSeed;

    var result: Subtree = undefined;
    result.public_key = self.public_key;
    result.key_leaves = self.leaves;
    result.leaves = try result.nodes.prepare(&parameter, seed, self.leaves, &self.levels, index);
    return result;
}

/// Rebuilds the subtree on each call. The caller must reserve `index`
/// durably before signing and never reuse it, even if signing fails.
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
    _ = @import("signing_tree_test.zig");
}
