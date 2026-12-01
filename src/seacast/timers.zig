//! The node's timers (rule R2): a fixed number of slots and a binary heap of
//! them by deadline. A timer armed at the same deadline as another fires
//! after it.
//!
//! Some slots are reserved: `armReserved` takes one of them and `arm` none,
//! so that a timer the node cannot do without, as its heartbeat's, has its
//! slot whatever else is armed.
//!
//! A slot's generation and the sequence of armings are 64 bits wide and are
//! not let wrap: at an arming a nanosecond they last five centuries.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const types = @import("types.zig");
const Timestamp = types.Timestamp;

pub const Error = error{Full};

/// Names one arming of one slot. A token whose timer has fired or been
/// cancelled matches no timer again, though its slot is armed anew.
pub const Token = struct {
    slot: u32,
    generation: u64,

    pub fn eql(self: Token, other: Token) bool {
        return self.slot == other.slot and self.generation == other.generation;
    }
};

pub fn Timers(comptime Event: type) type {
    return struct {
        slots: []Slot,
        heap: []u32,
        free: []u32,
        live: usize = 0,
        /// Of `live`, the timers in reserved slots, and how many there may
        /// be.
        reserved_live: usize = 0,
        reserved: usize,
        sequence: u64 = 0,

        const Self = @This();
        const not_armed = std.math.maxInt(u32);

        const Slot = struct {
            deadline: Timestamp,
            sequence: u64,
            generation: u64,
            heap_index: u32,
            reserved: bool,
            event: Event,
        };

        pub const Fired = struct {
            token: Token,
            deadline: Timestamp,
            event: Event,
        };

        /// `cap` timers for `arm`, and `reserved` more for `armReserved`.
        pub fn init(allocator: Allocator, general: usize, reserved: usize) Allocator.Error!Self {
            const cap = std.math.add(usize, general, reserved) catch return error.OutOfMemory;
            if (cap >= not_armed) return error.OutOfMemory;
            const slots = try allocator.alloc(Slot, cap);
            errdefer allocator.free(slots);
            const heap = try allocator.alloc(u32, cap);
            errdefer allocator.free(heap);
            const free = try allocator.alloc(u32, cap);
            for (slots) |*slot| slot.* = .{
                .deadline = 0,
                .sequence = 0,
                .generation = 0,
                .heap_index = not_armed,
                .reserved = false,
                .event = undefined,
            };
            for (free, 0..) |*free_slot, i| free_slot.* = @intCast(cap - 1 - i);
            return .{ .slots = slots, .heap = heap, .free = free, .reserved = reserved };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            allocator.free(self.free);
            allocator.free(self.heap);
            allocator.free(self.slots);
            self.* = undefined;
        }

        /// The timers `arm` may hold at one time.
        pub fn capacity(self: *const Self) usize {
            return self.slots.len - self.reserved;
        }

        /// The timers `arm` holds.
        pub fn len(self: *const Self) usize {
            return self.live - self.reserved_live;
        }

        /// Whether `arm` would refuse.
        pub fn isFull(self: *const Self) bool {
            return self.len() >= self.capacity();
        }

        fn before(self: *const Self, a: u32, b: u32) bool {
            const x = &self.slots[a];
            const y = &self.slots[b];
            if (x.deadline != y.deadline) return x.deadline < y.deadline;
            return x.sequence < y.sequence;
        }

        fn place(self: *Self, heap_index: usize, slot: u32) void {
            self.heap[heap_index] = slot;
            self.slots[slot].heap_index = @intCast(heap_index);
        }

        fn siftUp(self: *Self, start: usize) void {
            var at = start;
            const slot = self.heap[at];
            while (at > 0) {
                const parent = (at - 1) / 2;
                if (!self.before(slot, self.heap[parent])) break;
                self.place(at, self.heap[parent]);
                at = parent;
            }
            self.place(at, slot);
        }

        fn siftDown(self: *Self, start: usize) void {
            var at = start;
            const slot = self.heap[at];
            while (2 * at + 1 < self.live) {
                var child = 2 * at + 1;
                if (child + 1 < self.live and self.before(self.heap[child + 1], self.heap[child])) child += 1;
                if (!self.before(self.heap[child], slot)) break;
                self.place(at, self.heap[child]);
                at = child;
            }
            self.place(at, slot);
        }

        pub fn arm(self: *Self, deadline: Timestamp, event: Event) Error!Token {
            if (self.isFull()) return error.Full;
            return self.take(deadline, event, false);
        }

        /// Arms a timer in a reserved slot. The caller holds no more of
        /// them than were reserved.
        pub fn armReserved(self: *Self, deadline: Timestamp, event: Event) Token {
            assert(self.reserved_live < self.reserved);
            self.reserved_live += 1;
            return self.take(deadline, event, true);
        }

        fn take(self: *Self, deadline: Timestamp, event: Event, reserved: bool) Token {
            assert(self.live < self.slots.len and self.reserved_live <= self.reserved);
            const index = self.free[self.freeCount() - 1];
            const slot = &self.slots[index];
            assert(slot.heap_index == not_armed);
            slot.deadline = deadline;
            slot.sequence = self.sequence;
            slot.reserved = reserved;
            slot.event = event;
            self.sequence += 1;
            self.live += 1;
            self.heap[self.live - 1] = index;
            self.siftUp(self.live - 1);
            return .{ .slot = index, .generation = slot.generation };
        }

        fn freeCount(self: *const Self) usize {
            return self.slots.len - self.live;
        }

        /// The armed slot of `token`. Total: a token may be stale or made up.
        fn armed(self: *const Self, token: Token) ?*Slot {
            if (token.slot >= self.slots.len) return null;
            const slot = &self.slots[token.slot];
            if (slot.generation != token.generation or slot.heap_index == not_armed) return null;
            return slot;
        }

        pub fn isArmed(self: *const Self, token: Token) bool {
            return self.armed(token) != null;
        }

        pub fn deadlineOf(self: *const Self, token: Token) ?Timestamp {
            const slot = self.armed(token) orelse return null;
            return slot.deadline;
        }

        fn unlink(self: *Self, index: u32) void {
            const slot = &self.slots[index];
            const at: usize = slot.heap_index;
            assert(at < self.live and self.heap[at] == index);
            self.live -= 1;
            if (at != self.live) {
                self.heap[at] = self.heap[self.live];
                self.siftDown(at);
                self.siftUp(self.slots[self.heap[at]].heap_index);
            }
            slot.heap_index = not_armed;
            slot.generation += 1;
            if (slot.reserved) self.reserved_live -= 1;
            self.free[self.freeCount() - 1] = index;
        }

        /// `false` if the timer of `token` has fired or been cancelled.
        pub fn cancel(self: *Self, token: Token) bool {
            if (self.armed(token) == null) return false;
            self.unlink(token.slot);
            return true;
        }

        pub fn nextDeadline(self: *const Self) ?Timestamp {
            if (self.live == 0) return null;
            return self.slots[self.heap[0]].deadline;
        }

        /// The first timer due at `now`, disarmed.
        pub fn popDue(self: *Self, now: Timestamp) ?Fired {
            if (self.live == 0) return null;
            const index = self.heap[0];
            const slot = &self.slots[index];
            if (slot.deadline > now) return null;
            const fired: Fired = .{
                .token = .{ .slot = index, .generation = slot.generation },
                .deadline = slot.deadline,
                .event = slot.event,
            };
            self.unlink(index);
            return fired;
        }
    };
}

test {
    _ = @import("timers_test.zig");
}
