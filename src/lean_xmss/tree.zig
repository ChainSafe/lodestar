//! The leaves are at height 0 and the root is at height 32. At each height,
//! nodes are numbered from left to right starting at 0. On the path from
//! leaf `i` to the root, the node at height `h` has index `i >> h`. Below
//! the root, flipping the low bit of that index selects its sibling.
//!
//! A pruned key covers a range of leaves at their original indices. When
//! a sibling lies entirely outside that range, we use a surrogate hash
//! derived from the seed, public parameter and node address.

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

/// Both endpoints are inclusive. The range is part of key derivation, so
/// changing either endpoint changes the key even with the same seed.
pub const LeafRange = struct {
    first: u32,
    last: u32,

    pub const all: LeafRange = .{ .first = 0, .last = std.math.maxInt(u32) };

    pub fn contains(leaves: LeafRange, index: u32) bool {
        return index >= leaves.first and index <= leaves.last;
    }

    /// The aligned subtree containing `index`, clipped to this key's range.
    pub fn subtreeContaining(leaves: LeafRange, index: u32) LeafRange {
        assert(leaves.contains(index));
        return subtreeRange(leaves, index >> subtree_height);
    }

    /// Counts aligned blocks of 1,024 leaves that intersect this range,
    /// including partial blocks at either end.
    pub fn subtreeCount(leaves: LeafRange) error{InvalidRange}!usize {
        if (leaves.first > leaves.last) return error.InvalidRange;
        return leaves.nodeCountAtHeight(subtree_height);
    }

    /// Count upper-tree nodes intersecting the key at heights 10 through 32.
    pub fn nodeCountAtHeight(leaves: LeafRange, height: u6) usize {
        assert(leaves.first <= leaves.last and height >= subtree_height and height <= tree_height);
        const first = @as(u64, leaves.first) >> height;
        const last = @as(u64, leaves.last) >> height;
        return @intCast(last - first + 1);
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
        if (index >= level.first and index - level.first < level.nodes.len) {
            return level.nodes[index - level.first];
        }
        return hash.surrogate(parameter, seed, level.height, index);
    }

    fn boundaryParent(level: Level, parameter: *const Hash, seed: *const Seed, index: u32) Hash {
        const left = level.at(parameter, seed, 2 * index);
        const right = level.at(parameter, seed, 2 * index + 1);
        const input = parentInput(parameter, level.height + 1, index, .{ left, right });
        return hash.one(layout.ParentInput, &input);
    }

    /// `out` may start at `level.nodes[0]`.
    fn parents(level: Level, parameter: *const Hash, seed: *const Seed, out: []Hash) Level {
        assert(level.height < tree_height and level.nodes.len != 0);
        const height = level.height + 1;
        const first = level.first >> 1;

        // An odd first index leaves the first child without its left sibling.
        const leading = level.first & 1;
        const trailing = (level.nodes.len - leading) & 1;
        const children = level.nodes[leading .. level.nodes.len - trailing];
        const nodes = out[0 .. leading + children.len / 2 + trailing];

        if (leading != 0) nodes[0] = level.boundaryParent(parameter, seed, first);
        hashPairs(parameter, height, first + leading, children, nodes[leading .. nodes.len - trailing]);
        if (trailing != 0) {
            const last = nodes.len - 1;
            nodes[last] = level.boundaryParent(parameter, seed, first + @as(u32, @intCast(last)));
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
    levels[0] = .{ .height = subtree_height, .first = leaves.first >> subtree_height, .nodes = storage[0..used] };
    for (1..levels.len) |i| {
        levels[i] = levels[i - 1].parents(parameter, seed, storage[used..]);
        used += levels[i].nodes.len;
    }
    assert(used == storage.len);
    return levels;
}

fn subtreeRange(leaves: LeafRange, subtree_index: u32) LeafRange {
    const base = subtree_index << subtree_height;
    const first = @max(leaves.first, base);
    const last = @min(leaves.last, base | (leaves_per_subtree - 1));
    assert(first <= last);
    return .{ .first = first, .last = last };
}

/// `offset` must be less than `leaves.subtreeCount()`.
pub fn subtreeRoot(parameter: *const Hash, seed: *const Seed, leaves: LeafRange, offset: usize) Hash {
    assert(offset < leaves.nodeCountAtHeight(subtree_height));
    const subtree_index = (leaves.first >> subtree_height) + @as(u32, @intCast(offset));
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
            // Keep absolute indices for the hash addresses of pruned keys.
            var index = leaf_index >> height;
            const base = index & ~(width - 1);
            const first = @max(base, leaves.first >> height);
            const last = @min(base + width - 1, leaves.last >> height);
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
        const start = level.first % width;
        const end = start + level.nodes.len;
        @memcpy(row[start..end], level.nodes);

        // Only the two boundary nodes can have a pruned sibling.
        if (start & 1 != 0) row[start - 1] = level.at(parameter, seed, level.first - 1);
        if (end & 1 != 0) {
            const next = level.first + @as(u32, @intCast(level.nodes.len));
            row[end] = level.at(parameter, seed, next);
        }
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

test "in-place parent batches match individual hashes across pruned boundaries" {
    const parameter: Hash = @splat(1);
    const seed: Seed = @splat(2);
    var children: [20]Hash = undefined;
    for (&children, 0..) |*child, i| child.* = @splat(@intCast(i));

    const max = std.math.maxInt(u32);
    for ([_]u32{ max - 20, max - 19 }) |first| {
        for (1..children.len + 1) |len| {
            errdefer std.debug.print("first child {d}, count {d}\n", .{ first, len });
            const original: Level = .{ .height = 0, .first = first, .nodes = children[0..len] };
            var buffer = children;
            const level: Level = .{ .height = 0, .first = first, .nodes = buffer[0..len] };
            const parents = level.parents(&parameter, &seed, &buffer);
            const last = first + @as(u32, @intCast(len - 1));
            try std.testing.expectEqual(first >> 1, parents.first);
            try std.testing.expectEqual((last >> 1) - parents.first + 1, parents.nodes.len);
            for (parents.nodes, parents.first..) |parent, i| {
                const index: u32 = @intCast(i);
                const left = original.at(&parameter, &seed, 2 * index);
                const right = original.at(&parameter, &seed, 2 * index + 1);
                const input = parentInput(&parameter, 1, index, .{ left, right });
                try std.testing.expectEqual(hash.one(layout.ParentInput, &input), parent);
            }
        }
    }
}
