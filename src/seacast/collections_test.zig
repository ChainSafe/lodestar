const std = @import("std");
const testing = std.testing;
const Allocator = std.mem.Allocator;

const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const PeerSets = collections.PeerSets;
const PeerSlab = collections.PeerSlab;
const PreallocDeque = collections.PreallocDeque;
const PreallocMap = collections.PreallocMap;
const PreallocSet = collections.PreallocSet;
const PreallocVec = collections.PreallocVec;
const SplitMix64 = @import("rng.zig").SplitMix64;
const types = @import("types.zig");
const GroupId = types.GroupId;

fn isOdd(_: void, item: *const u32) bool {
    return item.* % 2 == 1;
}

fn isOddMut(_: void, item: *u32) bool {
    return item.* % 2 == 1;
}

test "inline vec push, remove, retain" {
    var v: InlineVec(u32, 4) = .{};
    try testing.expect(v.isEmpty());
    for (1..5) |i| try v.push(@intCast(i));
    try testing.expect(v.isFull());
    try testing.expectError(error.Full, v.push(5));
    try testing.expectEqualSlices(u32, &.{ 1, 2, 3, 4 }, v.constSlice());

    try testing.expectEqual(@as(u32, 2), v.remove(1));
    try testing.expectEqualSlices(u32, &.{ 1, 3, 4 }, v.constSlice());
    try testing.expectEqual(@as(u32, 4), v.remove(2));
    v.extendFromSlice(&.{ 6, 7, 8, 9 });
    try testing.expectEqualSlices(u32, &.{ 1, 3, 6, 7 }, v.constSlice());

    v.retain({}, isOdd);
    try testing.expectEqualSlices(u32, &.{ 1, 3, 7 }, v.constSlice());
    v.truncate(9);
    try testing.expectEqual(@as(usize, 3), v.len);
    v.truncate(1);
    try testing.expectEqualSlices(u32, &.{1}, v.constSlice());
    v.clear();
    try testing.expect(v.isEmpty());
}

test "inline vec set operations and equality" {
    const Vec = InlineVec(u32, 3);
    var v = Vec.singleton(5);
    try testing.expect(try v.insertUnique(6));
    try testing.expect(!try v.insertUnique(5));
    try testing.expect(try v.insertUnique(7));
    try testing.expect(!try v.insertUnique(7));
    try testing.expectError(error.Full, v.insertUnique(8));
    try testing.expect(v.contains(6));
    try testing.expectEqual(@as(?usize, 2), v.position(7));
    try testing.expect(v.removeItem(6));
    try testing.expect(!v.removeItem(6));

    const truncated = Vec.fromSlice(&.{ 5, 7, 1, 2 });
    try testing.expectEqual(@as(usize, 3), truncated.len);
    try testing.expect(!v.eql(&truncated));
    try v.push(1);
    try testing.expect(v.eql(&truncated));
    try testing.expectEqual(@as(usize, 3), Vec.capacity);
}

test "prealloc vec" {
    var v = try PreallocVec(u32).init(testing.allocator, 4);
    defer v.deinit(testing.allocator);
    try testing.expectEqual(@as(usize, 4), v.capacity());
    for (1..5) |i| try v.push(@intCast(i));
    try testing.expect(v.isFull());
    try testing.expectError(error.Full, v.push(5));
    try testing.expectEqual(@as(u32, 1), v.remove(0));
    try testing.expect(v.contains(4));
    try testing.expect(!v.contains(1));
    v.retain({}, isOddMut);
    try testing.expectEqualSlices(u32, &.{3}, v.constSlice());
    v.slice()[0] = 8;
    v.truncate(0);
    try testing.expect(v.isEmpty());

    var none = try PreallocVec(u32).init(testing.allocator, 0);
    defer none.deinit(testing.allocator);
    try testing.expectError(error.Full, none.push(1));
}

test "prealloc deque keeps order across the wrap" {
    var q = try PreallocDeque(u32).init(testing.allocator, 4);
    defer q.deinit(testing.allocator);
    try testing.expectEqual(@as(?u32, null), q.popFront());
    try testing.expectEqual(@as(?*const u32, null), q.front());
    for (0..4) |i| try q.pushBack(@intCast(i));
    try testing.expectError(error.Full, q.pushBack(4));
    try testing.expectEqual(@as(?u32, 0), q.popFront());
    try testing.expectEqual(@as(?u32, 1), q.popFront());
    try q.pushBack(4);
    try q.pushBack(5);
    try testing.expect(q.isFull());
    try testing.expectEqual(@as(u32, 2), q.front().?.*);
    try testing.expectEqual(@as(u32, 5), q.get(3).?.*);
    try testing.expectEqual(@as(?*const u32, null), q.get(4));
    try testing.expectEqual(@as(?usize, 2), q.position(4));
    try testing.expect(!q.contains(1));

    try testing.expectEqual(@as(?u32, 3), q.remove(1));
    try testing.expectEqual(@as(?u32, null), q.remove(3));
    q.getMut(0).?.* = 20;
    var it = q.iterator();
    for ([_]u32{ 20, 4, 5 }) |expected| try testing.expectEqual(expected, it.next().?.*);
    try testing.expectEqual(@as(?*const u32, null), it.next());

    try q.pushBack(6);
    try testing.expectEqual(@as(?u32, 20), q.popFront());
    q.clear();
    try testing.expect(q.isEmpty());
    try testing.expectEqual(@as(usize, 4), q.capacity());

    var none = try PreallocDeque(u32).init(testing.allocator, 0);
    defer none.deinit(testing.allocator);
    try testing.expectError(error.Full, none.pushBack(1));
    try testing.expectEqual(@as(?u32, null), none.popFront());
}

test "map refuses a new key when full and keeps the old ones" {
    var map = try PreallocMap(u64, u32).init(testing.allocator, 3, 0);
    defer map.deinit(testing.allocator);
    try testing.expectEqual(@as(?u32, null), try map.put(1, 10));
    try testing.expectEqual(@as(?u32, null), try map.put(2, 20));
    try testing.expectEqual(@as(?u32, null), try map.put(3, 30));
    try testing.expect(map.isFull());
    try testing.expect(!map.hasRoom(4));
    try testing.expect(map.hasRoom(3));
    try testing.expectError(error.Full, map.put(4, 40));
    try testing.expectError(error.Full, map.getOrPut(4, 40));
    try testing.expectEqual(@as(?u32, 20), try map.put(2, 21));
    try testing.expectEqual(@as(u32, 21), (try map.getOrPut(2, 99)).*);
    try testing.expectEqual(@as(usize, 3), map.len());
    try testing.expect(!map.containsKey(4));

    try testing.expectEqual(@as(?u32, 10), map.remove(1));
    try testing.expectEqual(@as(?u32, null), map.remove(1));
    const fresh = try map.getOrPut(4, 40);
    fresh.* += 1;
    try testing.expectEqual(@as(u32, 41), map.get(4).?.*);
    map.getMut(4).?.* = 7;
    try testing.expectEqual(@as(u32, 7), map.get(4).?.*);
    map.clear();
    try testing.expect(map.isEmpty());
    try testing.expectEqual(@as(?*const u32, null), map.get(2));
    try testing.expectEqual(@as(usize, 3), map.capacity());
}

test "map of no capacity" {
    var map = try PreallocMap(u64, u32).init(testing.allocator, 0, 0);
    defer map.deinit(testing.allocator);
    try testing.expect(map.isFull());
    try testing.expectError(error.Full, map.put(1, 1));
    try testing.expectEqual(@as(?u32, null), map.remove(1));
    try testing.expect(!map.containsKey(1));
    map.retain({}, keepNone);
    var it = map.iterator();
    try testing.expectEqual(@as(usize, 0), countEntries(&it));
}

fn keepNone(_: void, _: *const u64, _: *u32) bool {
    return false;
}

fn countEntries(it: anytype) usize {
    var n: usize = 0;
    while (it.next()) |_| n += 1;
    return n;
}

fn groupOf(k: u64) GroupId {
    var key: types.Bytes32 = @splat(0);
    std.mem.writeInt(u64, key[0..8], k, .little);
    key[31] = @truncate(k >> 2);
    return .init(@intCast(k % 3), key, @truncate(k >> 3));
}

const Model = struct {
    present: []bool,
    values: []u64,
    count: usize = 0,
};

const Sweep = struct {
    salt: u64,
    calls: usize = 0,
    model: *Model,

    fn verdict(salt: u64, k: u64, value: u64) bool {
        return (k ^ value ^ salt) % 3 != 0;
    }
};

fn MapHarness(comptime K: type, comptime keyOf: fn (u64) K, comptime indexOf: fn (*const K) u64) type {
    return struct {
        const Map = PreallocMap(K, u64);

        fn keep(sweep: *Sweep, key: *const K, value: *u64) bool {
            sweep.calls += 1;
            const k = indexOf(key);
            const kept = Sweep.verdict(sweep.salt, k, value.*);
            if (!kept) {
                sweep.model.present[@intCast(k)] = false;
                sweep.model.count -= 1;
            }
            return kept;
        }

        fn check(map: *const Map, model: *const Model) !void {
            try testing.expectEqual(model.count, map.len());
            try testing.expect(map.len() <= map.capacity());
            for (model.present, model.values, 0..) |present, value, k| {
                const got = map.get(keyOf(k));
                if (present) {
                    try testing.expectEqual(value, got.?.*);
                } else {
                    try testing.expectEqual(@as(?*const u64, null), got);
                }
            }
            var seen: usize = 0;
            var it = map.iterator();
            while (it.next()) |entry| : (seen += 1) {
                const k: usize = @intCast(indexOf(entry.key));
                try testing.expect(model.present[k]);
                try testing.expectEqual(model.values[k], entry.value.*);
            }
            try testing.expectEqual(model.count, seen);
        }

        /// Returns a digest of the iteration order after every operation.
        fn run(cap: usize, key_space: usize, ops: usize, seed: u64, churn: bool) !u64 {
            const gpa = testing.allocator;
            var map = try Map.init(gpa, cap, 0);
            defer map.deinit(gpa);
            const present = try gpa.alloc(bool, key_space);
            defer gpa.free(present);
            const values = try gpa.alloc(u64, key_space);
            defer gpa.free(values);
            @memset(present, false);
            var model: Model = .{ .present = present, .values = values };
            var rng = SplitMix64.init(seed);
            var digest: u64 = 0;
            var refused: usize = 0;

            for (0..ops) |_| {
                const op = rng.nextU64() % 100;
                const k: usize = @intCast(rng.nextU64() % key_space);
                const key = keyOf(k);
                if (op < 45) {
                    const value = rng.nextU64();
                    if (map.put(key, value)) |previous| {
                        try testing.expectEqual(if (present[k]) @as(?u64, values[k]) else null, previous);
                        if (!present[k]) model.count += 1;
                        present[k] = true;
                        values[k] = value;
                    } else |_| {
                        try testing.expect(!present[k] and model.count == cap);
                        refused += 1;
                    }
                } else if (op < 60) {
                    const value = rng.nextU64();
                    if (map.getOrPut(key, value)) |held| {
                        if (!present[k]) {
                            model.count += 1;
                            present[k] = true;
                            values[k] = value;
                        }
                        try testing.expectEqual(values[k], held.*);
                        held.* +%= 1;
                        values[k] +%= 1;
                    } else |_| {
                        try testing.expect(!present[k] and model.count == cap);
                        refused += 1;
                    }
                } else if (op < 90) {
                    const removed = map.remove(key);
                    try testing.expectEqual(if (present[k]) @as(?u64, values[k]) else null, removed);
                    if (present[k]) model.count -= 1;
                    present[k] = false;
                } else if (op < 93 and churn) {
                    const before = model.count;
                    var sweep: Sweep = .{ .salt = rng.nextU64(), .model = &model };
                    map.retain(&sweep, keep);
                    try testing.expectEqual(before, sweep.calls);
                } else if (op < 94 and churn) {
                    map.clear();
                    @memset(present, false);
                    model.count = 0;
                } else {
                    try testing.expectEqual(present[k], map.containsKey(key));
                    try testing.expectEqual(present[k] or model.count < cap, map.hasRoom(key));
                }
                try check(&map, &model);
                var it = map.iterator();
                while (it.next()) |entry| digest = (std.math.rotl(u64, digest, 5) ^ indexOf(entry.key)) *% 0x9e3779b97f4a7c15;
            }
            if (cap > 0 and !churn) try testing.expect(refused > 0);
            return digest;
        }
    };
}

fn identity(k: u64) u64 {
    return k;
}

fn identityIndex(k: *const u64) u64 {
    return k.*;
}

fn groupIndex(g: *const GroupId) u64 {
    return std.mem.readInt(u64, g.key[0..8], .little);
}

test "map agrees with a model through inserts, removals, sweeps and clears" {
    const Harness = MapHarness(u64, identity, identityIndex);
    const caps = [_]usize{ 0, 1, 2, 3, 7, 8, 14, 28, 100, 448 };
    for (caps, 0..) |cap, i| {
        _ = try Harness.run(cap, @max(4, cap * 2), 3000, i + 1, true);
        _ = try Harness.run(cap, @max(4, cap * 3), 6000, i + 100, false);
    }
}

test "map of struct keys agrees with a model" {
    const Harness = MapHarness(GroupId, groupOf, groupIndex);
    _ = try Harness.run(14, 24, 3000, 21, true);
    _ = try Harness.run(100, 300, 3000, 22, false);
}

test "map iteration order is a function of the operations alone" {
    const Harness = MapHarness(GroupId, groupOf, groupIndex);
    const first = try Harness.run(56, 90, 2000, 5, true);
    const second = try Harness.run(56, 90, 2000, 5, true);
    try testing.expectEqual(first, second);
    try testing.expect(first != try Harness.run(56, 90, 2000, 6, true));
    try testing.expectEqual(@as(u64, 0xac3608194ddc6751), collections.hash(0, @as(u64, 1)));
}

test "map iterator can change values" {
    var map = try PreallocMap(u64, u64).init(testing.allocator, 8, 0);
    defer map.deinit(testing.allocator);
    for (0..8) |k| _ = try map.put(k, k);
    var it = map.iteratorMut();
    while (it.next()) |entry| entry.value.* += entry.key.*;
    for (0..8) |k| try testing.expectEqual(@as(u64, 2 * k), map.get(k).?.*);
}

fn initAll(allocator: Allocator) !void {
    var map = try PreallocMap(GroupId, u64).init(allocator, 20, 0);
    defer map.deinit(allocator);
    var set = try PreallocSet(u64).init(allocator, 20, 0);
    defer set.deinit(allocator);
    var sets = try PeerSets(u64).init(allocator, 20, 100, 0);
    defer sets.deinit(allocator);
    var slab = try PeerSlab(u64).initFill(allocator, 20, 0);
    defer slab.deinit(allocator);
    var vec = try PreallocVec(u64).init(allocator, 20);
    defer vec.deinit(allocator);
    var deque = try PreallocDeque(u64).init(allocator, 20);
    defer deque.deinit(allocator);
}

test "a failed allocation at init leaks nothing" {
    try testing.checkAllAllocationFailures(testing.allocator, initAll, .{});
}

test "capacities too large to allocate are an error, not an overflow" {
    const huge = std.math.maxInt(usize);
    try testing.expectError(error.OutOfMemory, PreallocMap(u64, u64).init(testing.allocator, huge, 0));
    try testing.expectError(error.OutOfMemory, PreallocSet(u64).init(testing.allocator, huge - 1, 0));
    try testing.expectError(error.OutOfMemory, PeerSets(u64).init(testing.allocator, huge, 64, 0));
    try testing.expectError(error.OutOfMemory, PeerSets(u64).init(testing.allocator, 1 << 20, huge, 0));
}

fn notDivisibleBy(divisor: u64, item: *const u64) bool {
    return item.* % divisor != 0;
}

test "set" {
    var set = try PreallocSet(u64).init(testing.allocator, 4, 0);
    defer set.deinit(testing.allocator);
    try testing.expect(try set.insert(1));
    try testing.expect(!try set.insert(1));
    for (2..5) |k| try testing.expect(try set.insert(k));
    try testing.expect(set.isFull());
    try testing.expectError(error.Full, set.insert(9));
    try testing.expect(!try set.insert(4));
    try testing.expect(set.hasRoom(4) and !set.hasRoom(9));
    try testing.expect(set.remove(2));
    try testing.expect(!set.remove(2));
    try testing.expect(set.contains(3) and !set.contains(2));

    set.retain(@as(u64, 3), notDivisibleBy);
    try testing.expectEqual(@as(usize, 2), set.len());
    var sum: u64 = 0;
    var it = set.iterator();
    while (it.next()) |item| sum += item.*;
    try testing.expectEqual(@as(u64, 5), sum);
    set.clear();
    try testing.expect(set.isEmpty());
    try testing.expectEqual(@as(usize, 4), set.capacity());
}

test "peer slab stamps a connection, not a peer id" {
    var slab = try PeerSlab(u32).initFill(testing.allocator, 4, 0);
    defer slab.deinit(testing.allocator);
    try testing.expectEqual(@as(usize, 4), slab.capacity());
    try testing.expect(!slab.contains(2));
    try testing.expectEqual(@as(?*const u32, null), slab.get(2));
    try testing.expectEqual(@as(?*u32, null), slab.close(2));

    try testing.expect(slab.open(2));
    try testing.expect(!slab.open(2));
    slab.getMut(2).?.* = 7;
    const first = slab.stamp(2);
    try testing.expectEqual(@as(?types.PeerId, 2), slab.resolve(first));

    slab.close(2).?.* = 0;
    try testing.expectEqual(@as(?types.PeerId, null), slab.resolve(first));
    try testing.expect(slab.open(2));
    try testing.expectEqual(@as(?types.PeerId, null), slab.resolve(first));
    try testing.expectEqual(@as(?types.PeerId, 2), slab.resolve(slab.stamp(2)));
    try testing.expectEqual(@as(u32, 0), slab.get(2).?.*);

    try testing.expectEqual(@as(?types.PeerId, null), slab.resolve(.init(4, 1)));
    try testing.expectEqual(@as(?types.PeerId, null), slab.resolve(.init(0xffff_ffff, 0)));
    try testing.expectEqual(@as(?types.PeerId, null), slab.resolve(.init(1, 0)));

    try testing.expect(slab.open(0));
    try testing.expect(slab.open(3));
    var it = slab.iterator();
    for ([_]types.PeerId{ 0, 2, 3 }) |expected| try testing.expectEqual(expected, it.next().?.peer);
    try testing.expectEqual(@as(?PeerSlab(u32).Entry, null), it.next());
}

test "peer bits ascend across words" {
    var it = collections.peerBits(&.{ 0b101, 0, 1 << 63 });
    for ([_]types.PeerId{ 0, 2, 191 }) |expected| try testing.expectEqual(@as(?types.PeerId, expected), it.next());
    try testing.expectEqual(@as(?types.PeerId, null), it.next());
    try testing.expectEqual(@as(?types.PeerId, null), it.next());

    var none = collections.peerBits(&.{});
    try testing.expectEqual(@as(?types.PeerId, null), none.next());
    var word = collections.wordBits(2, 0b11);
    try testing.expectEqual(@as(?types.PeerId, 128), word.next());
    try testing.expectEqual(@as(?types.PeerId, 129), word.next());
    try testing.expectEqual(@as(?types.PeerId, null), word.next());
}

test "peer sets give a row back when a set empties" {
    var sets = try PeerSets(u64).init(testing.allocator, 2, 130, 0);
    defer sets.deinit(testing.allocator);
    try testing.expectEqual(@as(usize, 3), sets.width());
    try testing.expect(sets.isEmpty());
    try testing.expect(!sets.contains(1, 129));
    try testing.expectEqual(@as(usize, 0), sets.count(1));
    try testing.expectEqual(@as(u64, 0), sets.word(1, 2));
    try testing.expectEqual(@as(?[]const u64, null), sets.row(1));

    try sets.insert(1, 129);
    try sets.insert(1, 0);
    try sets.insert(1, 0);
    try sets.insert(2, 64);
    try testing.expectEqual(@as(usize, 2), sets.len());
    try testing.expectEqual(@as(usize, 2), sets.count(1));
    try testing.expectEqual(@as(u64, 2), sets.word(1, 2));
    try testing.expect(sets.hasRoom(2) and !sets.hasRoom(3));
    try testing.expectError(error.Full, sets.insert(3, 5));
    try testing.expect(!sets.containsKey(3));

    var it = sets.iterator(1);
    try testing.expectEqual(@as(?types.PeerId, 0), it.next());
    try testing.expectEqual(@as(?types.PeerId, 129), it.next());
    try testing.expectEqual(@as(?types.PeerId, null), it.next());

    try testing.expect(!sets.remove(2, 65));
    try testing.expect(sets.remove(2, 64));
    try testing.expect(!sets.remove(2, 64));
    try testing.expect(!sets.containsKey(2));
    try sets.insert(3, 5);
    try testing.expectEqual(@as(usize, 1), sets.count(3));
    try testing.expect(!sets.contains(3, 64));

    sets.removeKey(1);
    sets.removeKey(1);
    try sets.insert(4, 1);
    try testing.expect(!sets.contains(4, 129) and !sets.contains(4, 0));
    try testing.expectEqual(@as(usize, 1), sets.count(4));
}

fn keyIsEven(_: void, key: *const u64) bool {
    return key.* % 2 == 0;
}

test "peer sets sweep a peer and sweep keys" {
    var sets = try PeerSets(u64).init(testing.allocator, 8, 64, 0);
    defer sets.deinit(testing.allocator);
    for (0..8) |key| {
        try sets.insert(key, 7);
        if (key < 4) try sets.insert(key, 9);
    }
    sets.removePeerIf(7, {}, keyIsEven);
    try testing.expect(!sets.contains(0, 7) and sets.contains(0, 9));
    try testing.expect(sets.contains(1, 7));
    try testing.expect(!sets.containsKey(4) and !sets.containsKey(6));
    try testing.expectEqual(@as(usize, 6), sets.len());

    sets.removePeer(7);
    try testing.expectEqual(@as(usize, 4), sets.len());
    sets.retainKeys({}, keyIsEven);
    try testing.expectEqual(@as(usize, 2), sets.len());
    var keys = sets.keys();
    var sum: u64 = 0;
    while (keys.next()) |key| sum += key.*;
    try testing.expectEqual(@as(u64, 2), sum);

    for (10..16) |key| try sets.insert(key, 1);
    try testing.expectError(error.Full, sets.insert(99, 1));
    for (10..16) |key| try testing.expectEqual(@as(usize, 1), sets.count(key));
    try testing.expect(sets.contains(0, 9) and sets.contains(2, 9));
}

test "peer sets agree with a model" {
    const key_space = 24;
    const max_peers = 70;
    const cap = 14;
    var sets = try PeerSets(GroupId).init(testing.allocator, cap, max_peers, 0);
    defer sets.deinit(testing.allocator);
    var model: [key_space][max_peers]bool = @splat(@splat(false));
    var rng = SplitMix64.init(77);
    var refused: usize = 0;

    for (0..6000) |_| {
        const op = rng.nextU64() % 100;
        const k: usize = @intCast(rng.nextU64() % key_space);
        const peer: usize = @intCast(rng.nextU64() % max_peers);
        const key = groupOf(k);
        var live_keys: usize = 0;
        for (model) |row| live_keys += @intFromBool(std.mem.indexOfScalar(bool, &row, true) != null);
        const key_live = std.mem.indexOfScalar(bool, &model[k], true) != null;

        if (op < 60) {
            try testing.expectEqual(key_live or live_keys < cap, sets.hasRoom(key));
            if (sets.insert(key, peer)) {
                model[k][peer] = true;
            } else |_| {
                try testing.expect(!key_live and live_keys == cap);
                refused += 1;
            }
        } else if (op < 85) {
            try testing.expectEqual(model[k][peer], sets.remove(key, peer));
            model[k][peer] = false;
        } else if (op < 90) {
            sets.removePeer(peer);
            for (&model) |*row| row[peer] = false;
        } else if (op < 95) {
            sets.removeKey(key);
            model[k] = @splat(false);
        } else {
            sets.removePeerIf(peer, {}, groupIndexIsEven);
            for (&model, 0..) |*row, i| {
                if (i % 2 == 0) row[peer] = false;
            }
        }

        live_keys = 0;
        for (model, 0..) |row, i| {
            var expected: usize = 0;
            for (row, 0..) |in, p| {
                expected += @intFromBool(in);
                try testing.expectEqual(in, sets.contains(groupOf(i), p));
            }
            live_keys += @intFromBool(expected > 0);
            try testing.expectEqual(expected, sets.count(groupOf(i)));
            try testing.expectEqual(expected > 0, sets.containsKey(groupOf(i)));
        }
        try testing.expectEqual(live_keys, sets.len());
    }
    try testing.expect(refused > 0);
}

fn groupIndexIsEven(_: void, key: *const GroupId) bool {
    return groupIndex(key) % 2 == 0;
}

fn orderDigest(seed: u64) !u64 {
    var map = try PreallocMap(GroupId, u64).init(testing.allocator, 40, seed);
    defer map.deinit(testing.allocator);
    for (0..40) |k| _ = try map.put(groupOf(k), k);
    for (0..40) |k| {
        if (k % 3 == 0) _ = map.remove(groupOf(k));
    }
    var digest: u64 = 0;
    var it = map.iterator();
    while (it.next()) |entry| digest = digest *% 0x100000001b3 +% entry.value.*;
    return digest;
}

test "a table's order is that of what was done to it, whatever its seed" {
    try testing.expectEqual(try orderDigest(11), try orderDigest(11));
    try testing.expectEqual(try orderDigest(11), try orderDigest(12));
    try testing.expect(collections.hash(1, @as(u64, 5)) != collections.hash(2, @as(u64, 5)));
    try testing.expectEqual(collections.tableSeed(9, 3), collections.tableSeed(9, 3));
    try testing.expect(collections.tableSeed(9, 3) != collections.tableSeed(9, 4));
    try testing.expect(collections.tableSeed(9, 3) != collections.tableSeed(8, 3));
}

const Doomed = struct {
    seen: usize = 0,

    fn keep(doomed: *Doomed, key: *const u64, _: *u64) bool {
        doomed.seen += 1;
        return key.* % 3 != 0;
    }
};

test "a sweep in steps misses no entry, whatever is put or removed between the steps" {
    const gpa = testing.allocator;
    const caps = [_]usize{ 1, 3, 12, 96, 384 };
    for (caps, 0..) |cap, round| {
        var map = try PreallocMap(u64, u64).init(gpa, cap, round);
        defer map.deinit(gpa);
        var rng = SplitMix64.init(round + 40);
        const key_space = cap * 4 + 3;
        var laps: usize = 0;
        var doomed: Doomed = .{};
        var doomed_allowed = true;

        for (0..40_000) |step| {
            const k = rng.nextU64() % key_space;
            switch (rng.nextU64() % 8) {
                0, 1, 2 => {
                    // A key the sweep takes is put only before a lap begins.
                    if (k % 3 != 0 or doomed_allowed) _ = map.put(k, step) catch {};
                },
                3, 4 => _ = map.remove(k),
                else => {
                    doomed_allowed = false;
                    var budget: u32 = @intCast(1 + rng.nextU64() % 5);
                    if (!map.sweep(.reclaim, &budget, &doomed, Doomed.keep)) continue;
                    laps += 1;
                    var it = map.iterator();
                    while (it.next()) |entry| try testing.expect(entry.key.* % 3 != 0);
                    doomed_allowed = true;
                },
            }
        }
        try testing.expect(laps > 10);
        try testing.expect(doomed.seen > 0);
    }
}

test "two sweeps of one map keep their own places" {
    var map = try PreallocMap(u64, u64).init(testing.allocator, 64, 3);
    defer map.deinit(testing.allocator);
    for (0..64) |k| _ = try map.put(k, 0);
    const Count = struct {
        fn keep(count: *usize, _: *const u64, _: *u64) bool {
            count.* += 1;
            return true;
        }
    };
    var first: usize = 0;
    var second: usize = 0;
    var budget: u32 = 10;
    try testing.expect(!map.sweep(.reclaim, &budget, &first, Count.keep));
    try testing.expectEqual(@as(u32, 0), budget);
    budget = 1 << 20;
    try testing.expect(map.sweep(.periodic, &budget, &second, Count.keep));
    try testing.expectEqual(@as(usize, 64), second);
    budget = 1 << 20;
    try testing.expect(map.sweep(.reclaim, &budget, &first, Count.keep));
    try testing.expectEqual(@as(usize, 64), first);
    var none: u32 = 0;
    try testing.expect(!map.sweep(.reclaim, &none, &first, Count.keep));
}

test "a set and peer sets sweep in steps" {
    const gpa = testing.allocator;
    var set = try PreallocSet(u64).init(gpa, 16, 1);
    defer set.deinit(gpa);
    for (0..16) |k| _ = try set.insert(k);
    var budget: u32 = 1 << 20;
    try testing.expect(set.sweep(.reclaim, &budget, {}, isOddKey));
    try testing.expectEqual(@as(usize, 8), set.len());

    var sets = try PeerSets(u64).init(gpa, 8, 130, 2);
    defer sets.deinit(gpa);
    for (0..8) |k| {
        try sets.insert(k, 3);
        try sets.insert(k, 129);
        if (k % 2 == 0) try sets.insert(k, 64);
    }
    const Live = struct {
        fn keep(_: void, key: *const u64, row: []u64) bool {
            if (key.* == 7) return false;
            row[0] = 0;
            row[2] = 0;
            return true;
        }
    };
    budget = 1 << 20;
    try testing.expect(sets.sweep(.reclaim, &budget, {}, Live.keep));
    try testing.expectEqual(@as(usize, 4), sets.len());
    try testing.expect(sets.contains(4, 64));
    try testing.expect(!sets.contains(4, 3) and !sets.contains(4, 129));
    try testing.expect(!sets.containsKey(7) and !sets.containsKey(1));
    for (0..4) |k| try sets.insert(100 + k, 1);
    try testing.expectError(error.Full, sets.insert(200, 1));
}

fn isOddKey(_: void, key: *const u64) bool {
    return key.* % 2 == 1;
}

test "a deque keeps what retain accepts, in order, and a vec swaps on removal" {
    var q = try PreallocDeque(u32).init(testing.allocator, 6);
    defer q.deinit(testing.allocator);
    for (0..4) |i| try q.pushBack(@intCast(i));
    _ = q.popFront();
    _ = q.popFront();
    for (4..8) |i| try q.pushBack(@intCast(i));
    q.retain({}, isOddMut);
    try testing.expectEqual(@as(usize, 3), q.len);
    try testing.expectEqual(@as(u32, 3), q.popFront().?);
    try testing.expectEqual(@as(u32, 5), q.popFront().?);
    try testing.expectEqual(@as(u32, 7), q.popFront().?);

    var v = try PreallocVec(u32).init(testing.allocator, 4);
    defer v.deinit(testing.allocator);
    for (0..4) |i| try v.push(@intCast(i));
    try testing.expectEqual(@as(u32, 1), v.swapRemove(1));
    try testing.expectEqualSlices(u32, &.{ 0, 3, 2 }, v.constSlice());
    try testing.expectEqual(@as(u32, 2), v.swapRemove(2));
}

test "a slab keeps its live peers as a bitmask" {
    var slab = try PeerSlab(u8).initFill(testing.allocator, 70, 0);
    defer slab.deinit(testing.allocator);
    try testing.expectEqual(@as(usize, 2), slab.live_words.len);
    try testing.expect(slab.open(3));
    try testing.expect(slab.open(69));
    try testing.expectEqual(@as(u64, 1 << 3), slab.live_words[0]);
    try testing.expectEqual(@as(u64, 1 << 5), slab.live_words[1]);
    _ = slab.close(3);
    try testing.expectEqual(@as(u64, 0), slab.live_words[0]);
}

const KeepAll = struct {
    seen: []u8,

    fn keep(pass: *KeepAll, key: *const u64, _: *u64) bool {
        if (key.* < pass.seen.len) pass.seen[@intCast(key.*)] += 1;
        return true;
    }
};

test "a sweep ends within its bound, whatever is put or removed between its steps" {
    const gpa = testing.allocator;
    const cap: usize = 96;
    var map = try PreallocMap(u64, u64).init(gpa, cap, 77);
    defer map.deinit(gpa);
    // The first half stay for the whole pass; the adversary churns the
    // rest between every step, the keys the sweep is about to see first.
    for (0..cap) |k| _ = try map.put(k, 0);
    var seen: [48]u8 = @splat(0);
    var pass: KeepAll = .{ .seen = &seen };
    var rng = SplitMix64.init(5);
    const bound = cap + cap / 64 + 1;
    var steps: usize = 0;
    while (true) {
        steps += 1;
        try testing.expect(steps <= bound);
        var budget: u32 = 1;
        if (map.sweep(.reclaim, &budget, &pass, KeepAll.keep)) break;
        for (0..16) |_| {
            const k = 48 + rng.nextU64() % 48;
            if (map.remove(k) != null) _ = try map.put(k + 1000 * steps, 0);
            _ = map.remove(48 + rng.nextU64() % 100_000);
            _ = map.put(1_000_000 + rng.nextU64() % 1000, 0) catch {};
        }
    }
    for (seen) |times| try testing.expectEqual(@as(u8, 1), times);
}

test "keys aimed at one run of a table are refused past the probe bound, and slow no lookup past it" {
    const gpa = testing.allocator;
    const seed: u64 = 0x5eed;
    const Map = PreallocMap(u64, u64);
    var map = try Map.init(gpa, 4096, seed);
    defer map.deinit(gpa);
    const limit = collections.max_probe_len;
    try testing.expect(map.mask + 1 > limit);

    // An adversary that knows the seed: every key of one home bucket.
    var aimed: [limit + 8]u64 = undefined;
    var found: usize = 0;
    var candidate: u64 = 0;
    while (found < aimed.len) : (candidate += 1) {
        if (collections.hash(seed, candidate) & map.mask != 17) continue;
        aimed[found] = candidate;
        found += 1;
    }
    for (aimed[0..limit]) |key| _ = try map.put(key, key);
    for (aimed[limit..]) |key| {
        try testing.expect(!map.hasRoom(key));
        try testing.expectError(error.Full, map.put(key, key));
        try testing.expectError(error.Full, map.getOrPut(key, key));
        try testing.expect(map.get(key) == null);
    }
    try testing.expect(!map.isFull());
    try testing.expectEqual(limit, map.longestProbe());
    for (aimed[0..limit]) |key| try testing.expectEqual(key, map.get(key).?.*);

    // A key of another home in the run is refused too, or kept within the
    // bound; every other key is as it was.
    for (0..2000) |other| _ = map.put(1 << 40 | other, 0) catch {};
    try testing.expect(map.longestProbe() <= limit);

    // A place freed is a place again, and the reach of the home goes back.
    try testing.expectEqual(aimed[3], map.remove(aimed[3]).?);
    try testing.expect(map.hasRoom(aimed[limit]));
    _ = try map.put(aimed[limit], 1);
    for (aimed[0 .. limit + 1]) |key| _ = map.remove(key);
    for (0..2000) |other| _ = map.remove(1 << 40 | other);
    try testing.expect(map.isEmpty());
    try testing.expectEqual(@as(usize, 1), map.longestProbe());
}

test "a small table is never refused a key while it has a slot" {
    const gpa = testing.allocator;
    for (0..50) |seed| {
        var map = try PreallocMap(u8, void).init(gpa, 60, seed);
        defer map.deinit(gpa);
        try testing.expect(map.mask + 1 <= collections.max_probe_len);
        for (0..60) |k| _ = try map.put(@intCast(k), {});
        try testing.expect(map.isFull());
    }
}

test "a swept bag shows each item once a pass, whatever is pushed or removed between its steps" {
    const gpa = testing.allocator;
    const Bag = collections.SweptVec(u32);
    const Seen = struct {
        counts: [4096]u8 = @splat(0),

        fn keep(seen: *@This(), item: *u32) bool {
            seen.counts[item.*] += 1;
            return item.* % 5 != 0;
        }
    };
    var bag = try Bag.init(gpa, 64);
    defer bag.deinit(gpa);
    var rng = SplitMix64.init(9);
    var next_item: u32 = 0;
    for (0..40) |_| {
        // What the pass begins with, and what stays to its end.
        while (bag.len < 40) : (next_item += 1) try bag.push(next_item);
        var began: [64]u32 = undefined;
        const at_start = bag.len;
        @memcpy(began[0..at_start], bag.constSlice());
        var seen: Seen = .{};
        var steps: usize = 0;
        while (true) {
            steps += 1;
            try testing.expect(steps <= at_start + 1);
            var budget: u32 = 1;
            if (bag.sweep(&budget, &seen, Seen.keep)) break;
            for (0..3) |_| {
                if (bag.len > 0 and rng.nextU64() % 2 == 0) {
                    const gone = bag.remove(@intCast(rng.nextU64() % bag.len));
                    if (std.mem.indexOfScalar(u32, began[0..at_start], gone)) |i| began[i] = std.math.maxInt(u32);
                }
                if (!bag.isFull()) {
                    try bag.push(next_item);
                    next_item += 1;
                }
            }
        }
        for (began[0..at_start]) |item| {
            if (item == std.math.maxInt(u32)) continue;
            try testing.expectEqual(@as(u8, 1), seen.counts[item]);
            const held = std.mem.indexOfScalar(u32, bag.constSlice(), item) != null;
            try testing.expectEqual(item % 5 != 0, held);
        }
        for (seen.counts) |times| try testing.expect(times <= 1);
        while (bag.len > 20) _ = bag.remove(0);
        if (next_item > 3500) break;
    }
}

test "a deque is swept where it stands, to where it reached when the pass began" {
    const gpa = testing.allocator;
    var deque = try PreallocDeque(?u32).init(gpa, 8);
    defer deque.deinit(gpa);
    const Strike = struct {
        fn odd(visits: *usize, item: *?u32) void {
            visits.* += 1;
            if (item.*) |value| {
                if (value % 2 == 1) item.* = null;
            }
        }
    };
    for (0..6) |i| try deque.pushBack(@intCast(i));
    var sweep: collections.DequeSweep = .{};
    var visits: usize = 0;
    var budget: u32 = 2;
    try testing.expect(!sweep.step(&deque, &budget, &visits, Strike.odd));
    // Popped and pushed between the steps: no item moves, the ones that
    // came since are the next pass's, and the ones gone are passed over.
    for (0..3) |_| _ = deque.popFront();
    for (6..11) |i| try deque.pushBack(@intCast(i));
    budget = 100;
    try testing.expect(sweep.step(&deque, &budget, &visits, Strike.odd));
    try testing.expectEqual(@as(usize, 5), visits);
    try testing.expectEqual(@as(u32, 97), budget);
    const expected = [_]?u32{ null, 4, null, 6, 7, 8, 9, 10 };
    for (expected, 0..) |want, i| try testing.expectEqual(want, deque.get(i).?.*);
    budget = 100;
    try testing.expect(sweep.step(&deque, &budget, &visits, Strike.odd));
    try testing.expectEqual(@as(?u32, null), deque.get(4).?.*);
}

test "a peer id is retired when its generations run out" {
    const gpa = testing.allocator;
    var slab = try PeerSlab(u8).initFill(gpa, 2, 0);
    defer slab.deinit(gpa);
    slab.generation[1] = std.math.maxInt(u32) - 1;
    try testing.expect(slab.open(1) and !slab.retired(1));
    const last = slab.stamp(1);
    try testing.expectEqual(@as(u32, std.math.maxInt(u32)), last.generation());
    try testing.expectEqual(@as(?types.PeerId, 1), slab.resolve(last));
    _ = slab.close(1);
    // No generation is left to tell another connection from that one.
    try testing.expect(slab.retired(1) and !slab.open(1));
    try testing.expect(slab.resolve(last) == null);
    try testing.expect(slab.open(0) and !slab.retired(0));
}
