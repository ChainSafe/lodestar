//! The buffers the SEACAST node holds (`seacast.host` "Buffers"): one slab,
//! allocated once, cut into frame slots of one decompressed chunk frame each
//! and a few body slots of one whole object each.
//!
//! A `Buffer` is a handle by value. The node copies it, compares it by value
//! and never reads it; the codec reads it through `bytes`. A handle names one
//! acquisition of one slot: the slot's generation changes when it is freed, so
//! a handle used after its release fails an assertion in safe builds, as does a
//! second release.
//!
//! A pin keeps a slot's bytes in place while work off the node's calls reads
//! them. A slot released while pinned is freed by its last unpin.

const std = @import("std");
const seacast = @import("seacast");

const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const payload = seacast.eth.payload;

pub const Class = enum(u8) { frame, body };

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

    pub fn bytes(self: *const Buffer) []const u8 {
        const header = headerOf(self.base);
        assert(header.state != .free and header.generation == self.generation);
        assert(self.length == header.len);
        return self.base[0..self.length];
    }
};

fn headerOf(base: [*]u8) *Header {
    return @ptrCast(@alignCast(base - header_bytes));
}

pub const Config = struct {
    frame_slots: u32,
    frame_bytes: u32 = payload.max_frame_bytes,
    body_slots: u32,
    body_bytes: u32,

    pub fn validate(self: *const Config) error{InvalidLimits}!void {
        if (self.frame_slots == 0 or self.frame_slots >= none or self.body_slots == 0 or self.body_slots >= none) return error.InvalidLimits;
        if (self.frame_bytes < payload.max_frame_bytes or self.body_bytes == 0) return error.InvalidLimits;
        _ = slabBytes(self) catch return error.InvalidLimits;
    }

    fn stride(capacity: u32) usize {
        return std.mem.alignForward(usize, header_bytes + @as(usize, capacity), slot_align);
    }

    /// The bytes `init` allocates, exactly.
    pub fn slabBytes(self: *const Config) error{Overflow}!usize {
        const frames = try std.math.mul(usize, self.frame_slots, stride(self.frame_bytes));
        const bodies = try std.math.mul(usize, self.body_slots, stride(self.body_bytes));
        return std.math.add(usize, frames, bodies);
    }
};

pub const Accounting = struct {
    frames_free: u32 = 0,
    frames_held: u32 = 0,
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
    classes: [2]Slots,

    pub fn init(allocator: Allocator, config: Config) (Allocator.Error || error{InvalidLimits})!FramePool {
        try config.validate();
        const total = config.slabBytes() catch unreachable;
        const slab = try allocator.alignedAlloc(u8, .fromByteUnits(slot_align), total);
        const frame_stride = Config.stride(config.frame_bytes);
        var self: FramePool = .{ .slab = slab, .classes = .{
            .{ .start = 0, .stride = frame_stride, .capacity = config.frame_bytes, .count = config.frame_slots },
            .{ .start = frame_stride * config.frame_slots, .stride = Config.stride(config.body_bytes), .capacity = config.body_bytes, .count = config.body_slots },
        } };
        for (&self.classes, 0..) |*slots, class| {
            for (0..slots.count) |position| {
                const index: u32 = @intCast(slots.count - 1 - position);
                self.headerAt(slots, index).* = .{ .generation = 1, .next = slots.free_head, .len = 0, .pins = 0, .state = .free, .class = @enumFromInt(class) };
                slots.free_head = index;
            }
            slots.free_count = slots.count;
        }
        assert(self.classes[1].start + self.classes[1].stride * self.classes[1].count == slab.len);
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

    /// A frame slot of `length` bytes.
    pub fn acquireFrame(self: *FramePool, length: usize) ?Buffer {
        return self.acquire(.frame, length);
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
            if (class == 0) {
                result.frames_free = free_slots;
                result.frames_held = held_slots;
            } else {
                result.bodies_free = free_slots;
                result.bodies_held = held_slots;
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
