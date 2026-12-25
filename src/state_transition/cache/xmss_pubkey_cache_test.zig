const std = @import("std");
const testing = std.testing;
const io = testing.io;
const Cache = @import("xmss_pubkey_cache.zig").XmssPubkeyCache;
const Key = Cache.Key;

fn key(i: usize) Key {
    var bytes: Key = @splat(0);
    std.mem.writeInt(u64, bytes[32..40], i, .big);
    return bytes;
}

test "append allows exact replay and keeps a dense bidirectional registry" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();

    try cache.append(io, key(0), 0);
    try cache.append(io, key(0), 0);
    try testing.expectError(error.InvalidIndexToAppend, cache.append(io, key(1), 2));
    try testing.expectError(error.ConflictingPubkey, cache.append(io, key(1), 0));
    try testing.expectError(error.DuplicatePubkey, cache.append(io, key(0), 1));
    try testing.expectEqual(1, cache.count(io));
    try testing.expectEqual(null, cache.get(io, key(1)));
    try testing.expectEqual(null, cache.getPubkey(io, std.math.maxInt(u64)));

    const saved = cache.getPubkey(io, 0).?;
    for (1..1024) |i| try cache.append(io, key(i), i);
    for (0..1024) |i| {
        try testing.expectEqual(i, cache.get(io, key(i)).?);
        try testing.expectEqual(key(i), cache.getPubkey(io, i).?);
    }
    try testing.expectEqual(key(0), saved);
}

test "sync trusts the prefix, accepts historical input and rolls back a late duplicate" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();

    var keys: [1025]Key = undefined;
    for (&keys, 0..) |*k, i| k.* = key(i);
    try cache.syncPubkeys(io, keys[0..20]);
    try cache.syncPubkeys(io, keys[0..1]);
    try cache.syncPubkeys(io, &.{key(100)});
    try testing.expectEqual(20, cache.count(io));
    try testing.expectEqual(key(0), cache.getPubkey(io, 0).?);
    keys[1024] = key(19);
    try testing.expectError(error.DuplicatePubkey, cache.syncPubkeys(io, &keys));
    try testing.expectEqual(20, cache.count(io));
    try testing.expectEqual(null, cache.get(io, key(1023)));
    keys[1024] = key(1023);
    try testing.expectError(error.DuplicatePubkey, cache.syncPubkeys(io, &keys));
    keys[1024] = key(1024);
    try cache.syncPubkeys(io, &keys);
    for (keys, 0..) |k, i| try testing.expectEqual(i, cache.get(io, k).?);
}

test "staged suffix checks intervening appends before extending the cache" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();

    try cache.append(io, key(0), 0);
    const start = cache.count(io);
    try cache.append(io, key(1), 1);
    try testing.expectError(error.ConflictingPubkey, cache.syncSuffix(io, start, &.{ key(3), key(2) }));
    try testing.expectEqual(2, cache.count(io));
    try cache.syncSuffix(io, start, &.{ key(1), key(2) });
    try testing.expectEqual(2, cache.get(io, key(2)).?);
    try cache.clear(io);
    try testing.expectError(error.InvalidIndexToAppend, cache.syncSuffix(io, start, &.{key(1)}));
}

test "batch lookup preserves order and leaves all output unchanged on errors" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    try cache.syncPubkeys(io, &.{ key(10), key(11) });
    var out: [3]Key = undefined;
    try cache.getPubkeys(io, &.{}, &.{});
    try cache.getPubkeys(io, &.{ 1, 0, 1 }, &out);
    const expected = [_]Key{ key(11), key(10), key(11) };
    try testing.expectEqual(expected, out);
    try testing.expectError(error.InvalidLength, cache.getPubkeys(io, &.{0}, &out));
    try testing.expectError(error.InvalidIndex, cache.getPubkeys(io, &.{ 0, 0, 2 }, &out));
    try testing.expectEqual(expected, out);
}

test "reserve exact capacity, retain it on reset and reject overflow" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    try cache.ensureTotalCapacity(io, 200);
    try cache.ensureTotalCapacity(io, 8);
    try cache.append(io, key(9), 0);
    try cache.clear(io);
    try testing.expectEqual(0, cache.count(io));
    try testing.expectEqual(null, cache.get(io, key(9)));
    try testing.expectEqual(200, cache.capacity(io));
    try testing.expectError(error.CapacityOverflow, cache.ensureTotalCapacity(io, std.math.maxInt(usize)));
}

fn grow(allocator: std.mem.Allocator) !void {
    var cache = Cache.init(allocator, io);
    defer cache.deinit();
    try cache.ensureTotalCapacity(io, 16);
    try cache.append(io, key(1), 0);
    var suffix: [90]Key = undefined;
    for (&suffix, 0..) |*k, i| k.* = key(i + 2);
    cache.syncSuffix(io, 1, &suffix) catch |err| {
        try testing.expectEqual(1, cache.count(io));
        try testing.expectEqual(0, cache.get(io, key(1)).?);
        return err;
    };
}

test "memory_safety: allocation failures leave the existing registry accessible" {
    try testing.checkAllAllocationFailures(testing.allocator, grow, .{});
}

test "concurrent readers copy keys while the backing storage grows" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    try cache.append(io, key(0), 0);
    const Reader = struct {
        fn run(registry: *const Cache) !void {
            for (0..2048) |_| {
                const i = registry.count(io) - 1;
                try testing.expectEqual(key(i), registry.getPubkey(io, i).?);
                try testing.expectEqual(i, registry.get(io, key(i)).?);
            }
        }
    };
    var reader = try io.concurrent(Reader.run, .{&cache});
    defer _ = reader.cancel(io) catch {};
    for (1..2048) |i| try cache.append(io, key(i), i);
    try reader.await(io);
}
