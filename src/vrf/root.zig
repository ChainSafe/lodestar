//! A validator's VRF tree (the PQ consensus spec): a Merkle tree of depth `VRF_TREE_DEPTH`,
//! hashed with SHAKE256, with one leaf per slot that commits to the validator's secret for that
//! slot. The validator registers the root, and its RANDAO reveal for a slot is the slot's secret
//! followed by the Merkle branch of the slot's leaf.
//!
//! `isValidProof` and the hashes are the spec's. `Tree` derives a tree pruned to a range of slots
//! as eth-xmss-vrf's leanVRF does, which is not the spec's `compute_vrf_root`: see there.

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

pub const surrogate_domain = "VRF_SURROGATE";

/// The node at `height` and `index` of a pruned tree when no slot of its range is below it:
/// leanVRF's surrogate, which nobody can open.
pub fn computeSurrogate(seed: *const Seed, height: u8, index: u64) Value {
    var index_bytes: [8]u8 = undefined;
    std.mem.writeInt(u64, &index_bytes, index, .little);
    var out: Value = undefined;
    shake256(&out, &.{ surrogate_domain, seed, &index_bytes, &.{height} });
    return out;
}

/// The slots `first..=last` a pruned tree has leaves for.
pub const SlotRange = struct {
    first: u32,
    last: u32,

    pub fn contains(self: SlotRange, slot: u64) bool {
        return self.first <= slot and slot <= self.last;
    }

    /// Whether a slot of the range is below the node at `height` and `index`.
    fn covers(self: SlotRange, height: usize, index: u64) bool {
        const shift: u6 = @intCast(height);
        return @as(u64, self.first) >> shift <= index and index <= @as(u64, self.last) >> shift;
    }

    /// The number of nodes at `height` that cover a slot of the range.
    fn width(self: SlotRange, height: usize) usize {
        const shift: u6 = @intCast(height);
        return @intCast((@as(u64, self.last) >> shift) - (@as(u64, self.first) >> shift) + 1);
    }
};

/// The most slots `Tree.init` builds a tree over: years of them. Building one hashes about twice
/// as many times.
pub const max_range_slots = 1 << 24;
/// The subtrees whose roots a `Tree` keeps have one batch of secrets each.
const subtree_height = std.math.log2_int(u64, secret_batch_size);
const kept_heights = c.VRF_TREE_DEPTH - subtree_height + 1;
const cache_header_size = 8;

/// The VRF tree of `seed` pruned to a range of slots, as leanVRF's `SecretKey::from_seed`: a node
/// with a slot of the range below it is the spec's, any other node is its surrogate. The root
/// depends on the range, and is the spec's `compute_vrf_root` only for the range of every slot,
/// which takes billions of hashes to build.
///
/// The tree keeps the nodes over the range from its subtrees of `secret_batch_size` leaves up, or
/// from the height of the cache it was loaded from if that is higher. A proof rebuilds what is
/// below them around its slot.
pub const Tree = struct {
    allocator: std.mem.Allocator,
    seed: Seed,
    range: SlotRange,
    /// The height of the lowest nodes in `nodes`, at least `subtree_height`.
    base_height: usize,
    /// The nodes that cover a slot of the range, height by height from `base_height` up, each
    /// height's left to right.
    nodes: []Value,
    /// Where each height's nodes start in `nodes`.
    offsets: [kept_heights]usize,
    root: Value,

    pub const Error = std.mem.Allocator.Error || error{InvalidRange};

    /// Builds the tree on up to one thread per CPU.
    pub fn init(allocator: std.mem.Allocator, seed: *const Seed, range: SlotRange) Error!Tree {
        return initOnThreads(allocator, seed, range, std.Thread.getCpuCount() catch 1);
    }

    /// Builds the tree on up to `threads` threads, the calling one included. Builds on the calling
    /// thread alone if no thread can be spawned.
    pub fn initOnThreads(allocator: std.mem.Allocator, seed: *const Seed, range: SlotRange, threads: usize) Error!Tree {
        if (!isValidRange(range)) return error.InvalidRange;
        var tree = try alloc(allocator, seed, range, subtree_height);
        errdefer tree.deinit();

        var build: Build = .{ .seed = seed, .range = range, .roots = tree.nodes[0..range.width(subtree_height)] };
        const thread_count = @min(@max(threads, 1), max_build_threads, build.roots.len);
        const scratch = try allocator.alloc([secret_batch_size]Value, thread_count);
        defer {
            std.crypto.secureZero(u8, std.mem.sliceAsBytes(scratch));
            allocator.free(scratch);
        }
        var workers: [max_build_threads - 1]std.Thread = undefined;
        var spawned: usize = 0;
        while (spawned + 1 < thread_count) : (spawned += 1) {
            workers[spawned] = std.Thread.spawn(.{ .stack_size = 1 << 20 }, Build.run, .{ &build, &scratch[spawned + 1] }) catch break;
        }
        build.run(&scratch[0]);
        for (workers[0..spawned]) |worker| worker.join();

        tree.hashAboveBase();
        return tree;
    }

    pub const CacheError = std.mem.Allocator.Error || error{InvalidCache};

    /// The tree of `seed` with `root`, from leanVRF's cache of it (`SecretKey::cache_to_bytes`) instead of hashing its
    /// range: the first and the last slot of the range, 4 little-endian bytes each, then the nodes at one height that
    /// cover the range. Fails with `error.InvalidCache` unless the nodes lead to `root` and the first and the last slot
    /// open under it, as leanVRF's `from_cache_bytes`.
    pub fn fromCache(allocator: std.mem.Allocator, seed: *const Seed, root: *const Value, cache: []const u8) CacheError!Tree {
        if (cache.len < cache_header_size) return error.InvalidCache;
        const range: SlotRange = .{
            .first = std.mem.readInt(u32, cache[0..4], .little),
            .last = std.mem.readInt(u32, cache[4..8], .little),
        };
        if (!isValidRange(range)) return error.InvalidCache;
        const cache_height = cacheHeight(range);
        if (cache.len != cacheSize(range)) return error.InvalidCache;
        const layer = try allocator.dupe(Value, std.mem.bytesAsSlice(Value, cache[cache_header_size..]));
        defer allocator.free(layer);

        const base_height = @max(cache_height, subtree_height);
        for (cache_height..base_height) |height| hashParents(seed, range, height, layer, layer);
        var tree = try alloc(allocator, seed, range, base_height);
        errdefer tree.deinit();
        const base = tree.nodes[0..range.width(base_height)];
        @memcpy(base, layer[0..base.len]);
        tree.hashAboveBase();
        if (!std.mem.eql(u8, &tree.root, root)) return error.InvalidCache;
        // The root pins the nodes, not the range: a wrong one makes a surrogate of a subtree at an end of the range.
        for ([_]u32{ range.first, range.last }) |slot| {
            const opening = tree.proof(slot) catch |err| switch (err) {
                error.OutOfMemory => return error.OutOfMemory,
                error.SlotOutOfRange => unreachable,
            };
            if (!isValidProof(root, slot, &opening)) return error.InvalidCache;
        }
        return tree;
    }

    /// The length of `writeCache`'s bytes.
    pub fn cacheLen(self: *const Tree) usize {
        return cacheSize(self.range);
    }

    /// Writes leanVRF's cache of the tree to `out`, of `cacheLen` bytes, which `fromCache` loads. It holds no secret.
    /// Fails with `error.UnsupportedCacheHeight` for a range of at most `2^18` slots, the tree doesn't keep the nodes
    /// of its cache.
    pub fn writeCache(self: *const Tree, out: []u8) error{UnsupportedCacheHeight}!void {
        const height = cacheHeight(self.range);
        if (height < self.base_height) return error.UnsupportedCacheHeight;
        std.debug.assert(out.len == self.cacheLen());
        std.mem.writeInt(u32, out[0..4], self.range.first, .little);
        std.mem.writeInt(u32, out[4..8], self.range.last, .little);
        @memcpy(out[cache_header_size..], std.mem.sliceAsBytes(self.layerNodes(height)));
    }

    pub fn deinit(self: *Tree) void {
        std.crypto.secureZero(u8, &self.seed);
        self.allocator.free(self.nodes);
        self.* = undefined;
    }

    /// The VRF proof for `slot`: its secret, then the Merkle branch of its leaf. May run on several
    /// threads at once.
    pub fn proof(self: *const Tree, slot: u64) (std.mem.Allocator.Error || error{SlotOutOfRange})!Proof {
        if (!self.range.contains(slot)) return error.SlotOutOfRange;
        const scratch = try self.allocator.create([secret_batch_size]Value);
        defer {
            std.crypto.secureZero(u8, std.mem.asBytes(scratch));
            self.allocator.destroy(scratch);
        }

        var out: Proof = undefined;
        _ = buildSubtree(&self.seed, self.range, scratch, slot >> subtree_height, .{
            .leaf = @intCast(slot % secret_batch_size),
            .secret = &out[0],
            .branch = out[1..][0..subtree_height],
        });
        for (out[1 + subtree_height ..], subtree_height..) |*sibling, height| {
            sibling.* = self.node(scratch, height, (slot >> @intCast(height)) ^ 1);
        }
        return out;
    }

    fn isValidRange(range: SlotRange) bool {
        return range.first <= range.last and @as(u64, range.last) - range.first < max_range_slots;
    }

    /// The height of the nodes in leanVRF's cache of a tree over `range`: half the height of the smallest tree that
    /// has as many leaves, rounded up.
    fn cacheHeight(range: SlotRange) usize {
        const height = std.math.log2_int_ceil(u64, @as(u64, range.last) - range.first + 1);
        return (height + 1) / 2;
    }

    /// The length of leanVRF's cache of a tree over a valid `range`.
    fn cacheSize(range: SlotRange) usize {
        return cache_header_size + range.width(cacheHeight(range)) * @sizeOf(Value);
    }

    /// A tree over a valid `range` whose nodes, from `base_height` up, are still to be hashed.
    fn alloc(allocator: std.mem.Allocator, seed: *const Seed, range: SlotRange, base_height: usize) std.mem.Allocator.Error!Tree {
        var offsets: [kept_heights]usize = undefined;
        var total: usize = 0;
        for (offsets[0 .. c.VRF_TREE_DEPTH - base_height + 1], base_height..) |*offset, height| {
            offset.* = total;
            total += range.width(height);
        }
        return .{
            .allocator = allocator,
            .seed = seed.*,
            .range = range,
            .base_height = base_height,
            .nodes = try allocator.alloc(Value, total),
            .offsets = offsets,
            .root = undefined,
        };
    }

    /// Hashes the nodes above those at `base_height`, and the root.
    fn hashAboveBase(self: *Tree) void {
        for (self.base_height..c.VRF_TREE_DEPTH) |height| {
            hashParents(&self.seed, self.range, height, self.layerNodes(height), self.layerNodes(height + 1));
        }
        self.root = self.layerNodes(c.VRF_TREE_DEPTH)[0];
    }

    /// Hashes `layer`, the nodes at `height` that cover the range, to those above them in `parents`, which may be the
    /// same memory.
    fn hashParents(seed: *const Seed, range: SlotRange, height: usize, layer: []const Value, parents: []Value) void {
        const first: u64 = @as(u64, range.first) >> @intCast(height + 1);
        for (parents[0..range.width(height + 1)], first..) |*parent, index| {
            const left = layerNode(seed, range, height, layer, 2 * index);
            const right = layerNode(seed, range, height, layer, 2 * index + 1);
            parent.* = hashNodes(&left, &right);
        }
    }

    /// The node at `height` and `index`, given the nodes at `height` that cover the range.
    fn layerNode(seed: *const Seed, range: SlotRange, height: usize, layer: []const Value, index: u64) Value {
        if (!range.covers(height, index)) return computeSurrogate(seed, @intCast(height), index);
        const first: u64 = @as(u64, range.first) >> @intCast(height);
        return layer[@intCast(index - first)];
    }

    /// The kept nodes at `height`, at least `base_height`.
    fn layerNodes(self: *const Tree, height: usize) []Value {
        return self.nodes[self.offsets[height - self.base_height]..][0..self.range.width(height)];
    }

    /// The node at `height` and `index`, `height` at least `subtree_height`. Rebuilds the subtrees below it, with
    /// `scratch` for their leaves, if the tree doesn't keep it.
    fn node(self: *const Tree, scratch: *[secret_batch_size]Value, height: usize, index: u64) Value {
        if (height >= self.base_height) return layerNode(&self.seed, self.range, height, self.layerNodes(height), index);
        if (!self.range.covers(height, index)) return computeSurrogate(&self.seed, @intCast(height), index);
        if (height == subtree_height) return buildSubtree(&self.seed, self.range, scratch, index, null);
        const left = self.node(scratch, height - 1, 2 * index);
        const right = self.node(scratch, height - 1, 2 * index + 1);
        return hashNodes(&left, &right);
    }

    /// Threads `initOnThreads` builds on at most.
    pub const max_build_threads = 16;

    const Build = struct {
        seed: *const Seed,
        range: SlotRange,
        /// The roots of the subtrees that cover the range, left to right.
        roots: []Value,
        next: std.atomic.Value(usize) = .init(0),

        fn run(self: *Build, scratch: *[secret_batch_size]Value) void {
            const first: u64 = @as(u64, self.range.first) >> subtree_height;
            while (true) {
                const i = self.next.fetchAdd(1, .monotonic);
                if (i >= self.roots.len) return;
                self.roots[i] = buildSubtree(self.seed, self.range, scratch, first + i, null);
            }
        }
    };

    const Path = struct {
        /// The leaf's position in the subtree.
        leaf: usize,
        secret: *Value,
        /// One sibling per height of the subtree.
        branch: []Value,
    };

    /// The root of subtree `index`, with `scratch` for its leaves. Writes the secret and the branch
    /// of `path.leaf` if given.
    fn buildSubtree(seed: *const Seed, range: SlotRange, scratch: *[secret_batch_size]Value, index: u64, path: ?Path) Value {
        computeSecretBatch(seed, index, scratch);
        if (path) |p| p.secret.* = scratch[p.leaf];
        const first = index << subtree_height;
        for (scratch, first..) |*value, slot| {
            const leaf = if (range.contains(slot)) computeLeaf(value, slot) else computeSurrogate(seed, 0, slot);
            value.* = leaf;
        }

        var width: usize = secret_batch_size;
        var height: usize = 0;
        while (width > 1) : (height += 1) {
            if (path) |p| p.branch[height] = scratch[(p.leaf >> @intCast(height)) ^ 1];
            const parents = index << @intCast(subtree_height - height - 1);
            for (0..width / 2) |i| {
                const parent = if (range.covers(height + 1, parents + i))
                    hashNodes(&scratch[2 * i], &scratch[2 * i + 1])
                else
                    computeSurrogate(seed, @intCast(height + 1), parents + i);
                scratch[i] = parent;
            }
            width /= 2;
        }
        return scratch[0];
    }
};

/// The slots of the VRF tree of an interop validator: those Lighthouse's interop tree of depth
/// `genesis::INTEROP_VRF_TREE_DEPTH` populates.
pub const interop_slot_range: SlotRange = .{ .first = 0, .last = (1 << 14) - 1 };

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
