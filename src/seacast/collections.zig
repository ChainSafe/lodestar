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
pub const Pass = enum(u2) { reclaim, periodic, prompt };
const sweep_count: usize = 3;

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
        /// The items taken off the front since `init`: an item's place in
        /// the count of all that were pushed is `popped` and its index.
        popped: u64 = 0,

        const Self = @This();

        pub const Item = T;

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
            self.popped += self.len;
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
            self.popped += 1;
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

/// The place of a pass over a `PreallocDeque` that is pushed at the back
/// and popped at the front and no other way, so that no item moves. A pass
/// shows each item that waited when it began, a unit of the budget each,
/// and ends within that many units whatever is pushed or popped between its
/// steps.
pub const DequeSweep = struct {
    next: u64 = 0,
    end: u64 = 0,
    running: bool = false,

    /// `visit` may change the item in place. `true` once the pass is done.
    pub fn step(
        self: *DequeSweep,
        deque: anytype,
        budget: *u32,
        context: anytype,
        comptime visit: fn (@TypeOf(context), *@TypeOf(deque.*).Item) void,
    ) bool {
        if (!self.running) {
            self.running = true;
            self.next = deque.popped;
            self.end = deque.popped + deque.len;
        }
        assert(self.end <= deque.popped + deque.len);
        self.next = @max(self.next, deque.popped);
        while (self.next < self.end) : (self.next += 1) {
            if (budget.* == 0) return false;
            budget.* -= 1;
            visit(context, deque.getMut(@intCast(self.next - deque.popped)).?);
        }
        self.running = false;
        return true;
    }
};

/// A bag of a capacity fixed at `init`, in no order, that is cleared in
/// steps. A pass of `sweep` shows each item that was held when it began and
/// is held still, once, a unit of the budget each, and ends within that
/// many units whatever is pushed or removed between its steps.
pub fn SweptVec(comptime T: type) type {
    return struct {
        buf: []T,
        len: usize = 0,
        /// The items before `seen` were shown by the pass in progress; the
        /// `todo` after them are those it has still to show; the rest came
        /// since it began.
        seen: usize = 0,
        todo: usize = 0,
        running: bool = false,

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

        /// Takes out the item at `index`, which must be below `len`. Others
        /// take its place, each staying on its side of the pass.
        pub fn remove(self: *Self, index: usize) T {
            assert(index < self.len and self.seen + self.todo <= self.len);
            const item = self.buf[index];
            var hole = index;
            if (index < self.seen) {
                self.seen -= 1;
                self.buf[index] = self.buf[self.seen];
                self.buf[self.seen] = self.buf[self.seen + self.todo];
                hole = self.seen + self.todo;
            } else if (index < self.seen + self.todo) {
                self.todo -= 1;
                self.buf[index] = self.buf[self.seen + self.todo];
                hole = self.seen + self.todo;
            }
            self.len -= 1;
            self.buf[hole] = self.buf[self.len];
            return item;
        }

        /// Keeps the items `keep` accepts, in steps. `true` once the pass
        /// is done; the next call starts another. `keep` must not touch the
        /// bag.
        pub fn sweep(
            self: *Self,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *T) bool,
        ) bool {
            if (!self.running) {
                self.running = true;
                self.seen = 0;
                self.todo = self.len;
            }
            while (self.todo > 0) {
                if (budget.* == 0) return false;
                budget.* -= 1;
                if (keep(context, &self.buf[self.seen])) {
                    self.seen += 1;
                    self.todo -= 1;
                } else {
                    _ = self.remove(self.seen);
                }
            }
            self.running = false;
            self.seen = 0;
            return true;
        }
    };
}

/// The furthest from its home bucket a key is kept, and so the most buckets
/// a lookup, an insertion or a removal reads.
pub const max_probe_len: usize = 128;

/// A map of a capacity fixed at `init`. The entries are in slots that never
/// move; a table of buckets, at most half full, finds a key's slot by linear
/// probing from its home bucket.
///
/// Every operation reads `max_probe_len` buckets at most, whatever the keys
/// (rule R9): a key is kept no further than that from its home, each home
/// knows how far its keys reach, and a removal moves nothing. A new key is
/// refused with `error.Full` when the map is full or, in a table of more
/// buckets than `max_probe_len`, when the run from its home has no bucket
/// free: with a secret seed that takes a run no honest load makes, so
/// `hasRoom` of the key, not `isFull`, tells whether `put` will take it.
///
/// Iteration and `sweep` go in slot order: the order of the operations
/// alone, whatever the seed.
pub fn PreallocMap(comptime K: type, comptime V: type) type {
    return struct {
        cap: usize,
        count: usize = 0,
        mask: usize,
        seed: u64,
        cursors: [sweep_count]usize = @splat(0),
        /// By bucket: the slot of its entry, and how far that entry is from
        /// its home.
        index: []u32,
        dist: []u8,
        /// By home bucket: the furthest any entry of that home is from it.
        reach: []u8,
        slots: []Slot,
        live: []bool,
        bucket_of: []u32,
        /// The free slots, the next to take last.
        free: []u32,

        const Self = @This();
        const no_slot = std.math.maxInt(u32);

        pub const Key = K;
        pub const Value = V;
        pub const Slot = struct { key: K, value: V };

        comptime {
            assert(max_probe_len <= 256);
        }

        fn probeLen(self: *const Self) usize {
            return @min(self.mask + 1, max_probe_len);
        }

        pub fn init(allocator: Allocator, cap: usize, seed: u64) Allocator.Error!Self {
            if (cap >= no_slot) return error.OutOfMemory;
            const wanted = std.math.mul(usize, @max(cap, 1), 2) catch return error.OutOfMemory;
            const buckets = std.math.ceilPowerOfTwo(usize, wanted) catch return error.OutOfMemory;
            const index = try allocator.alloc(u32, buckets);
            errdefer allocator.free(index);
            const dist = try allocator.alloc(u8, buckets);
            errdefer allocator.free(dist);
            const reach = try allocator.alloc(u8, buckets);
            errdefer allocator.free(reach);
            const slots = try allocator.alloc(Slot, cap);
            errdefer allocator.free(slots);
            const live = try allocator.alloc(bool, cap);
            errdefer allocator.free(live);
            const bucket_of = try allocator.alloc(u32, cap);
            errdefer allocator.free(bucket_of);
            const free = try allocator.alloc(u32, cap);
            var self: Self = .{
                .cap = cap,
                .mask = buckets - 1,
                .seed = seed,
                .index = index,
                .dist = dist,
                .reach = reach,
                .slots = slots,
                .live = live,
                .bucket_of = bucket_of,
                .free = free,
            };
            self.clear();
            return self;
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.free);
            allocator.free(self.bucket_of);
            allocator.free(self.live);
            allocator.free(self.slots);
            allocator.free(self.reach);
            allocator.free(self.dist);
            allocator.free(self.index);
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
            @memset(self.index, no_slot);
            @memset(self.dist, 0);
            @memset(self.reach, 0);
            @memset(self.live, false);
            for (self.free, 0..) |*slot, i| slot.* = @intCast(self.cap - 1 - i);
            self.count = 0;
            self.cursors = @splat(0);
        }

        fn home(self: *const Self, key: K) usize {
            return @as(usize, @truncate(hash(self.seed, key))) & self.mask;
        }

        /// The slot of `key`.
        fn find(self: *const Self, key: K) ?u32 {
            assert(self.count <= self.cap);
            const from = self.home(key);
            const far: usize = self.reach[from];
            assert(far < self.probeLen());
            for (0..far + 1) |d| {
                const bucket = (from + d) & self.mask;
                const slot = self.index[bucket];
                // Of this home only: an entry of another is at another
                // distance from its own.
                if (slot == no_slot or self.dist[bucket] != d) continue;
                if (deepEql(self.slots[slot].key, key)) return slot;
            }
            return null;
        }

        /// How far from `from` the first free bucket is, within reach.
        fn vacancy(self: *const Self, from: usize) ?usize {
            for (0..self.probeLen()) |d| {
                if (self.index[(from + d) & self.mask] == no_slot) return d;
            }
            return null;
        }

        fn add(self: *Self, key: K, value: V) Error!u32 {
            const slot = try self.addKey(key);
            self.slots[slot].value = value;
            return slot;
        }

        /// A slot for `key`, which the map does not hold, its value not
        /// yet written.
        fn addKey(self: *Self, key: K) Error!u32 {
            if (self.count >= self.cap) return error.Full;
            const from = self.home(key);
            const d = self.vacancy(from) orelse return error.Full;
            const bucket = (from + d) & self.mask;
            const slot = self.free[self.cap - self.count - 1];
            assert(!self.live[slot]);
            self.count += 1;
            self.index[bucket] = slot;
            self.dist[bucket] = @intCast(d);
            self.reach[from] = @max(self.reach[from], @as(u8, @intCast(d)));
            self.slots[slot].key = key;
            self.live[slot] = true;
            self.bucket_of[slot] = @intCast(bucket);
            return slot;
        }

        fn removeSlot(self: *Self, slot: u32) void {
            assert(self.live[slot] and self.count > 0);
            const bucket: usize = self.bucket_of[slot];
            assert(self.index[bucket] == slot);
            const d: usize = self.dist[bucket];
            const from = (bucket -% d) & self.mask;
            self.index[bucket] = no_slot;
            self.live[slot] = false;
            self.free[self.cap - self.count] = slot;
            self.count -= 1;
            if (d < self.reach[from]) return;
            // The home's furthest entry went: its reach is the next one's.
            var far = d;
            while (far > 0) : (far -= 1) {
                const at = (from + far) & self.mask;
                if (self.index[at] != no_slot and self.dist[at] == far) break;
            }
            self.reach[from] = @intCast(far);
        }

        /// The most buckets a lookup reads now: one more than the furthest
        /// any key is from its home.
        pub fn longestProbe(self: *const Self) usize {
            return @as(usize, std.mem.max(u8, self.reach)) + 1;
        }

        pub fn containsKey(self: *const Self, key: K) bool {
            return self.find(key) != null;
        }

        /// The slot of `key`: its own while the key is in the map.
        pub fn slotOf(self: *const Self, key: K) ?u32 {
            return self.find(key);
        }

        /// The entry in `slot`, which holds one.
        pub fn atSlot(self: *Self, slot: u32) *Slot {
            assert(self.live[slot]);
            return &self.slots[slot];
        }

        pub fn removeAt(self: *Self, slot: u32) void {
            self.removeSlot(slot);
        }

        pub fn get(self: *const Self, key: K) ?*const V {
            const slot = self.find(key) orelse return null;
            return &self.slots[slot].value;
        }

        pub fn getMut(self: *Self, key: K) ?*V {
            const slot = self.find(key) orelse return null;
            return &self.slots[slot].value;
        }

        /// Whether `put` of `key` would be taken.
        pub fn hasRoom(self: *const Self, key: K) bool {
            if (self.find(key) != null) return true;
            return self.count < self.cap and self.vacancy(self.home(key)) != null;
        }

        /// Returns the value `key` had.
        pub fn put(self: *Self, key: K, value: V) Error!?V {
            if (self.find(key)) |slot| {
                const previous = self.slots[slot].value;
                self.slots[slot].value = value;
                return previous;
            }
            _ = try self.add(key, value);
            return null;
        }

        /// The value of `key`, which is `default` if it had none.
        pub fn getOrPut(self: *Self, key: K, default: V) Error!*V {
            const slot = self.find(key) orelse try self.add(key, default);
            return &self.slots[slot].value;
        }

        /// The value of `key`, with whether it is new: one that is new is
        /// not written yet, and the caller writes it where it is. For a
        /// value too large to pass.
        pub fn getOrAdd(self: *Self, key: K) Error!struct { value: *V, fresh: bool } {
            if (self.find(key)) |slot| return .{ .value = &self.slots[slot].value, .fresh = false };
            const slot = try self.addKey(key);
            return .{ .value = &self.slots[slot].value, .fresh = true };
        }

        pub fn remove(self: *Self, key: K) ?V {
            const slot = self.find(key) orelse return null;
            const value = self.slots[slot].value;
            self.removeSlot(slot);
            return value;
        }

        /// Keeps the entries `keep` accepts. `keep` sees each entry once and
        /// must not touch the map.
        pub fn retain(
            self: *Self,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K, *V) bool,
        ) void {
            for (0..self.cap) |at| {
                if (!self.live[at]) continue;
                const slot = &self.slots[at];
                if (!keep(context, &slot.key, &slot.value)) self.removeSlot(@intCast(at));
            }
        }

        /// `retain` in steps: takes up pass `which` where it stopped and
        /// goes on while `budget` lasts, an entry or 64 free slots a unit.
        /// `true` once the pass has seen every slot; the next call starts
        /// another.
        ///
        /// A pass ends within `capacity + capacity / 64 + 1` units,
        /// whatever is put or removed between its steps: its place only
        /// goes forward, and no entry changes slot. An entry that was in
        /// the map when the pass began and is still in it is seen once; one
        /// put since may be seen or not. `keep` must not touch the map.
        pub fn sweep(
            self: *Self,
            which: Pass,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), *const K, *V) bool,
        ) bool {
            const cursor = &self.cursors[@intFromEnum(which)];
            assert(cursor.* <= self.cap);
            while (cursor.* < self.cap) {
                if (budget.* == 0) return false;
                const at = cursor.*;
                if (!self.live[at]) {
                    const reach_end = @min(self.cap, at +| @as(usize, budget.*) *| 64);
                    const next = std.mem.indexOfScalarPos(bool, self.live[0..reach_end], at, true) orelse reach_end;
                    assert(next > at);
                    charge(budget, 1 + (next - at) / 64);
                    cursor.* = next;
                    continue;
                }
                budget.* -= 1;
                cursor.* = at + 1;
                const slot = &self.slots[at];
                if (!keep(context, &slot.key, &slot.value)) self.removeSlot(@intCast(at));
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
            return std.mem.indexOfScalarPos(bool, self.live, from, true);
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

        /// Whether `peer`'s id has had every connection its generations
        /// can tell apart, `maxInt(u32)` of them: it is opened no more, so
        /// that no stamp is ever given out twice.
        pub fn retired(self: *const Self, peer: PeerId) bool {
            const i = self.indexOf(peer);
            return !self.live[i] and self.generation[i] == std.math.maxInt(u32);
        }

        /// Opens `peer`'s slot. `false` if it was open, or is retired.
        pub fn open(self: *Self, peer: PeerId) bool {
            const i = self.indexOf(peer);
            if (self.live[i] or self.generation[i] == std.math.maxInt(u32)) return false;
            self.live[i] = true;
            self.live_words[i / 64] |= @as(u64, 1) << @intCast(i % 64);
            self.generation[i] += 1;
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
            return self.rows.containsKey(key) or (self.free_len > 0 and self.rows.hasRoom(key));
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
