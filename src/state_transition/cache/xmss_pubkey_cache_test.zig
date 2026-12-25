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

const Pre = struct { pubkey: [48]u8 };
const Post = struct { pubkey: Key };
const validator = Pre{ .pubkey = @splat(0x99) };
const derived: Key = blk: {
    var bytes: Key = undefined;
    _ = std.fmt.hexToBytes(&bytes, "a66ddf8e36ba30030d547acd5f8fe97d1bdba4a65d579018606e37e2bfc7e43f0000000000000000") catch unreachable;
    break :blk bytes;
};
const registered: Key = @splat(0x11);

test "Izar prefers the registered key and retains both reverse lookups in either upgrade order" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    const pre = [_]*const Pre{ &.{ .pubkey = @splat(1) }, &validator, &.{ .pubkey = @splat(2) } };
    var post = [_]Post{ .{ .pubkey = key(1) }, .{ .pubkey = undefined }, .{ .pubkey = key(2) } };
    for ([_]Key{ derived, registered }, [_]Key{ registered, derived }) |first, second| {
        post[1].pubkey = first;
        try cache.syncIzarUpgrade(testing.allocator, io, &pre, &post);
        try testing.expectEqual(first, cache.getPubkey(io, 1).?);
        try testing.expectError(error.ConflictingPubkey, cache.append(io, second, 1));

        post[1].pubkey = second;
        try cache.syncIzarUpgrade(testing.allocator, io, &pre, &post);
        try cache.syncIzarUpgrade(testing.failing_allocator, io, &pre, &post);
        post[1].pubkey = first;
        try cache.syncIzarUpgrade(testing.failing_allocator, io, &pre, &post);
        try cache.append(io, derived, 1);
        try cache.syncSuffix(io, 1, &.{ registered, key(2) });
        post[1].pubkey = key(3);
        try testing.expectError(error.ConflictingPubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
        try testing.expectEqual(null, cache.get(io, key(3)));

        try testing.expectEqual(3, cache.count(io));
        try testing.expectEqual(1, cache.get(io, registered).?);
        try testing.expectEqual(1, cache.get(io, derived).?);
        try testing.expectEqual(registered, cache.getPubkey(io, 1).?);
        var out: [4]Key = undefined;
        try cache.getPubkeys(io, &.{ 1, 2, 0, 1 }, &out);
        try testing.expectEqual([_]Key{ registered, key(2), key(1), registered }, out);
        try testing.expectError(error.ConflictingPubkey, cache.append(io, key(3), 1));
        try testing.expectError(error.DuplicatePubkey, cache.append(io, second, 3));
        try testing.expectError(error.DuplicatePubkey, cache.syncSuffix(io, 3, &.{ key(3), second }));
        try testing.expectEqual(3, cache.count(io));

        try cache.clear(io);
        try testing.expectEqual(null, cache.get(io, registered));
        try testing.expectEqual(null, cache.get(io, derived));
    }
}

test "an Izar checkpoint needs no BLS cache and a shorter upgrade reconciles only the overlap" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    try cache.syncPubkeys(io, &.{ derived, key(1), key(2) });
    const pre = [_]Pre{validator};
    const post = [_]Post{.{ .pubkey = registered }};
    try cache.syncPubkeys(io, &.{registered});
    try testing.expectEqual(derived, cache.getPubkey(io, 0).?);
    try testing.expectError(error.InvalidLength, cache.syncIzarUpgrade(testing.allocator, io, pre[0..0], &post));
    try cache.syncIzarUpgrade(testing.allocator, io, &pre, &post);
    try testing.expectEqual(registered, cache.getPubkey(io, 0).?);
    try testing.expectEqual(3, cache.count(io));
    try testing.expectEqual(2, cache.get(io, key(2)).?);
    try testing.expectEqual(key(2), cache.getPubkey(io, 2).?);
}

test "Izar rejects conflicting registrations and an unrelated legacy digest" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    try cache.append(io, registered, 0);
    const pre = [_]Pre{validator};
    var post = [_]Post{.{ .pubkey = key(1) }};
    try testing.expectError(error.ConflictingPubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
    post[0].pubkey = derived;
    post[0].pubkey[0] ^= 1;
    try testing.expectError(error.ConflictingPubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
    try testing.expectEqual(null, cache.get(io, post[0].pubkey));
    try testing.expectEqual(registered, cache.getPubkey(io, 0).?);
}

test "Izar rolls back both the new exception and the suffix on a late duplicate" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    const pre = [_]Pre{ validator, .{ .pubkey = @splat(1) }, .{ .pubkey = @splat(2) }, .{ .pubkey = @splat(3) } };
    var post = [_]Post{ .{ .pubkey = registered }, .{ .pubkey = key(1) }, .{ .pubkey = key(2) }, .{ .pubkey = undefined } };
    try cache.syncPubkeys(io, &.{ derived, key(1) });
    post[1].pubkey = key(4);
    try testing.expectError(error.ConflictingPubkey, cache.syncIzarUpgrade(testing.allocator, io, pre[0..2], post[0..2]));
    try testing.expectEqual(null, cache.get(io, registered));
    post[1].pubkey = key(1);
    for ([_]Key{ registered, derived, key(1), key(2) }) |duplicate| {
        post[3].pubkey = duplicate;
        try testing.expectError(error.DuplicatePubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
        try testing.expectEqual(2, cache.count(io));
        try testing.expectEqual(derived, cache.getPubkey(io, 0).?);
        try testing.expectEqual(null, cache.get(io, registered));
        try testing.expectEqual(null, cache.get(io, key(2)));
    }
    post[3].pubkey = key(3);
    post[0].pubkey = key(1);
    try testing.expectError(error.DuplicatePubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
    post[0].pubkey = registered;
    try cache.syncIzarUpgrade(testing.allocator, io, &pre, &post);
    try testing.expectEqual(4, cache.count(io));
    try testing.expectEqual(registered, cache.getPubkey(io, 0).?);
    try testing.expectEqual(3, cache.get(io, key(3)).?);
}

fn legacyKey(record: Pre) Key {
    var h = std.crypto.hash.sha3.Keccak256.init(.{});
    h.update(&record.pubkey);
    h.update(&.{0});
    var bytes: Key = @splat(0);
    h.final(bytes[0..32]);
    return bytes;
}

test "Izar rejects an alternate shared by two indices in the same or different upgrades" {
    var cache = Cache.init(testing.allocator, io);
    defer cache.deinit();
    const pre = [_]Pre{ validator, .{ .pubkey = @splat(1) } };
    const post = [_]Post{ .{ .pubkey = registered }, .{ .pubkey = registered } };
    try cache.syncPubkeys(io, &.{ derived, legacyKey(pre[1]) });
    try testing.expectError(error.DuplicatePubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
    try testing.expectEqual(null, cache.get(io, registered));
    try testing.expectEqual(derived, cache.getPubkey(io, 0).?);
    try cache.syncIzarUpgrade(testing.allocator, io, pre[0..1], post[0..1]);
    try testing.expectError(error.DuplicatePubkey, cache.syncIzarUpgrade(testing.allocator, io, &pre, &post));
    try testing.expectEqual(0, cache.get(io, registered).?);
    try testing.expectEqual(registered, cache.getPubkey(io, 0).?);
    try testing.expectEqual(legacyKey(pre[1]), cache.getPubkey(io, 1).?);
}

fn growIzar(allocator: std.mem.Allocator) !void {
    var cache = Cache.init(allocator, io);
    defer cache.deinit();
    var pre: [64]Pre = undefined;
    var post: [64]Post = undefined;
    var initial: [32]Key = undefined;
    for (&pre, &post, 0..) |*before, *after, i| {
        before.pubkey = @splat(@intCast(i));
        after.pubkey = key(i + 1);
        if (i >= initial.len) continue;
        initial[i] = legacyKey(before.*);
        if (i % 2 == 1) std.mem.swap(Key, &initial[i], &after.pubkey);
    }
    try cache.syncPubkeys(io, &initial);
    try cache.syncIzarUpgrade(allocator, io, pre[0..2], post[0..2]);
    cache.syncIzarUpgrade(allocator, io, &pre, &post) catch |err| {
        try testing.expectEqual(initial.len, cache.count(io));
        for (initial, 0..) |k, i| {
            try testing.expectEqual(i, cache.get(io, k).?);
            try testing.expectEqual(if (i < 2) key(i + 1) else k, cache.getPubkey(io, i).?);
            try testing.expectEqual(if (i < 2) @as(?u64, i) else null, cache.get(io, post[i].pubkey));
        }
        try testing.expectEqual(null, cache.get(io, key(64)));
        return err;
    };
    for (post, 0..) |v, i| {
        try testing.expectEqual(i, cache.get(io, v.pubkey).?);
        try testing.expectEqual(key(i + 1), cache.getPubkey(io, i).?);
        if (i < initial.len) try testing.expectEqual(i, cache.get(io, initial[i]).?);
    }
}

test "memory_safety: Izar allocation failures preserve existing exceptions and the dense registry" {
    try testing.checkAllAllocationFailures(testing.allocator, growIzar, .{});
}
