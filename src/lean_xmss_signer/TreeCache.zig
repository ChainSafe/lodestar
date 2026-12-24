//! `TreeCache` lets the signer build a subtree's authentication path
//! without loading the whole tree. `Subtree.fromCache` reads and verifies
//! one contiguous group of nodes per cached level.

const std = @import("std");
const Io = std.Io;
const xmss = @import("lean_xmss");
const TreeCache = @This();
// The `tree` header contains the leaf bounds and format tag. Version 1
// stores levels 10, 18 and 25 in that order, each sorted by node index.
const heights = xmss.Subtree.cache_heights;
const magic = "LXMT\x00\x00\x00\x01";
const header_size = 8 + magic.len;
const hash_size = @sizeOf(xmss.Hash);

io: Io,
file: Io.File,
leaves: xmss.LeafRange,

/// Supply an empty file. The reader checks the exact file length.
pub fn write(io: Io, file: Io.File, tree: *const xmss.SigningTree) !void {
    if (!tree.leaves.isKeyRange()) return error.InvalidCache;
    var header: [header_size]u8 = undefined;
    std.mem.writeInt(u32, header[0..4], tree.leaves.first, .little);
    std.mem.writeInt(u32, header[4..8], tree.leaves.last, .little);
    header[8..].* = magic.*;
    try file.writePositionalAll(io, &header, 0);
    var offset: u64 = header_size;
    inline for (heights) |height| {
        const bytes = std.mem.sliceAsBytes(tree.nodesAtHeight(height));
        try file.writePositionalAll(io, bytes, offset);
        offset += bytes.len;
    }
}

pub fn readHeader(io: Io, file: Io.File) !TreeCache {
    var header: [header_size]u8 = undefined;
    if (try file.readPositionalAll(io, &header, 0) != header.len) return error.InvalidCache;
    const leaves: xmss.LeafRange = .{
        .first = std.mem.readInt(u32, header[0..4], .little),
        .last = std.mem.readInt(u32, header[4..8], .little),
    };
    if (!leaves.isKeyRange() or !std.mem.eql(u8, header[8..], magic)) return error.InvalidCache;
    var expected: u64 = header_size;
    inline for (heights) |height| expected += leaves.nodeCountAtHeight(height) * hash_size;
    if (try file.length(io) != expected) return error.InvalidCache;
    return .{ .io = io, .file = file, .leaves = leaves };
}

/// `first` is an absolute node index at one of the cached heights.
pub fn readNodes(self: *const TreeCache, comptime height: u5, first: u32, out: []xmss.Hash) !void {
    const count = self.leaves.nodeCountAtHeight(height);
    if (first > count or out.len > count - first) return error.InvalidCache;

    var offset: u64 = header_size;
    inline for (heights) |h| {
        if (h == height) break;
        offset += self.leaves.nodeCountAtHeight(h) * hash_size;
    } else unreachable;
    const bytes = std.mem.sliceAsBytes(out);
    if (try self.file.readPositionalAll(self.io, bytes, offset + first * hash_size) != bytes.len)
        return error.InvalidCache;
}

test {
    _ = @import("tree_cache_test.zig");
}
