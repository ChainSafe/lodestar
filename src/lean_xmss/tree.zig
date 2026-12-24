//! The leaves are at height 0 and the root is at height 32. At each height,
//! nodes are numbered from left to right starting at 0. On the path from
//! leaf `i` to the root, the node at height `h` has index `i >> h`. Below
//! the root, flipping the low bit of that index selects its sibling.
//!
//! A key with 2^b leaves has a complete subtree up to height b. At
//! heights b through 31 the only sibling is node 1, a surrogate derived
//! from the seed, public parameter and height.

const std = @import("std");
const assert = std.debug.assert;
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const wots = @import("wots.zig");
const Hash = params.Hash;
const Seed = params.Seed;
const tree_height = params.tree_height;

const subtree_height = 10;
const leaves_per_subtree = 1 << subtree_height;
pub const cache_heights = [_]u5{ subtree_height, 18, 25 };

/// The first level holds the subtree roots. The last holds the tree root.
pub const UpperLevels = [tree_height - subtree_height + 1]Level;

fn parentInput(parameter: *const Hash, height: u32, index: u32, children: [2]Hash) layout.ParentInput {
    assert(height >= 1 and height <= tree_height);
    return .{
        .parameter = parameter.*,
        .address = layout.address(.parent, 0, height, index),
        .children = children,
    };
}

pub fn pathParentInput(
    parameter: *const Hash,
    leaf_index: u32,
    height: usize,
    node: Hash,
    sibling: Hash,
) layout.ParentInput {
    const node_index = leaf_index >> @intCast(height);
    const children: [2]Hash = if (node_index & 1 == 0) .{ node, sibling } else .{ sibling, node };
    return parentInput(parameter, @intCast(height + 1), node_index >> 1, children);
}

pub fn rootFromPath(parameter: *const Hash, leaf_index: u32, leaf: Hash, path: *const [tree_height]Hash) Hash {
    var node = leaf;
    for (path, 0..) |sibling, height| {
        const input = pathParentInput(parameter, leaf_index, height, node, sibling);
        node = hash.one(layout.ParentInput, &input);
    }
    return node;
}

/// Inclusive leaf indices. A key covers the first 2^b leaves. Reservations
/// and subtrees can start at any leaf within the key.
pub const LeafRange = struct {
    first: u32,
    last: u32,

    pub const all: LeafRange = .{ .first = 0, .last = std.math.maxInt(u32) };

    pub fn forKey(log_leaves: u6) error{InvalidKeySize}!LeafRange {
        if (log_leaves > tree_height) return error.InvalidKeySize;
        return .{ .first = 0, .last = @intCast((@as(u64, 1) << log_leaves) - 1) };
    }

    pub fn isKeyRange(leaves: LeafRange) bool {
        return leaves.first == 0 and std.math.isPowerOfTwo(@as(u64, leaves.last) + 1);
    }

    pub fn contains(leaves: LeafRange, index: u32) bool {
        return index >= leaves.first and index <= leaves.last;
    }

    /// The aligned subtree containing `index`, clipped to this key's range.
    pub fn subtreeContaining(leaves: LeafRange, index: u32) LeafRange {
        assert(leaves.isKeyRange() and leaves.contains(index));
        return subtreeRange(leaves, index >> subtree_height);
    }

    /// Number of aligned blocks of up to 1,024 leaves in a key.
    pub fn subtreeCount(leaves: LeafRange) usize {
        return leaves.nodeCountAtHeight(subtree_height);
    }

    /// Requires a key range and a height from 10 through 32, inclusive.
    pub fn nodeCountAtHeight(leaves: LeafRange, height: u6) usize {
        assert(leaves.isKeyRange() and height >= subtree_height and height <= tree_height);
        return @intCast((@as(u64, leaves.last) >> height) + 1);
    }
};

pub fn storedNodeCount(leaves: LeafRange) usize {
    var total: usize = 0;
    for (subtree_height..tree_height + 1) |height| total += leaves.nodeCountAtHeight(@intCast(height));
    return total;
}

/// A contiguous run of nodes at one height. `nodes[0]` has index `first`
/// in the full tree. Surrogates are computed on demand.
const Level = struct {
    height: u32,
    first: u32,
    nodes: []const Hash,

    fn at(level: Level, parameter: *const Hash, seed: *const Seed, index: u32) Hash {
        if (index - level.first < level.nodes.len) return level.nodes[index - level.first];
        assert(level.first == 0 and level.nodes.len == 1 and index == 1);
        return hash.surrogate(parameter, seed, level.height);
    }

    /// `out` may start at `level.nodes[0]`.
    fn parents(level: Level, parameter: *const Hash, seed: *const Seed, out: []Hash) Level {
        assert(level.height < tree_height and std.math.isPowerOfTwo(level.nodes.len));
        assert(level.first & 1 == 0);
        const height = level.height + 1;
        const first = level.first >> 1;
        const nodes = out[0..@max(1, level.nodes.len / 2)];
        if (level.nodes.len == 1) {
            assert(level.first == 0);
            const sibling = hash.surrogate(parameter, seed, level.height);
            const input = parentInput(parameter, height, 0, .{ level.nodes[0], sibling });
            nodes[0] = hash.one(layout.ParentInput, &input);
        } else {
            hashPairs(parameter, height, first, level.nodes, nodes);
        }
        return .{ .height = height, .first = first, .nodes = nodes };
    }
};

/// For in-place hashing, each batch reads both children of every pair
/// before writing any parents over them.
fn hashPairs(parameter: *const Hash, height: u32, first_parent: u32, children: []const Hash, parents: []Hash) void {
    assert(children.len == 2 * parents.len);
    var offset: usize = 0;
    while (offset < parents.len) {
        var inputs: [8]layout.ParentInput = undefined;
        const n = @min(inputs.len, parents.len - offset);
        for (inputs[0..n], offset..) |*input, i| {
            const index = first_parent + @as(u32, @intCast(i));
            input.* = parentInput(parameter, height, index, children[2 * i ..][0..2].*);
        }
        hash.many(layout.ParentInput, inputs[0..n], parents[offset..][0..n]);
        offset += n;
    }
}

/// `storage` must hold `storedNodeCount(leaves)` hashes, starting with the
/// subtree roots in left-to-right order. The returned levels borrow storage.
pub fn buildUpperLevels(parameter: *const Hash, seed: *const Seed, leaves: LeafRange, storage: []Hash) UpperLevels {
    var levels: UpperLevels = undefined;
    var used = leaves.nodeCountAtHeight(subtree_height);
    levels[0] = .{ .height = subtree_height, .first = 0, .nodes = storage[0..used] };
    for (1..levels.len) |i| {
        levels[i] = levels[i - 1].parents(parameter, seed, storage[used..]);
        used += levels[i].nodes.len;
    }
    assert(used == storage.len);
    return levels;
}

fn subtreeRange(leaves: LeafRange, subtree_index: u32) LeafRange {
    const base = subtree_index << subtree_height;
    const last = @min(leaves.last, base | (leaves_per_subtree - 1));
    assert(base <= last);
    return .{ .first = base, .last = last };
}

/// `offset` must be less than `leaves.subtreeCount()`.
pub fn subtreeRoot(parameter: *const Hash, seed: *const Seed, leaves: LeafRange, offset: usize) Hash {
    assert(offset < leaves.nodeCountAtHeight(subtree_height));
    const subtree_index: u32 = @intCast(offset);
    return buildSubtree(parameter, seed, subtreeRange(leaves, subtree_index), null);
}

fn buildSubtree(parameter: *const Hash, seed: *const Seed, leaves: LeafRange, save: ?*SubtreeNodes) Hash {
    var buffer: [leaves_per_subtree]Hash = undefined;
    const nodes = buffer[0 .. leaves.last - leaves.first + 1];
    wots.leaves(parameter, seed, leaves.first, nodes);
    var level: Level = .{ .height = 0, .first = leaves.first, .nodes = nodes };
    for (0..subtree_height) |_| {
        if (save) |subtree| subtree.saveLevel(parameter, seed, level);
        level = level.parents(parameter, seed, &buffer);
    }
    assert(level.nodes.len == 1 and level.first == leaves.first >> subtree_height);
    return level.nodes[0];
}

pub const SubtreeNodes = struct {
    // Heap indices start at 1. The root is omitted, so node i lives at i - 2.
    lower: [2 * leaves_per_subtree - 2]Hash,
    upper_path: [tree_height - subtree_height]Hash,

    fn prepareLower(
        self: *SubtreeNodes,
        parameter: *const Hash,
        seed: *const Seed,
        leaves: LeafRange,
        leaf_index: u32,
        expected: Hash,
    ) error{SignatureFault}!LeafRange {
        const range = leaves.subtreeContaining(leaf_index);
        if (range.last - range.first + 1 < leaves_per_subtree) @memset(&self.lower, @splat(0));
        const root = buildSubtree(parameter, seed, range, self);
        if (!std.mem.eql(u8, &root, &expected)) return error.SignatureFault;
        return range;
    }

    pub fn prepare(
        self: *SubtreeNodes,
        parameter: *const Hash,
        seed: *const Seed,
        leaves: LeafRange,
        upper_levels: *const UpperLevels,
        leaf_index: u32,
    ) error{SignatureFault}!LeafRange {
        var index = leaf_index >> subtree_height;
        const expected = upper_levels[0].at(parameter, seed, index);
        for (&self.upper_path, 0..) |*sibling, i| {
            sibling.* = upper_levels[i].at(parameter, seed, index ^ 1);
            index >>= 1;
        }
        return self.prepareLower(parameter, seed, leaves, leaf_index, expected);
    }

    pub fn prepareCached(
        self: *SubtreeNodes,
        key: *const layout.PublicKey,
        seed: *const Seed,
        leaves: LeafRange,
        leaf_index: u32,
        cache: anytype,
    ) !LeafRange {
        const parameter = &key.parameter;
        var buffer: [256]Hash = undefined;
        var expected = key.root;
        inline for (0..cache_heights.len) |step| {
            const i = cache_heights.len - 1 - step;
            const height = cache_heights[i];
            const top: u6 = if (i + 1 < cache_heights.len) cache_heights[i + 1] else tree_height;
            const width: u32 = 1 << (top - height);
            comptime assert(width <= buffer.len);

            // The group shares one ancestor at the next cached height.
            var index = leaf_index >> height;
            const first = index & ~(width - 1);
            const last = @min(first + width - 1, leaves.last >> height);
            const nodes = buffer[0 .. last - first + 1];
            try cache.readNodes(height, first, nodes);
            // Save the next expected root before reducing the group in place.
            const child = nodes[index - first];
            var level: Level = .{ .height = height, .first = first, .nodes = nodes };
            for (self.upper_path[height - subtree_height .. top - subtree_height]) |*sibling| {
                sibling.* = level.at(parameter, seed, index ^ 1);
                level = level.parents(parameter, seed, &buffer);
                index >>= 1;
            }
            assert(level.first == index and level.nodes.len == 1);
            if (!std.mem.eql(u8, &level.nodes[0], &expected)) return error.InvalidCache;
            expected = child;
        }
        return self.prepareLower(parameter, seed, leaves, leaf_index, expected);
    }

    fn saveLevel(self: *SubtreeNodes, parameter: *const Hash, seed: *const Seed, level: Level) void {
        const width = @as(usize, leaves_per_subtree) >> @intCast(level.height);
        const row = self.lower[width - 2 ..][0..width];
        assert(level.first % width == 0);
        @memcpy(row[0..level.nodes.len], level.nodes);
        if (level.nodes.len == 1) row[1] = hash.surrogate(parameter, seed, level.height);
    }

    pub fn authenticationPath(self: *const SubtreeNodes, leaf_index: u32, path: *[tree_height]Hash) void {
        var index = leaves_per_subtree + leaf_index % leaves_per_subtree;
        for (path[0..subtree_height]) |*sibling| {
            sibling.* = self.lower[(index ^ 1) - 2];
            index >>= 1;
        }
        path[subtree_height..].* = self.upper_path;
    }
};

test "in-place batches use the absolute parent index at the end of the tree" {
    const parameter: Hash = @splat(1);
    const seed: Seed = @splat(2);
    var children: [32]Hash = undefined;
    for (&children, 0..) |*child, i| child.* = @splat(@intCast(i));
    var buffer = children;
    const first = std.math.maxInt(u32) - (children.len - 1);
    const level: Level = .{ .height = 0, .first = first, .nodes = &buffer };
    const parents = level.parents(&parameter, &seed, &buffer);
    try std.testing.expectEqual(first >> 1, parents.first);
    try std.testing.expectEqual(children.len / 2, parents.nodes.len);
    for (parents.nodes, 0..) |parent, i| {
        errdefer std.debug.print("parent {d}\n", .{i});
        const index = parents.first + @as(u32, @intCast(i));
        const input = parentInput(&parameter, 1, index, children[2 * i ..][0..2].*);
        try std.testing.expectEqual(hash.one(layout.ParentInput, &input), parent);
    }
}
