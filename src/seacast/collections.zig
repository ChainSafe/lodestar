const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const types = @import("types.zig");
const GenerationPeerId = types.GenerationPeerId;
const PeerId = types.PeerId;

pub const max_inline_peers: usize = 64;
pub const max_inline_offers: usize = 16;
pub const max_inline_colours: usize = 64;
pub const max_entry_control: usize = 16;
pub const max_joined_types: usize = 256;
pub const max_projected: usize = 4;
pub const max_chunks: usize = 256;

pub const Error = error{Full};

/// Field-wise equality that honours a type's own
/// `eql(*const T, *const T) bool`, so that a container with unused storage
/// (`InlineVec`) compares by its contents.
pub fn deepEql(a: anytype, b: @TypeOf(a)) bool {
    const T = @TypeOf(a);
    switch (@typeInfo(T)) {
        .@"struct" => |info| {
            if (@hasDecl(T, "eql")) return T.eql(&a, &b);
            inline for (info.fields) |field| {
                if (!deepEql(@field(a, field.name), @field(b, field.name))) return false;
            }
            return true;
        },
        .optional => {
            if (a == null or b == null) return (a == null) == (b == null);
            return deepEql(a.?, b.?);
        },
        .array => {
            for (a, b) |x, y| {
                if (!deepEql(x, y)) return false;
            }
            return true;
        },
        .@"union" => |info| {
            const Tag = info.tag_type orelse @compileError("eql of an untagged union");
            if (@as(Tag, a) != @as(Tag, b)) return false;
            switch (a) {
                inline else => |payload, tag| return deepEql(payload, @field(b, @tagName(tag))),
            }
        },
        else => return std.meta.eql(a, b),
    }
}

/// The same for every run with the same `seed`: no address. A peer chooses
/// the bytes of group keys and chunk ids, so a table's seed is the node's
/// secret: without it a probe run cannot be aimed.
pub fn hash(seed: u64, key: anytype) u64 {
    var hasher = std.hash.Wyhash.init(seed);
    std.hash.autoHash(&hasher, key);
    return hasher.final();
}

/// The seed of table `table` of a node whose secret is `secret`.
pub fn tableSeed(secret: u64, table: u64) u64 {
    var hasher = std.hash.Wyhash.init(secret);
    hasher.update(std.mem.asBytes(&std.mem.nativeToLittle(u64, table)));
    return hasher.final();
}

/// The passes over a table that stop and resume, each with its own place.
pub const Pass = enum(u1) { reclaim, periodic };
const sweep_count: usize = 2;

pub fn charge(budget: *u32, cost: usize) void {
    budget.* -|= std.math.cast(u32, cost) orelse std.math.maxInt(u32);
}

/// A fixed-capacity list held in place.
pub fn InlineVec(comptime T: type, comptime cap: usize) type {
    return struct {
        len: usize = 0,
        data: [cap]T = undefined,

        const Self = @This();
        pub const capacity: usize = cap;

        pub fn singleton(item: T) Self {
            var v: Self = .{};
            v.data[0] = item;
            v.len = 1;
            return v;
        }

        /// Takes the first `capacity` items of a longer slice.
        pub fn fromSlice(items: []const T) Self {
            var v: Self = .{};
            const n = @min(items.len, cap);
            @memcpy(v.data[0..n], items[0..n]);
            v.len = n;
            return v;
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.len == 0;
        }

        pub fn isFull(self: *const Self) bool {
            return self.len >= cap;
        }

        pub fn clear(self: *Self) void {
            self.len = 0;
        }

        pub fn slice(self: *Self) []T {
            return self.data[0..self.len];
        }

        pub fn constSlice(self: *const Self) []const T {
            return self.data[0..self.len];
        }

        pub fn push(self: *Self, item: T) Error!void {
            if (self.len >= cap) return error.Full;
            self.data[self.len] = item;
            self.len += 1;
        }

        /// Appends the items that fit.
        pub fn extendFromSlice(self: *Self, items: []const T) void {
            const n = @min(items.len, cap - self.len);
            @memcpy(self.data[self.len..][0..n], items[0..n]);
            self.len += n;
        }

        /// `index` must be below `len`.
        pub fn remove(self: *Self, index: usize) T {
            assert(index < self.len);
            const item = self.data[index];
            std.mem.copyForwards(T, self.data[index .. self.len - 1], self.data[index + 1 .. self.len]);
            self.len -= 1;
            return item;
        }

        pub fn truncate(self: *Self, new_len: usize) void {
            if (new_len < self.len) self.len = new_len;
        }

        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const T) bool,
        ) void {
            var write: usize = 0;
            for (0..self.len) |read| {
                if (keep(context, &self.data[read])) {
                    self.data[write] = self.data[read];
                    write += 1;
                }
            }
            self.len = write;
        }

        pub fn position(self: *const Self, item: T) ?usize {
            for (self.constSlice(), 0..) |x, i| {
                if (deepEql(x, item)) return i;
            }
            return null;
        }

        pub fn contains(self: *const Self, item: T) bool {
            return self.position(item) != null;
        }

        /// `true` if added, `false` if it was there.
        pub fn insertUnique(self: *Self, item: T) Error!bool {
            if (self.contains(item)) return false;
            try self.push(item);
            return true;
        }

        pub fn removeItem(self: *Self, item: T) bool {
            const at = self.position(item) orelse return false;
            _ = self.remove(at);
            return true;
        }

        pub fn eql(self: *const Self, other: *const Self) bool {
            if (self.len != other.len) return false;
            for (self.constSlice(), other.constSlice()) |x, y| {
                if (!deepEql(x, y)) return false;
            }
            return true;
        }
    };
}

/// A list of a capacity fixed at `init`.
pub fn PreallocVec(comptime T: type) type {
    return struct {
        buf: []T,
        len: usize = 0,

        const Self = @This();

        pub fn init(allocator: Allocator, cap: usize) Allocator.Error!Self {
            return .{ .buf = try allocator.alloc(T, cap) };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.buf);
            self.* = undefined;
        }

        pub fn capacity(self: *const Self) usize {
            return self.buf.len;
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.len == 0;
        }

        pub fn isFull(self: *const Self) bool {
            return self.len >= self.buf.len;
        }

        pub fn clear(self: *Self) void {
            self.len = 0;
        }

        pub fn slice(self: *Self) []T {
            return self.buf[0..self.len];
        }

        pub fn constSlice(self: *const Self) []const T {
            return self.buf[0..self.len];
        }

        pub fn push(self: *Self, item: T) Error!void {
            if (self.len >= self.buf.len) return error.Full;
            self.buf[self.len] = item;
            self.len += 1;
        }

        /// `index` must be below `len`.
        pub fn remove(self: *Self, index: usize) T {
            assert(index < self.len);
            const item = self.buf[index];
            std.mem.copyForwards(T, self.buf[index .. self.len - 1], self.buf[index + 1 .. self.len]);
            self.len -= 1;
            return item;
        }

        /// `index` must be below `len`. The last item takes its place.
        pub fn swapRemove(self: *Self, index: usize) T {
            assert(index < self.len);
            const item = self.buf[index];
            self.len -= 1;
            self.buf[index] = self.buf[self.len];
            return item;
        }

        pub fn truncate(self: *Self, new_len: usize) void {
            if (new_len < self.len) self.len = new_len;
        }

        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *T) bool,
        ) void {
            var write: usize = 0;
            for (0..self.len) |read| {
                if (keep(context, &self.buf[read])) {
                    if (write != read) self.buf[write] = self.buf[read];
                    write += 1;
                }
            }
            self.len = write;
        }

        pub fn contains(self: *const Self, item: T) bool {
            for (self.constSlice()) |x| {
                if (deepEql(x, item)) return true;
            }
            return false;
        }
    };
}

/// A FIFO ring of a capacity fixed at `init`.
pub fn PreallocDeque(comptime T: type) type {
    return struct {
        slots: []T,
        head: usize = 0,
        len: usize = 0,

        const Self = @This();

        pub fn init(allocator: Allocator, cap: usize) Allocator.Error!Self {
            return .{ .slots = try allocator.alloc(T, cap) };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.slots);
            self.* = undefined;
        }

        pub fn capacity(self: *const Self) usize {
            return self.slots.len;
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.len == 0;
        }

        pub fn isFull(self: *const Self) bool {
            return self.len >= self.slots.len;
        }

        pub fn clear(self: *Self) void {
            self.head = 0;
            self.len = 0;
        }

        fn physical(self: *const Self, index: usize) usize {
            assert(index < self.slots.len);
            const at = self.head + index;
            return if (at >= self.slots.len) at - self.slots.len else at;
        }

        pub fn pushBack(self: *Self, item: T) Error!void {
            if (self.len >= self.slots.len) return error.Full;
            self.slots[self.physical(self.len)] = item;
            self.len += 1;
        }

        pub fn popFront(self: *Self) ?T {
            if (self.len == 0) return null;
            const item = self.slots[self.head];
            self.head = if (self.head + 1 == self.slots.len) 0 else self.head + 1;
            self.len -= 1;
            return item;
        }

        pub fn front(self: *const Self) ?*const T {
            return self.get(0);
        }

        pub fn get(self: *const Self, index: usize) ?*const T {
            if (index >= self.len) return null;
            return &self.slots[self.physical(index)];
        }

        pub fn getMut(self: *Self, index: usize) ?*T {
            if (index >= self.len) return null;
            return &self.slots[self.physical(index)];
        }

        /// Takes out the item at `index`, keeping the order of the rest.
        pub fn remove(self: *Self, index: usize) ?T {
            if (index >= self.len) return null;
            const removed = self.slots[self.physical(index)];
            for (index..self.len - 1) |i| {
                self.slots[self.physical(i)] = self.slots[self.physical(i + 1)];
            }
            self.len -= 1;
            return removed;
        }

        /// Keeps the items `keep` accepts, in order.
        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *T) bool,
        ) void {
            var write: usize = 0;
            for (0..self.len) |read| {
                const from = self.physical(read);
                if (!keep(context, &self.slots[from])) continue;
                if (write != read) self.slots[self.physical(write)] = self.slots[from];
                write += 1;
            }
            self.len = write;
        }

        pub fn position(self: *const Self, item: T) ?usize {
            for (0..self.len) |i| {
                if (deepEql(self.slots[self.physical(i)], item)) return i;
            }
            return null;
        }

        pub fn contains(self: *const Self, item: T) bool {
            return self.position(item) != null;
        }

        pub fn iterator(self: *const Self) Iterator {
            return .{ .deque = self };
        }

        pub const Iterator = struct {
            deque: *const Self,
            index: usize = 0,

            pub fn next(it: *Iterator) ?*const T {
                const item = it.deque.get(it.index) orelse return null;
                it.index += 1;
                return item;
            }
        };
    };
}

/// A map of a capacity fixed at `init`: open addressing with linear probing
/// and backward-shift removal, so there are no tombstones and a probe is
/// bounded by the bucket count. A full map refuses a new key with
/// `error.Full`: what a peer sends decides how many keys are asked for, so
/// running out is a limit reached, not a broken invariant.
///
/// Iteration is in bucket order: no key order, but the same for the same
/// sequence of operations.
pub fn PreallocMap(comptime K: type, comptime V: type) type {
    return struct {
        cap: usize,
        count: usize = 0,
        mask: usize,
        seed: u64,
        cursors: [sweep_count]usize = @splat(0),
        occupied: []bool,
        slots: []Slot,

        const Self = @This();

        pub const Key = K;
        pub const Value = V;
        pub const Slot = struct { key: K, value: V };

        pub fn init(allocator: Allocator, cap: usize, seed: u64) Allocator.Error!Self {
            // At most three quarters full, and always one bucket empty.
            const wanted = std.math.add(usize, cap, cap / 3 + 1) catch return error.OutOfMemory;
            const buckets = std.math.ceilPowerOfTwo(usize, wanted) catch return error.OutOfMemory;
            const occupied = try allocator.alloc(bool, buckets);
            errdefer allocator.free(occupied);
            const slots = try allocator.alloc(Slot, buckets);
            @memset(occupied, false);
            return .{ .cap = cap, .mask = buckets - 1, .seed = seed, .occupied = occupied, .slots = slots };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.slots);
            allocator.free(self.occupied);
            self.* = undefined;
        }

        pub fn len(self: *const Self) usize {
            return self.count;
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.count == 0;
        }

        pub fn capacity(self: *const Self) usize {
            return self.cap;
        }

        pub fn isFull(self: *const Self) bool {
            return self.count >= self.cap;
        }

        pub fn clear(self: *Self) void {
            @memset(self.occupied, false);
            self.count = 0;
            self.cursors = @splat(0);
        }

        fn home(self: *const Self, key: K) usize {
            return @as(usize, @truncate(hash(self.seed, key))) & self.mask;
        }

        const Probe = struct { index: usize, found: bool };

        /// The bucket of `key`, or the empty one its probe ends at.
        fn probe(self: *const Self, key: K) Probe {
            assert(self.count <= self.cap and self.cap <= self.mask);
            var index = self.home(key);
            for (0..self.mask + 1) |_| {
                if (!self.occupied[index]) return .{ .index = index, .found = false };
                if (deepEql(self.slots[index].key, key)) return .{ .index = index, .found = true };
                index = (index + 1) & self.mask;
            }
            unreachable;
        }

        pub fn containsKey(self: *const Self, key: K) bool {
            return self.probe(key).found;
        }

        pub fn get(self: *const Self, key: K) ?*const V {
            const at = self.probe(key);
            return if (at.found) &self.slots[at.index].value else null;
        }

        pub fn getMut(self: *Self, key: K) ?*V {
            const at = self.probe(key);
            return if (at.found) &self.slots[at.index].value else null;
        }

        /// Whether `put` of `key` would be taken.
        pub fn hasRoom(self: *const Self, key: K) bool {
            return !self.isFull() or self.containsKey(key);
        }

        /// Returns the value `key` had.
        pub fn put(self: *Self, key: K, value: V) Error!?V {
            const at = self.probe(key);
            if (at.found) {
                const previous = self.slots[at.index].value;
                self.slots[at.index].value = value;
                return previous;
            }
            if (self.isFull()) return error.Full;
            self.occupied[at.index] = true;
            self.slots[at.index] = .{ .key = key, .value = value };
            self.count += 1;
            return null;
        }

        /// The value of `key`, which is `default` if it had none.
        pub fn getOrPut(self: *Self, key: K, default: V) Error!*V {
            const at = self.probe(key);
            if (!at.found) {
                if (self.isFull()) return error.Full;
                self.occupied[at.index] = true;
                self.slots[at.index] = .{ .key = key, .value = default };
                self.count += 1;
            }
            return &self.slots[at.index].value;
        }

        pub fn remove(self: *Self, key: K) ?V {
            const at = self.probe(key);
            if (!at.found) return null;
            const value = self.slots[at.index].value;
            self.removeAt(at.index);
            return value;
        }

        fn removeAt(self: *Self, index: usize) void {
            var hole = index;
            var next = index;
            for (0..self.mask + 1) |_| {
                next = (next + 1) & self.mask;
                if (!self.occupied[next]) break;
                const wants = self.home(self.slots[next].key);
                // An entry moves back only if the hole is on its probe path.
                if (((next -% wants) & self.mask) < ((next -% hole) & self.mask)) continue;
                self.slots[hole] = self.slots[next];
                // An entry a sweep has not seen must not move behind it.
                for (&self.cursors) |*cursor| {
                    if (hole < cursor.* and cursor.* <= next) cursor.* = hole;
                }
                hole = next;
            } else unreachable;
            self.occupied[hole] = false;
            self.count -= 1;
        }

        /// Keeps the entries `keep` accepts. `keep` sees each entry once and
        /// must not touch the map.
        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K, *V) bool,
        ) void {
            if (self.count == 0) return;
            // From just past an empty bucket no run of entries wraps, so a
            // removal only ever shifts entries not yet seen.
            const start = (std.mem.indexOfScalar(bool, self.occupied, false).? + 1) & self.mask;
            var seen: usize = 0;
            var offset: usize = 0;
            const total = self.count;
            while (offset <= self.mask and seen < total) {
                const index = (start + offset) & self.mask;
                if (!self.occupied[index]) {
                    offset += 1;
                    continue;
                }
                seen += 1;
                const slot = &self.slots[index];
                if (keep(context, &slot.key, &slot.value)) {
                    offset += 1;
                } else {
                    self.removeAt(index);
                }
            }
            assert(seen == total);
        }

        /// `retain` in steps: takes up pass `which` where it stopped and
        /// goes on while `budget` lasts, an entry or 64 empty buckets a
        /// unit. `true` once the pass has seen every entry; the next call
        /// starts another.
        ///
        /// An entry that was in the map when the pass began and is still in
        /// it is seen at least once, whatever is put or removed between the
        /// steps; one may be seen twice, so `keep` is idempotent. `keep`
        /// must not touch the map.
        pub fn sweep(
            self: *Self,
            which: Pass,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K, *V) bool,
        ) bool {
            const cursor = &self.cursors[@intFromEnum(which)];
            assert(cursor.* <= self.mask + 1);
            while (cursor.* <= self.mask) {
                if (budget.* == 0) return false;
                const index = cursor.*;
                if (!self.occupied[index]) {
                    const reach = @min(self.mask + 1, index +| @as(usize, budget.*) *| 64);
                    const next = std.mem.indexOfScalarPos(bool, self.occupied[0..reach], index, true) orelse reach;
                    charge(budget, 1 + (next - index) / 64);
                    cursor.* = next;
                    continue;
                }
                budget.* -= 1;
                const slot = &self.slots[index];
                if (keep(context, &slot.key, &slot.value)) {
                    cursor.* = index + 1;
                } else {
                    self.removeAt(index);
                    assert(cursor.* == index);
                }
            }
            cursor.* = 0;
            return true;
        }

        pub fn iterator(self: *const Self) Iterator {
            return .{ .map = self };
        }

        pub fn iteratorMut(self: *Self) IteratorMut {
            return .{ .map = self };
        }

        pub const Entry = struct { key: *const K, value: *const V };
        pub const EntryMut = struct { key: *const K, value: *V };

        fn nextOccupied(self: *const Self, from: usize) ?usize {
            return std.mem.indexOfScalarPos(bool, self.occupied, from, true);
        }

        pub const Iterator = struct {
            map: *const Self,
            index: usize = 0,

            pub fn next(it: *Iterator) ?Entry {
                const at = it.map.nextOccupied(it.index) orelse return null;
                it.index = at + 1;
                return .{ .key = &it.map.slots[at].key, .value = &it.map.slots[at].value };
            }
        };

        /// The map must not gain or lose a key while it is iterated.
        pub const IteratorMut = struct {
            map: *Self,
            index: usize = 0,

            pub fn next(it: *IteratorMut) ?EntryMut {
                const at = it.map.nextOccupied(it.index) orelse return null;
                it.index = at + 1;
                return .{ .key = &it.map.slots[at].key, .value = &it.map.slots[at].value };
            }
        };
    };
}

/// A set of a capacity fixed at `init`: as `PreallocMap`.
pub fn PreallocSet(comptime T: type) type {
    return struct {
        map: Map,

        const Self = @This();
        const Map = PreallocMap(T, void);

        pub const Key = T;

        pub fn init(allocator: Allocator, cap: usize, seed: u64) Allocator.Error!Self {
            return .{ .map = try Map.init(allocator, cap, seed) };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            self.map.deinit(allocator);
            self.* = undefined;
        }

        pub fn len(self: *const Self) usize {
            return self.map.len();
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.map.isEmpty();
        }

        pub fn capacity(self: *const Self) usize {
            return self.map.capacity();
        }

        pub fn isFull(self: *const Self) bool {
            return self.map.isFull();
        }

        pub fn clear(self: *Self) void {
            self.map.clear();
        }

        pub fn contains(self: *const Self, item: T) bool {
            return self.map.containsKey(item);
        }

        pub fn hasRoom(self: *const Self, item: T) bool {
            return self.map.hasRoom(item);
        }

        /// `true` if added, `false` if it was there.
        pub fn insert(self: *Self, item: T) Error!bool {
            return (try self.map.put(item, {})) == null;
        }

        pub fn remove(self: *Self, item: T) bool {
            return self.map.remove(item) != null;
        }

        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const T) bool,
        ) void {
            const Adapter = struct {
                fn call(ctx: @TypeOf(context), item: *const T, _: *void) bool {
                    return keep(ctx, item);
                }
            };
            self.map.retain(context, Adapter.call);
        }

        /// As `PreallocMap.sweep`.
        pub fn sweep(
            self: *Self,
            which: Pass,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const T) bool,
        ) bool {
            const Adapter = struct {
                fn call(ctx: @TypeOf(context), item: *const T, _: *void) bool {
                    return keep(ctx, item);
                }
            };
            return self.map.sweep(which, budget, context, Adapter.call);
        }

        pub fn iterator(self: *const Self) Iterator {
            return .{ .inner = self.map.iterator() };
        }

        pub const Iterator = struct {
            inner: Map.Iterator,

            pub fn next(it: *Iterator) ?*const T {
                const entry = it.inner.next() orelse return null;
                return entry.key;
            }
        };
    };
}

/// One record a connection, indexed by `PeerId`. Every slot exists from
/// `init`; a closed slot stays for the next connection with its id.
///
/// The host keeps every `PeerId` below the capacity: a method taking one
/// asserts it.
pub fn PeerSlab(comptime T: type) type {
    return struct {
        slots: []T,
        live: []bool,
        /// `live` as a bitmask, a bit a peer: what a row of `PeerSets` is
        /// masked with.
        live_words: []u64,
        generation: []u32,

        const Self = @This();

        /// The slots are undefined: the caller sets each one of `slots`.
        pub fn init(allocator: Allocator, max_peers: usize) Allocator.Error!Self {
            const slots = try allocator.alloc(T, max_peers);
            errdefer allocator.free(slots);
            const live = try allocator.alloc(bool, max_peers);
            errdefer allocator.free(live);
            const live_words = try allocator.alloc(u64, peerWords(max_peers));
            errdefer allocator.free(live_words);
            const generation = try allocator.alloc(u32, max_peers);
            @memset(live, false);
            @memset(live_words, 0);
            @memset(generation, 0);
            return .{ .slots = slots, .live = live, .live_words = live_words, .generation = generation };
        }

        pub fn initFill(allocator: Allocator, max_peers: usize, slot: T) Allocator.Error!Self {
            const self = try init(allocator, max_peers);
            @memset(self.slots, slot);
            return self;
        }

        /// Frees the slab, not what its slots own.
        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.generation);
            allocator.free(self.live_words);
            allocator.free(self.live);
            allocator.free(self.slots);
            self.* = undefined;
        }

        pub fn capacity(self: *const Self) usize {
            return self.slots.len;
        }

        fn indexOf(self: *const Self, peer: PeerId) usize {
            assert(peer < self.slots.len);
            return @intCast(peer);
        }

        pub fn contains(self: *const Self, peer: PeerId) bool {
            return self.live[self.indexOf(peer)];
        }

        pub fn get(self: *const Self, peer: PeerId) ?*const T {
            const i = self.indexOf(peer);
            return if (self.live[i]) &self.slots[i] else null;
        }

        pub fn getMut(self: *Self, peer: PeerId) ?*T {
            const i = self.indexOf(peer);
            return if (self.live[i]) &self.slots[i] else null;
        }

        /// Opens `peer`'s slot. `false` if it was open.
        pub fn open(self: *Self, peer: PeerId) bool {
            const i = self.indexOf(peer);
            if (self.live[i]) return false;
            self.live[i] = true;
            self.live_words[i / 64] |= @as(u64, 1) << @intCast(i % 64);
            self.generation[i] +%= 1;
            return true;
        }

        pub fn stamp(self: *const Self, peer: PeerId) GenerationPeerId {
            return .init(peer, self.generation[self.indexOf(peer)]);
        }

        /// The peer of `id`, if the connection `id` was stamped for is open.
        /// Total: an id may come back from outside the node.
        pub fn resolve(self: *const Self, id: GenerationPeerId) ?PeerId {
            const peer = id.peerId();
            if (peer >= self.slots.len) return null;
            const i: usize = @intCast(peer);
            return if (self.live[i] and self.generation[i] == id.generation()) peer else null;
        }

        /// Closes `peer`'s slot and returns it, for the caller to reset.
        pub fn close(self: *Self, peer: PeerId) ?*T {
            const i = self.indexOf(peer);
            if (!self.live[i]) return null;
            self.live[i] = false;
            self.live_words[i / 64] &= ~(@as(u64, 1) << @intCast(i % 64));
            return &self.slots[i];
        }

        /// The open slots, in peer id order.
        pub fn iterator(self: *Self) Iterator {
            return .{ .slab = self };
        }

        pub const Entry = struct { peer: PeerId, slot: *T };

        pub const Iterator = struct {
            slab: *Self,
            index: usize = 0,

            pub fn next(it: *Iterator) ?Entry {
                const at = std.mem.indexOfScalarPos(bool, it.slab.live, it.index, true) orelse return null;
                it.index = at + 1;
                return .{ .peer = at, .slot = &it.slab.slots[at] };
            }
        };
    };
}

/// Words of a bitmask of `max_peers` bits, at least one.
pub fn peerWords(max_peers: usize) usize {
    return @max(1, std.math.divCeil(usize, max_peers, 64) catch unreachable);
}

/// The peers of word `w` of a bitmask row, in peer id order.
pub const WordBits = struct {
    w: usize,
    left: u64,

    pub fn next(self: *WordBits) ?PeerId {
        if (self.left == 0) return null;
        const bit: u64 = @ctz(self.left);
        self.left &= self.left - 1;
        return @as(u64, self.w) * 64 + bit;
    }
};

pub fn wordBits(w: usize, word: u64) WordBits {
    return .{ .w = w, .left = word };
}

/// The peers of a bitmask row, in peer id order.
pub const PeerBits = struct {
    row: []const u64,
    w: usize = 0,
    left: u64 = 0,
    started: bool = false,

    pub fn next(self: *PeerBits) ?PeerId {
        if (!self.started) {
            self.started = true;
            if (self.row.len == 0) return null;
            self.left = self.row[0];
        }
        while (self.left == 0) {
            if (self.w + 1 >= self.row.len) return null;
            self.w += 1;
            self.left = self.row[self.w];
        }
        const bit: u64 = @ctz(self.left);
        self.left &= self.left - 1;
        return @as(u64, self.w) * 64 + bit;
    }
};

pub fn peerBits(row: []const u64) PeerBits {
    return .{ .row = row };
}

/// Sets of peers by key: a bitmask of `max_peers` bits a key, all in one
/// block. A key holds a row while its set is not empty. With no row free a
/// new key is refused with `error.Full`.
///
/// The host keeps every `PeerId` below `max_peers`: a method taking one
/// asserts it.
pub fn PeerSets(comptime K: type) type {
    return struct {
        rows: Rows,
        words: []u64,
        free: []u32,
        free_len: usize,
        row_width: usize,
        max_peers: usize,

        const Self = @This();
        const Rows = PreallocMap(K, u32);

        pub const Key = K;

        pub fn init(
            allocator: Allocator,
            key_count: usize,
            max_peers: usize,
            seed: u64,
        ) Allocator.Error!Self {
            if (key_count > std.math.maxInt(u32)) return error.OutOfMemory;
            const row_width = peerWords(max_peers);
            const word_count = std.math.mul(usize, key_count, row_width) catch return error.OutOfMemory;
            var rows = try Rows.init(allocator, key_count, seed);
            errdefer rows.deinit(allocator);
            const words = try allocator.alloc(u64, word_count);
            errdefer allocator.free(words);
            const free = try allocator.alloc(u32, key_count);
            @memset(words, 0);
            for (free, 0..) |*free_row, i| free_row.* = @intCast(key_count - 1 - i);
            return .{
                .rows = rows,
                .words = words,
                .free = free,
                .free_len = key_count,
                .row_width = row_width,
                .max_peers = max_peers,
            };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.free);
            allocator.free(self.words);
            self.rows.deinit(allocator);
            self.* = undefined;
        }

        /// Words a row.
        pub fn width(self: *const Self) usize {
            return self.row_width;
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.rows.isEmpty();
        }

        /// The keys with a set.
        pub fn len(self: *const Self) usize {
            return self.rows.len();
        }

        pub fn containsKey(self: *const Self, key: K) bool {
            return self.rows.containsKey(key);
        }

        /// Whether `insert` would take a peer under `key`.
        pub fn hasRoom(self: *const Self, key: K) bool {
            return self.rows.containsKey(key) or self.free_len > 0;
        }

        pub fn keys(self: *const Self) KeyIterator {
            return .{ .inner = self.rows.iterator() };
        }

        pub const KeyIterator = struct {
            inner: Rows.Iterator,

            pub fn next(it: *KeyIterator) ?*const K {
                const entry = it.inner.next() orelse return null;
                return entry.key;
            }
        };

        fn rowWords(self: *const Self, row_index: u32) []u64 {
            return self.words[@as(usize, row_index) * self.row_width ..][0..self.row_width];
        }

        fn release(self: *Self, row_index: u32) void {
            assert(self.free_len < self.free.len);
            self.free[self.free_len] = row_index;
            self.free_len += 1;
        }

        fn wordOf(self: *const Self, peer: PeerId) usize {
            assert(peer < self.max_peers);
            return @intCast(peer / 64);
        }

        fn bitOf(peer: PeerId) u64 {
            return @as(u64, 1) << @intCast(peer % 64);
        }

        /// Drops the set of `key`.
        pub fn removeKey(self: *Self, key: K) void {
            const row_index = self.rows.remove(key) orelse return;
            @memset(self.rowWords(row_index), 0);
            self.release(row_index);
        }

        pub fn row(self: *const Self, key: K) ?[]const u64 {
            const row_index = self.rows.get(key) orelse return null;
            return self.rowWords(row_index.*);
        }

        pub fn contains(self: *const Self, key: K, peer: PeerId) bool {
            const w = self.wordOf(peer);
            const words = self.row(key) orelse return false;
            return words[w] & bitOf(peer) != 0;
        }

        /// Word `w` of the set of `key`. `w` must be below `width`.
        pub fn word(self: *const Self, key: K, w: usize) u64 {
            assert(w < self.row_width);
            const words = self.row(key) orelse return 0;
            return words[w];
        }

        /// The peers of `key`, in peer id order.
        pub fn iterator(self: *const Self, key: K) PeerBits {
            return peerBits(self.row(key) orelse &.{});
        }

        pub fn count(self: *const Self, key: K) usize {
            const words = self.row(key) orelse return 0;
            var total: usize = 0;
            for (words) |w| total += @popCount(w);
            return total;
        }

        pub fn insert(self: *Self, key: K, peer: PeerId) Error!void {
            const w = self.wordOf(peer);
            const row_index = if (self.rows.get(key)) |held| held.* else taken: {
                if (self.free_len == 0) return error.Full;
                const fresh = self.free[self.free_len - 1];
                _ = try self.rows.put(key, fresh);
                self.free_len -= 1;
                break :taken fresh;
            };
            self.rowWords(row_index)[w] |= bitOf(peer);
        }

        /// Takes `peer` out of the set of `key`. Returns whether it was in it.
        pub fn remove(self: *Self, key: K, peer: PeerId) bool {
            const w = self.wordOf(peer);
            const row_index = (self.rows.get(key) orelse return false).*;
            const words = self.rowWords(row_index);
            const was = words[w] & bitOf(peer) != 0;
            words[w] &= ~bitOf(peer);
            if (was and std.mem.allEqual(u64, words, 0)) {
                _ = self.rows.remove(key);
                self.release(row_index);
            }
            return was;
        }

        /// Takes `peer` out of every set.
        pub fn removePeer(self: *Self, peer: PeerId) void {
            const All = struct {
                fn of(_: void, _: *const K) bool {
                    return true;
                }
            };
            self.removePeerIf(peer, {}, All.of);
        }

        /// Takes `peer` out of the sets of the keys `of` accepts.
        pub fn removePeerIf(
            self: *Self,
            peer: PeerId,
            context: anytype,
            comptime of: fn (@TypeOf(context), *const K) bool,
        ) void {
            const Sweep = struct {
                sets: *Self,
                w: usize,
                bit: u64,
                context: @TypeOf(context),

                fn keep(pass: *@This(), key: *const K, row_index: *u32) bool {
                    if (!of(pass.context, key)) return true;
                    const words = pass.sets.rowWords(row_index.*);
                    words[pass.w] &= ~pass.bit;
                    if (!std.mem.allEqual(u64, words, 0)) return true;
                    pass.sets.release(row_index.*);
                    return false;
                }
            };
            var pass: Sweep = .{ .sets = self, .w = self.wordOf(peer), .bit = bitOf(peer), .context = context };
            self.rows.retain(&pass, Sweep.keep);
        }

        /// As `PreallocMap.sweep`, over the sets: `keep` may clear bits of a
        /// set's `row`. A set it refuses, or leaves empty, goes.
        pub fn sweep(
            self: *Self,
            which: Pass,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K, []u64) bool,
        ) bool {
            const Step = struct {
                sets: *Self,
                context: @TypeOf(context),

                fn keepRow(step: *@This(), key: *const K, row_index: *u32) bool {
                    const words = step.sets.rowWords(row_index.*);
                    if (keep(step.context, key, words) and !std.mem.allEqual(u64, words, 0)) return true;
                    @memset(words, 0);
                    step.sets.release(row_index.*);
                    return false;
                }
            };
            var step: Step = .{ .sets = self, .context = context };
            return self.rows.sweep(which, budget, &step, Step.keepRow);
        }

        /// Keeps the sets of the keys `keep` accepts.
        pub fn retainKeys(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K) bool,
        ) void {
            const Sweep = struct {
                sets: *Self,
                context: @TypeOf(context),

                fn keepRow(pass: *@This(), key: *const K, row_index: *u32) bool {
                    if (keep(pass.context, key)) return true;
                    @memset(pass.sets.rowWords(row_index.*), 0);
                    pass.sets.release(row_index.*);
                    return false;
                }
            };
            var pass: Sweep = .{ .sets = self, .context = context };
            self.rows.retain(&pass, Sweep.keepRow);
        }
    };
}

test {
    _ = @import("collections_test.zig");
}
