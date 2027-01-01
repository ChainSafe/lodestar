const std = @import("std");
const p = @import("proof");
const pmt = @import("persistent_merkle_tree");
const ssz = @import("ssz");
const Leaf = pmt.ChunkedLeaf;

pub const properties = .{
    p.property(
        "ssz.packed.uint8",
        "A byte write reads back correctly and leaves every other byte unchanged.",
        "any 32-byte chunk, u8 value and global u32 item index",
        uint8,
    ),
    p.property(
        "ssz.packed.uint64",
        "A write stores the word in little-endian order, reads back correctly and leaves other bytes unchanged.",
        "any 32-byte chunk and u64 value, global item index <= (2^32 - 1) / 8",
        uint64,
    ),
} ++ (if (@import("suite_options").extended) .{
    p.property(
        "ssz.packed.copyOnWrite",
        "Committing a write changes only the selected word and leaves the snapshot intact.",
        "260 u64s, positions 252..259, fixed prefix, arbitrary last chunk of the shared leaf, sparse second leaf, all replacement values",
        copyOnWrite,
    ),
} else .{});

const Byte = enum { first_chunk, later_chunk, neighbor };

fn uint8() Byte {
    return packedItem(u8);
}

fn uint64() Byte {
    return packedItem(u64);
}

fn packedItem(comptime T: type) Byte {
    const Uint = ssz.UintType(@bitSizeOf(T));
    const width = @sizeOf(T);
    const before: [32]u8 = @bitCast(p.array("chunk", u64, 4));
    const index = p.symbol("index", u32);
    const j = p.symbol("byte", u32);
    const raw = p.symbol("value", u64);
    p.assume(j < 32 and raw <= std.math.maxInt(T));
    // The byte offset in a fixed list fits its usize maximum serialized size.
    p.assume(index <= std.math.maxInt(u32) / width);

    const value: T = @intCast(raw);
    var after = before;
    Uint.tree.fromValuePackedIntoChunk(&after, index, &value);
    var read: T = undefined;
    Uint.tree.toValuePackedFromBytes(&after, index, &read);
    p.equal("decoded item", value, read);

    if (j / width != index % (32 / width)) {
        p.equal("adjacent byte", before[j], after[j]);
        return .neighbor;
    }
    const byte: u8 = @truncate(raw >> @intCast(8 * (j % width)));
    p.equal("little endian byte", byte, after[j]);
    return if (index < 32 / width) .first_chunk else .later_chunk;
}

fn copyOnWrite() enum { shared, sparse } {
    const Node = pmt.Node;
    const per_leaf = 4 * Leaf.K;
    const Vector = ssz.FixedVectorType(ssz.UintType(64), per_leaf + 4, .{ .chunked_leaf = true });
    const i = p.symbol("index", u32);
    const x = p.symbol("value", u64);
    const old = p.array("old", u64, 4);
    p.assume(i >= per_leaf - 4 and i < Vector.length);
    const sparse = i >= per_leaf;

    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = Node.Pool.init(.{ .pool_size = 4, .allocator = fba.allocator() }) catch unreachable;
    defer pool.deinit();
    defer p.equal("balanced refs", pmt.max_depth, pool.getNodesInUse());
    defer p.equal("no live chunks", 0, pool.chunkedLeafBytesInUse());

    var before: [Leaf.K][32]u8 align(64) = @splat(@splat(0xab));
    inline for (old, 0..) |word, j| std.mem.writeInt(u64, before[Leaf.K - 1][j * 8 ..][0..8], word, .little);
    const leaf = pool.createChunkedLeaf(&before, Leaf.K) catch unreachable;
    const zero: Node.Id = @fromBackingInt(Leaf.k_log2);
    const root = pool.createBranch(leaf, zero) catch unreachable;
    const view = Vector.TreeView.init(fba.allocator(), &pool, root) catch unreachable;
    defer view.deinit();
    const snapshot = view.clone(.{}) catch unreachable;
    defer snapshot.deinit();

    view.set(i, x) catch unreachable;
    p.equal("staged value", x, view.get(i) catch unreachable);
    p.equal("no early publication", root, view.getRoot());
    view.commit() catch unreachable;
    view.clearCache();
    p.equal("committed value", x, view.get(i) catch unreachable);
    p.equal("old item", if (sparse) 0 else old[i % 4], snapshot.get(i) catch unreachable);
    p.equal("snapshot root", root, snapshot.getRoot());
    const original = leaf.getChunkedLeafChunks(&pool) catch unreachable;
    p.expect("snapshot bytes", std.mem.eql(u8, std.mem.asBytes(&before), std.mem.asBytes(original)));

    const updated = view.getRoot().getNodeAtDepth(&pool, 1, @intFromBool(sparse)) catch unreachable;
    const sibling = view.getRoot().getNodeAtDepth(&pool, 1, @intFromBool(!sparse)) catch unreachable;
    p.equal("share unchanged side", if (sparse) leaf else zero, sibling);
    p.equal("valid length", if (sparse) @as(u16, 1) else Leaf.K, updated.getChunkedLeafLen(&pool) catch unreachable);
    const chunks = updated.getChunkedLeafChunks(&pool) catch unreachable;
    var expected: [per_leaf]u64 = if (sparse) @splat(0) else @bitCast(before);
    expected[i % per_leaf] = std.mem.nativeToLittle(u64, x);
    p.expect("only the selected word changes", std.mem.eql(u8, std.mem.asBytes(&expected), std.mem.asBytes(chunks)));
    return if (sparse) .sparse else .shared;
}
