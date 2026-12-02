//! The buffers the SEACAST node holds (`seacast.host` "Buffers"): one slab,
//! allocated once, cut into slots of three sizes.
//!
//! - `frame`: one decompressed chunk frame of a chunk no longer than the unit a
//!   publisher cuts a body at (`standard_frame_bytes`): every frame of a plain
//!   group cut at the unit, and of a coded group whose segmented bytes are no
//!   longer than its body.
//! - `large`: one frame of any length a `Chunk` has: a coded group's whose
//!   compression grew its body, and another publisher's with longer segments.
//! - `body`: one whole object.
//!
//! A frame that fits the `frame` class takes a `large` slot when no `frame`
//! slot is free, so the two classes together hold what either alone would.
//!
//! A `Buffer` is a handle by value. The node copies it, compares it by value
//! and never reads it; the codec reads it through `bytes`. A handle names one
//! acquisition of one slot: the slot's generation changes when it is freed, so
//! a handle used after its release fails an assertion in safe builds, as does a
//! second release.
//!
//! A pin keeps a slot's bytes in place while work off the node's calls reads
//! them. A slot released while pinned is freed by its last unpin. The thread
//! that reads a pinned slot reads its bytes and, of its header, the generation
//! and the length, which nothing writes while a pin is held; the pins and the
//! state are the owner's alone.

const std = @import("std");
const seacast = @import("seacast");

const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const payload = seacast.eth.payload;
const segment = seacast.codec.segment;

pub const Class = enum(u8) { frame, large, body };
const class_count = @typeInfo(Class).@"enum".fields.len;

/// The longest frame of a chunk of `segment.unit` bytes: the fixed part, the deepest
/// proof and the chunk.
pub const standard_frame_bytes: u32 = payload.chunk_fixed + 32 * seacast.codec.merkle.max_proof_depth + segment.unit;
pub const large_frame_bytes: u32 = payload.max_frame_bytes;

comptime {
    assert(standard_frame_bytes == 16_967 and standard_frame_bytes < large_frame_bytes);
}

const State = enum(u8) { free, held, released };

const Header = extern struct {
    generation: u32,
    next: u32,
    len: u32,
    pins: u16,
    state: State,
    class: Class,
};

const header_bytes: usize = @sizeOf(Header);
const slot_align: usize = 64;
const none: u32 = std.math.maxInt(u32);

comptime {
    assert(header_bytes == 16);
    assert(@alignOf(Header) <= header_bytes and slot_align % header_bytes == 0);
}

pub const Buffer = struct {
    base: [*]u8,
    length: u32,
    generation: u32,

    pub fn len(self: *const Buffer) usize {
        return self.length;
    }

    /// May be called for a pinned slot from another thread than the pool's owner: a
    /// freed slot has another generation, so the state, which the owner writes when it
    /// releases a pinned slot, is not read here.
    pub fn bytes(self: *const Buffer) []const u8 {
        const header = headerOf(self.base);
        assert(header.generation == self.generation);
        assert(self.length == header.len);
        return self.base[0..self.length];
    }
};

fn headerOf(base: [*]u8) *Header {
    return @ptrCast(@alignCast(base - header_bytes));
}

pub const Config = struct {
    frame_slots: u32,
    large_slots: u32,
    body_slots: u32,
    body_bytes: u32,

    pub fn validate(self: *const Config) error{InvalidLimits}!void {
        for ([_]u32{ self.frame_slots, self.large_slots, self.body_slots }) |slots| {
            if (slots == 0 or slots >= none) return error.InvalidLimits;
        }
        if (self.body_bytes == 0) return error.InvalidLimits;
        _ = slabBytes(self) catch return error.InvalidLimits;
    }

    fn stride(capacity: u32) usize {
        return std.mem.alignForward(usize, header_bytes + @as(usize, capacity), slot_align);
    }

    fn capacities(self: *const Config) [class_count]u32 {
        return .{ standard_frame_bytes, large_frame_bytes, self.body_bytes };
    }

    fn counts(self: *const Config) [class_count]u32 {
        return .{ self.frame_slots, self.large_slots, self.body_slots };
    }

    /// The bytes `init` allocates, exactly.
    pub fn slabBytes(self: *const Config) error{Overflow}!usize {
        var total: usize = 0;
        for (self.capacities(), self.counts()) |capacity, count| {
            total = try std.math.add(usize, total, try std.math.mul(usize, count, stride(capacity)));
        }
        return total;
    }
};

pub const Accounting = struct {
    /// Slots of the `frame` and the `large` class together.
    frames_free: u32 = 0,
    frames_held: u32 = 0,
    /// Of `frames_held`, the `large` slots.
    large_held: u32 = 0,
    bodies_free: u32 = 0,
    bodies_held: u32 = 0,
    pinned: u32 = 0,
    released_pinned: u32 = 0,

    pub fn held(self: *const Accounting) u32 {
        return self.frames_held + self.bodies_held;
    }
};

const Slots = struct {
    start: usize,
    stride: usize,
    capacity: u32,
    count: u32,
    free_head: u32 = none,
    free_count: u32 = 0,
};

pub const FramePool = struct {
    slab: []align(slot_align) u8,
    classes: [class_count]Slots,

    pub fn init(allocator: Allocator, config: Config) (Allocator.Error || error{InvalidLimits})!FramePool {
        try config.validate();
        const total = config.slabBytes() catch unreachable;
        const slab = try allocator.alignedAlloc(u8, .fromByteUnits(slot_align), total);
        var self: FramePool = .{ .slab = slab, .classes = undefined };
        var start: usize = 0;
        for (&self.classes, config.capacities(), config.counts(), 0..) |*slots, capacity_of, count, class| {
            slots.* = .{ .start = start, .stride = Config.stride(capacity_of), .capacity = capacity_of, .count = count };
            start += slots.stride * count;
            for (0..slots.count) |position| {
                const index: u32 = @intCast(slots.count - 1 - position);
                self.headerAt(slots, index).* = .{ .generation = 1, .next = slots.free_head, .len = 0, .pins = 0, .state = .free, .class = @enumFromInt(class) };
                slots.free_head = index;
            }
            slots.free_count = slots.count;
        }
        assert(start == slab.len);
        return self;
    }

    pub fn deinit(self: *FramePool, allocator: Allocator) void {
        allocator.free(self.slab);
        self.* = undefined;
    }

    fn baseAt(self: *const FramePool, slots: *const Slots, index: u32) [*]u8 {
        assert(index < slots.count);
        return self.slab[slots.start + slots.stride * index + header_bytes ..].ptr;
    }

    fn headerAt(self: *const FramePool, slots: *const Slots, index: u32) *Header {
        return headerOf(self.baseAt(slots, index));
    }

    fn indexOf(self: *const FramePool, slots: *const Slots, base: [*]u8) u32 {
        const offset = @intFromPtr(base) - header_bytes - @intFromPtr(self.slab.ptr) - slots.start;
        assert(offset % slots.stride == 0 and offset / slots.stride < slots.count);
        return @intCast(offset / slots.stride);
    }

    /// The live header of a handle this pool gave: asserts the handle is not
    /// stale.
    fn live(self: *const FramePool, buffer: *const Buffer) *Header {
        const address = @intFromPtr(buffer.base);
        assert(address >= @intFromPtr(self.slab.ptr) + header_bytes and address < @intFromPtr(self.slab.ptr) + self.slab.len);
        const header = headerOf(buffer.base);
        assert(header.state != .free and header.generation == buffer.generation);
        assert(header.len == buffer.length);
        return header;
    }

    /// Whether `buffer` names a slot this pool holds for it still: false once
    /// it was released and no pin keeps it.
    pub fn isLive(self: *const FramePool, buffer: *const Buffer) bool {
        const address = @intFromPtr(buffer.base);
        if (address < @intFromPtr(self.slab.ptr) + header_bytes or address >= @intFromPtr(self.slab.ptr) + self.slab.len) return false;
        const header = headerOf(buffer.base);
        return header.state != .free and header.generation == buffer.generation;
    }

    pub fn capacity(self: *const FramePool, class: Class) u32 {
        return self.classes[@intFromEnum(class)].capacity;
    }

    pub fn slotCount(self: *const FramePool, class: Class) u32 {
        return self.classes[@intFromEnum(class)].count;
    }

    pub fn freeCount(self: *const FramePool, class: Class) u32 {
        return self.classes[@intFromEnum(class)].free_count;
    }

    /// A slot of `class` holding `length` bytes, to be written through
    /// `writable`. Null: none is free, or `length` is over the class's slot.
    pub fn acquire(self: *FramePool, class: Class, length: usize) ?Buffer {
        const slots = &self.classes[@intFromEnum(class)];
        if (length > slots.capacity) return null;
        const index = slots.free_head;
        if (index == none) {
            assert(slots.free_count == 0);
            return null;
        }
        const header = self.headerAt(slots, index);
        assert(header.state == .free and header.pins == 0 and header.class == class);
        slots.free_head = header.next;
        slots.free_count -= 1;
        header.next = none;
        header.len = @intCast(length);
        header.state = .held;
        return .{ .base = self.baseAt(slots, index), .length = header.len, .generation = header.generation };
    }

    /// A slot for a frame of `length` bytes: of the `frame` class where it fits and one
    /// is free, else of the `large` class.
    pub fn acquireFrame(self: *FramePool, length: usize) ?Buffer {
        if (length <= standard_frame_bytes) {
            if (self.acquire(.frame, length)) |buffer| return buffer;
        }
        return self.acquire(.large, length);
    }

    /// Every slot, of every class.
    pub fn slotTotal(self: *const FramePool) usize {
        var total: usize = 0;
        for (&self.classes) |*slots| total += slots.count;
        return total;
    }

    pub fn freeTotal(self: *const FramePool) usize {
        var total: usize = 0;
        for (&self.classes) |*slots| total += slots.free_count;
        return total;
    }

    pub fn writable(self: *FramePool, buffer: *const Buffer) []u8 {
        const header = self.live(buffer);
        assert(header.state == .held and header.pins == 0);
        return buffer.base[0..buffer.length];
    }

    pub fn pin(self: *FramePool, buffer: *const Buffer) void {
        const header = self.live(buffer);
        assert(header.state == .held);
        header.pins += 1;
    }

    pub fn unpin(self: *FramePool, buffer: *const Buffer) void {
        const header = self.live(buffer);
        assert(header.pins > 0);
        header.pins -= 1;
        if (header.pins == 0 and header.state == .released) self.free(header, buffer.base);
    }

    /// Gives the slot back. Once for each `acquire`.
    pub fn release(self: *FramePool, buffer: Buffer) void {
        const header = self.live(&buffer);
        assert(header.state == .held);
        if (header.pins > 0) {
            header.state = .released;
            return;
        }
        self.free(header, buffer.base);
    }

    fn free(self: *FramePool, header: *Header, base: [*]u8) void {
        assert(header.state != .free and header.pins == 0);
        const slots = &self.classes[@intFromEnum(header.class)];
        const index = self.indexOf(slots, base);
        header.generation +%= 1;
        header.state = .free;
        header.len = 0;
        header.next = slots.free_head;
        slots.free_head = index;
        slots.free_count += 1;
        assert(slots.free_count <= slots.count);
    }

    /// Counts every slot by its state and proves the free lists hold exactly
    /// the free slots. Walks the whole pool: for tests.
    pub fn accounting(self: *const FramePool) Accounting {
        var result: Accounting = .{};
        for (&self.classes, 0..) |*slots, class| {
            var free_slots: u32 = 0;
            var held_slots: u32 = 0;
            for (0..slots.count) |position| {
                const header = self.headerAt(slots, @intCast(position));
                assert(header.class == @as(Class, @enumFromInt(class)));
                switch (header.state) {
                    .free => {
                        assert(header.pins == 0);
                        free_slots += 1;
                    },
                    .held, .released => {
                        held_slots += 1;
                        result.pinned += @intFromBool(header.pins > 0);
                        result.released_pinned += @intFromBool(header.state == .released);
                        assert(header.state == .held or header.pins > 0);
                    },
                }
            }
            var listed: u32 = 0;
            var next = slots.free_head;
            for (0..slots.count) |_| {
                if (next == none) break;
                assert(self.headerAt(slots, next).state == .free);
                next = self.headerAt(slots, next).next;
                listed += 1;
            }
            assert(next == none and listed == free_slots and free_slots == slots.free_count);
            assert(free_slots + held_slots == slots.count);
            switch (@as(Class, @enumFromInt(class))) {
                .frame, .large => {
                    result.frames_free += free_slots;
                    result.frames_held += held_slots;
                    if (class == @intFromEnum(Class.large)) result.large_held = held_slots;
                },
                .body => {
                    result.bodies_free = free_slots;
                    result.bodies_held = held_slots;
                },
            }
        }
        return result;
    }
};

comptime {
    seacast.host.assertBuffer(Buffer);
}

test {
    _ = @import("frame_pool_test.zig");
}
