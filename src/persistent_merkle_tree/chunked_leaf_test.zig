//! Tests for `ChunkedLeaf.zig`.
//! Chunked-leaf payload.
//!
//! Replaces K individual leaf Nodes with a single heap blob (chunk
//! array + length) referenced by one `.chunked_leaf` Node. Self-contained,
//! ref-counted via the Pool's Node ref count, copy-on-write on mutation.
const std = @import("std");
const hashing = @import("hashing");
const ChunkedLeaf = @import("ChunkedLeaf.zig");
const Node = @import("Node.zig");
const ChunkedLeaf_mod = @import("ChunkedLeaf.zig");
const K = ChunkedLeaf_mod.K;
const computeRoot = ChunkedLeaf_mod.computeRoot;
const k_log2 = ChunkedLeaf_mod.k_log2;

test "computeRoot for all-zero chunked_leaf equals getZeroHash(k_log2)" {
    const allocator = std.testing.allocator;
    const chunked_leaf = try allocator.create(ChunkedLeaf);
    defer allocator.destroy(chunked_leaf);
    chunked_leaf.* = std.mem.zeroes(ChunkedLeaf);

    const scratch_slice = try allocator.alignedAlloc([32]u8, .@"64", K / 2);
    defer allocator.free(scratch_slice);
    const scratch: *align(64) [K / 2][32]u8 = @ptrCast(scratch_slice.ptr);

    var chunked_leaf_root: [32]u8 = undefined;
    chunked_leaf.computeRoot(scratch, &chunked_leaf_root);

    const expected = hashing.getZeroHash(k_log2);
    try std.testing.expectEqualSlices(u8, expected, &chunked_leaf_root);
}

test "computeRoot for non-zero pattern matches std merkleize" {
    const allocator = std.testing.allocator;
    const chunked_leaf = try allocator.create(ChunkedLeaf);
    defer allocator.destroy(chunked_leaf);
    chunked_leaf.len = K;

    for (0..K) |i| {
        std.mem.writeInt(u256, &chunked_leaf.chunks[i], @as(u256, @intCast(i + 1)), .little);
    }

    const scratch_slice = try allocator.alignedAlloc([32]u8, .@"64", K / 2);
    defer allocator.free(scratch_slice);
    const scratch: *align(64) [K / 2][32]u8 = @ptrCast(scratch_slice.ptr);

    var chunked_leaf_root: [32]u8 = undefined;
    chunked_leaf.computeRoot(scratch, &chunked_leaf_root);

    var pairs = try allocator.alloc([2][32]u8, K / 2);
    defer allocator.free(pairs);
    for (0..K / 2) |i| {
        pairs[i][0] = chunked_leaf.chunks[2 * i];
        pairs[i][1] = chunked_leaf.chunks[2 * i + 1];
    }
    var ref_root: [32]u8 = undefined;
    try hashing.merkleize(pairs, k_log2, &ref_root);

    try std.testing.expectEqualSlices(u8, &ref_root, &chunked_leaf_root);
}

test "Pool.createChunkedLeaf: round-trips chunks via getChunkedLeafChunks/getChunkedLeafLen" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 16 });
    defer pool.deinit();

    var src: [K][32]u8 align(64) = @as([K][32]u8, @splat(@as([32]u8, @splat(0))));
    src[0][0] = 0xAB;
    src[K - 1][31] = 0xCD;

    const chunked_leaf_id = try pool.createChunkedLeaf(&src, K);
    defer pool.unref(chunked_leaf_id);

    const got = try chunked_leaf_id.getChunkedLeafChunks(&pool);
    try std.testing.expectEqual(@as(u8, 0xAB), got[0][0]);
    try std.testing.expectEqual(@as(u8, 0xCD), got[K - 1][31]);
    try std.testing.expectEqual(@as(u16, K), try chunked_leaf_id.getChunkedLeafLen(&pool));
}

test "Pool.unref: chunked_leaf payload heap is freed (no leak under test allocator)" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 16 });
    defer pool.deinit();

    const src: [K][32]u8 align(64) = @as([K][32]u8, @splat(@as([32]u8, @splat(0))));
    const chunked_leaf_id = try pool.createChunkedLeaf(&src, K);
    pool.unref(chunked_leaf_id);
}

test "Id.getRoot: Pool-created chunked_leaf returns merkleized root and caches it" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 16 });
    defer pool.deinit();

    var src: [K][32]u8 align(64) = @as([K][32]u8, @splat(@as([32]u8, @splat(0))));
    for (0..K) |i| {
        std.mem.writeInt(u256, &src[i], @as(u256, @intCast(i + 1)), .little);
    }

    const chunked_leaf_id = try pool.createChunkedLeaf(&src, K);
    defer pool.unref(chunked_leaf_id);

    const root_first = chunked_leaf_id.getRoot(&pool);

    var ref: [32]u8 = undefined;
    var pairs = try allocator.alloc([2][32]u8, K / 2);
    defer allocator.free(pairs);
    for (0..K / 2) |i| {
        pairs[i][0] = src[2 * i];
        pairs[i][1] = src[2 * i + 1];
    }
    try hashing.merkleize(pairs, k_log2, &ref);
    try std.testing.expectEqualSlices(u8, &ref, root_first);

    const root_second = chunked_leaf_id.getRoot(&pool);
    try std.testing.expectEqualSlices(u8, root_first, root_second);
}

test "tree of chunked leaves: build via SubtreeBuilder; root matches per-leaf tree" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1 << 14 });
    defer pool.deinit();

    var raw: [4][K][32]u8 align(64) = undefined;
    @memset(std.mem.asBytes(&raw), 0);
    for (0..4) |s| for (0..K) |i| {
        std.mem.writeInt(u256, &raw[s][i], @as(u256, @intCast(s * K + i + 1)), .little);
    };

    var chunked_leaf_it = Node.SubtreeBuilder.init(&pool, 2);
    errdefer chunked_leaf_it.deinit();
    for (0..4) |s| {
        const sid = try pool.createChunkedLeaf(&raw[s], K);
        try chunked_leaf_it.append(sid);
    }
    const chunked_leaf_root_id = try chunked_leaf_it.finish();
    defer pool.unref(chunked_leaf_root_id);

    var leaf_it = Node.SubtreeBuilder.init(&pool, k_log2 + 2);
    errdefer leaf_it.deinit();
    for (0..4) |s| for (0..K) |i| {
        var c = raw[s][i];
        try leaf_it.append(try pool.createLeaf(&c));
    };
    const leaf_root_id = try leaf_it.finish();
    defer pool.unref(leaf_root_id);

    try std.testing.expectEqualSlices(u8, chunked_leaf_root_id.getRoot(&pool), leaf_root_id.getRoot(&pool));
}

test "SubtreeBuilder: initWithOffset enables chunked_leaf leaves with correct zero filler" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1 << 14 });
    defer pool.deinit();

    var raw: [4][K][32]u8 align(64) = undefined;
    @memset(std.mem.asBytes(&raw), 0);
    for (0..4) |s| for (0..K) |i| {
        std.mem.writeInt(u256, &raw[s][i], @as(u256, @intCast(s * K + i + 1)), .little);
    };

    var chunked_leaf_it = Node.SubtreeBuilder.initWithOffset(&pool, 2, k_log2);
    errdefer chunked_leaf_it.deinit();
    for (0..4) |s| {
        const sid = try pool.createChunkedLeaf(&raw[s], K);
        try chunked_leaf_it.append(sid);
    }
    const chunked_leaf_root_id = try chunked_leaf_it.finish();
    defer pool.unref(chunked_leaf_root_id);

    var leaf_it = Node.SubtreeBuilder.init(&pool, k_log2 + 2);
    errdefer leaf_it.deinit();
    for (0..4) |s| for (0..K) |i| {
        var c = raw[s][i];
        try leaf_it.append(try pool.createLeaf(&c));
    };
    const leaf_root_id = try leaf_it.finish();
    defer pool.unref(leaf_root_id);

    try std.testing.expectEqualSlices(u8, chunked_leaf_root_id.getRoot(&pool), leaf_root_id.getRoot(&pool));
}

test "SubtreeBuilder: initWithOffset with partial fill (zero-padded chunked leaves)" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1 << 14 });
    defer pool.deinit();

    var raw: [3][K][32]u8 align(64) = undefined;
    @memset(std.mem.asBytes(&raw), 0);
    for (0..3) |s| for (0..K) |i| {
        std.mem.writeInt(u256, &raw[s][i], @as(u256, @intCast(s * K + i + 1)), .little);
    };

    var chunked_leaf_it = Node.SubtreeBuilder.initWithOffset(&pool, 2, k_log2);
    errdefer chunked_leaf_it.deinit();
    for (0..3) |s| {
        const sid = try pool.createChunkedLeaf(&raw[s], K);
        try chunked_leaf_it.append(sid);
    }
    const chunked_leaf_root_id = try chunked_leaf_it.finish();
    defer pool.unref(chunked_leaf_root_id);

    var leaf_it = Node.SubtreeBuilder.init(&pool, k_log2 + 2);
    errdefer leaf_it.deinit();
    for (0..3) |s| for (0..K) |i| {
        var c = raw[s][i];
        try leaf_it.append(try pool.createLeaf(&c));
    };
    const leaf_root_id = try leaf_it.finish();
    defer pool.unref(leaf_root_id);

    try std.testing.expectEqualSlices(u8, chunked_leaf_root_id.getRoot(&pool), leaf_root_id.getRoot(&pool));
}
