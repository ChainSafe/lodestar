//! The tree a group's descriptor commits (seacast-lite.md 1): leaves
//! `sha256(0x00 || data)`, nodes `sha256(0x01 || left || right)`, padded to
//! a power of two with zero digests.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;

const max_bitmap_bits = @import("../bitmap.zig").max_bitmap_bits;
const Bytes32 = @import("../types.zig").Bytes32;

/// A group's indices.
pub const max_leaves: usize = max_bitmap_bits;

/// The digests in the proof of a leaf of the widest tree.
pub const max_depth: usize = std.math.log2_int(usize, max_leaves);

/// `List[Bytes32, 14]` on the wire (seacast-lite.md 2).
pub const max_proof_depth: usize = 14;

comptime {
    assert(std.math.isPowerOfTwo(max_leaves));
    assert(max_depth <= max_proof_depth);
}

pub const Proof = [max_depth]Bytes32;

pub fn leafHash(data: []const u8) Bytes32 {
    var hasher = Sha256.init(.{});
    hasher.update(&.{0x00});
    hasher.update(data);
    var digest: Bytes32 = undefined;
    hasher.final(&digest);
    return digest;
}

pub fn nodeHash(left: *const Bytes32, right: *const Bytes32) Bytes32 {
    var hasher = Sha256.init(.{});
    hasher.update(&.{0x01});
    hasher.update(left);
    hasher.update(right);
    var digest: Bytes32 = undefined;
    hasher.final(&digest);
    return digest;
}

/// The padded width of a tree of `count` leaves. `count` may be a peer's.
pub fn treeWidth(count: u32) u64 {
    if (count <= 1) return 1;
    return std.math.ceilPowerOfTwoAssert(u64, count);
}

/// The digests in the proof of any leaf of a tree of `count` leaves.
pub fn proofLen(count: u32) usize {
    return @ctz(treeWidth(count));
}

/// Whether `proof` leads from the leaf digest `leaf` at `index` to `root`
/// in a tree of `count` leaves (`verify_merkle_proof`, seacast-lite.md 3).
/// Every argument may be a peer's.
pub fn verifyLeafPath(root: *const Bytes32, leaf: *const Bytes32, index: u32, count: u32, proof: []const Bytes32) bool {
    if (count == 0 or index >= count) return false;
    if (proof.len > max_proof_depth or proof.len != proofLen(count)) return false;
    var current = leaf.*;
    var at = index;
    for (proof) |*sibling| {
        current = if (at & 1 == 0) nodeHash(&current, sibling) else nodeHash(sibling, &current);
        at >>= 1;
    }
    assert(at == 0);
    return std.mem.eql(u8, &current, root);
}

/// The tree over up to `max_leaves` leaf digests: node `i` has the children
/// `2 i` and `2 i + 1`, the root is node 1 and the leaves start at `width`.
pub const Tree = struct {
    nodes: []Bytes32,
    width: usize = 1,
    count: usize = 0,

    pub fn init(allocator: Allocator) Allocator.Error!Tree {
        return .{ .nodes = try allocator.alloc(Bytes32, 2 * max_leaves) };
    }

    pub fn deinit(self: *Tree, allocator: Allocator) void {
        allocator.free(self.nodes);
        self.* = undefined;
    }

    /// At most `2 * max_leaves` hashes of 65 bytes.
    pub fn build(self: *Tree, leaves: []const Bytes32) void {
        assert(leaves.len <= max_leaves);
        const width: usize = @intCast(treeWidth(@intCast(leaves.len)));
        assert(width <= max_leaves);
        @memcpy(self.nodes[width..][0..leaves.len], leaves);
        @memset(self.nodes[width + leaves.len .. 2 * width], @as(Bytes32, @splat(0)));
        var at = width;
        while (at > 1) {
            at -= 1;
            self.nodes[at] = nodeHash(&self.nodes[2 * at], &self.nodes[2 * at + 1]);
        }
        self.width = width;
        self.count = leaves.len;
    }

    pub fn root(self: *const Tree) Bytes32 {
        return self.nodes[1];
    }

    pub fn leaf(self: *const Tree, index: usize) Bytes32 {
        assert(index < self.count);
        return self.nodes[self.width + index];
    }

    /// The proof of leaf `index`, its sibling first.
    pub fn proof(self: *const Tree, index: usize, out: *Proof) []const Bytes32 {
        assert(index < self.count);
        var len: usize = 0;
        var at = self.width + index;
        while (at > 1) : (at >>= 1) {
            out[len] = self.nodes[at ^ 1];
            len += 1;
        }
        assert(len == @ctz(self.width));
        return out[0..len];
    }
};

test {
    _ = @import("merkle_test.zig");
}
