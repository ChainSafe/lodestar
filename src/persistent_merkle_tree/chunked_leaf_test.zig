//! Tests for `ChunkedLeaf.zig`.

const std = @import("std");
const hashing = @import("hashing");
const ChunkedLeaf = @import("ChunkedLeaf.zig");
const Node = @import("Node.zig");
const K = ChunkedLeaf.K;
const k_log2 = ChunkedLeaf.k_log2;

test "ChunkedLeaf computeRoot and Pool lifecycle" {
    const allocator = std.testing.allocator;
    const chunked_leaf = try allocator.create(ChunkedLeaf);
    defer allocator.destroy(chunked_leaf);

    const scratch_slice = try allocator.alignedAlloc([32]u8, .@"64", K / 2);
    defer allocator.free(scratch_slice);
    const scratch: *align(64) [K / 2][32]u8 = @ptrCast(scratch_slice.ptr);

    chunked_leaf.* = std.mem.zeroes(ChunkedLeaf);
    var zero_root: [32]u8 = undefined;
    chunked_leaf.computeRoot(scratch, &zero_root);
    try std.testing.expectEqualSlices(u8, hashing.getZeroHash(k_log2), &zero_root);

    chunked_leaf.len = K;
    for (0..K) |i| {
        std.mem.writeInt(u256, &chunked_leaf.chunks[i], @as(u256, @intCast(i + 1)), .little);
    }
    var pattern_root: [32]u8 = undefined;
    chunked_leaf.computeRoot(scratch, &pattern_root);

    var pairs = try allocator.alloc([2][32]u8, K / 2);
    defer allocator.free(pairs);
    for (0..K / 2) |i| {
        pairs[i][0] = chunked_leaf.chunks[2 * i];
        pairs[i][1] = chunked_leaf.chunks[2 * i + 1];
    }
    var ref_root: [32]u8 = undefined;
    try hashing.merkleize(pairs, k_log2, &ref_root);
    try std.testing.expectEqualSlices(u8, &ref_root, &pattern_root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 16 });
    defer pool.deinit();

    const id = try pool.createChunkedLeaf(&chunked_leaf.chunks, K);
    defer pool.unref(id);

    const got = try id.getChunkedLeafChunks(&pool);
    try std.testing.expectEqualSlices(u8, &chunked_leaf.chunks[0], &got[0]);
    try std.testing.expectEqualSlices(u8, &chunked_leaf.chunks[K - 1], &got[K - 1]);
    try std.testing.expectEqual(@as(u16, K), try id.getChunkedLeafLen(&pool));
    try std.testing.expectEqualSlices(u8, &ref_root, id.getRoot(&pool));
    try std.testing.expectEqualSlices(u8, &ref_root, id.getRoot(&pool));
}

test "Id.setChunkedLeafChunk and setChunkedLeafChunks CoW semantics" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 64 });
    defer pool.deinit();

    var src: [K][32]u8 align(64) = @as([K][32]u8, @splat(@as([32]u8, @splat(0))));
    src[42][0] = 0x11;
    const test_len: u16 = K - 1;
    const a = try pool.createChunkedLeaf(&src, test_len);
    defer pool.unref(a);

    var new_chunk: [32]u8 = @as([32]u8, @splat(0));
    new_chunk[0] = 0x22;
    const b = try a.setChunkedLeafChunk(&pool, 42, &new_chunk);
    defer pool.unref(b);

    try std.testing.expect(a != b);
    try std.testing.expectEqual(test_len, try b.getChunkedLeafLen(&pool));
    const a_chunks = try a.getChunkedLeafChunks(&pool);
    const b_chunks = try b.getChunkedLeafChunks(&pool);
    try std.testing.expectEqual(@as(u8, 0x11), a_chunks[42][0]);
    try std.testing.expectEqual(@as(u8, 0x22), b_chunks[42][0]);
    try std.testing.expectEqualSlices(u8, &a_chunks[0], &b_chunks[0]);
    try std.testing.expectEqualSlices(u8, &a_chunks[K - 1], &b_chunks[K - 1]);
    try std.testing.expect(!std.mem.eql(u8, a.getRoot(&pool), b.getRoot(&pool)));

    const idxs = [_]u16{ 0, 7, K / 2, K - 1 };
    const c0 = @as([32]u8, @splat(0xAA));
    const c1 = @as([32]u8, @splat(0xBB));
    const c2 = @as([32]u8, @splat(0xCC));
    const c3 = @as([32]u8, @splat(0xDD));
    const ptrs = [_]*const [32]u8{ &c0, &c1, &c2, &c3 };
    const c = try a.setChunkedLeafChunks(&pool, &idxs, &ptrs);
    defer pool.unref(c);
    const c_chunks = try c.getChunkedLeafChunks(&pool);
    try std.testing.expectEqual(@as(u8, 0xAA), c_chunks[idxs[0]][0]);
    try std.testing.expectEqual(@as(u8, 0xBB), c_chunks[idxs[1]][0]);
    try std.testing.expectEqual(@as(u8, 0xCC), c_chunks[idxs[2]][0]);
    try std.testing.expectEqual(@as(u8, 0xDD), c_chunks[idxs[3]][0]);
    try std.testing.expectEqual(@as(u8, 0), (try a.getChunkedLeafChunks(&pool))[0][0]);

    const empty_clone = try a.setChunkedLeafChunks(&pool, &.{}, &.{});
    defer pool.unref(empty_clone);
    try std.testing.expect(a != empty_clone);
    try std.testing.expectEqualSlices(u8, a.getRoot(&pool), empty_clone.getRoot(&pool));

    const leaf_id = try pool.createLeaf(&(@as([32]u8, @splat(0xEE))));
    defer pool.unref(leaf_id);
    try std.testing.expectError(error.InvalidNode, leaf_id.setChunkedLeafChunk(&pool, 0, &new_chunk));
}

test "SubtreeBuilder chunked leaves match per-leaf tree for full and partial fills" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1 << 14 });
    defer pool.deinit();

    var raw: [4][K][32]u8 align(64) = undefined;
    @memset(std.mem.asBytes(&raw), 0);
    for (0..4) |s| for (0..K) |i| {
        std.mem.writeInt(u256, &raw[s][i], @as(u256, @intCast(s * K + i + 1)), .little);
    };

    const cases = [_]struct { count: usize, use_offset: bool }{
        .{ .count = 4, .use_offset = false },
        .{ .count = 4, .use_offset = true },
        .{ .count = 3, .use_offset = true },
    };

    for (cases) |tc| {
        var chunked_it = if (tc.use_offset)
            Node.SubtreeBuilder.initWithOffset(&pool, 2, k_log2)
        else
            Node.SubtreeBuilder.init(&pool, 2);
        errdefer chunked_it.deinit();
        for (0..tc.count) |s| {
            try chunked_it.append(try pool.createChunkedLeaf(&raw[s], K));
        }
        const chunked_root = try chunked_it.finish();
        defer pool.unref(chunked_root);

        var leaf_it = Node.SubtreeBuilder.init(&pool, k_log2 + 2);
        errdefer leaf_it.deinit();
        for (0..tc.count) |s| for (0..K) |i| {
            var c = raw[s][i];
            try leaf_it.append(try pool.createLeaf(&c));
        };
        const leaf_root = try leaf_it.finish();
        defer pool.unref(leaf_root);

        try std.testing.expectEqualSlices(u8, leaf_root.getRoot(&pool), chunked_root.getRoot(&pool));
    }
}
