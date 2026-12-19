//! The allocator behind everything leanVM allocates: `rust/leanvm` makes these two functions
//! Rust's global allocator.
//!
//! A proof allocates and frees gigabytes of large buffers. Returned to the kernel, they are
//! faulted in page by page again by the next proof, so large blocks are kept here instead, up
//! to `max_retained` bytes. Small allocations go to libc.
//!
//! A kept block is marked `MADV_FREE`: its pages stay in place and cost nothing to reuse, but
//! the kernel may take them when memory runs short. They count as resident until it does.

const std = @import("std");

/// The smallest block that is kept.
const min_pooled = 1 << 18;
/// Bytes of freed blocks kept for reuse. A block freed beyond this is unmapped.
const max_retained: usize = 4 << 30;
/// Every kept block is at least `min_pooled` bytes.
const max_kept_blocks = max_retained / min_pooled;

const SlotIndex = u16;
const no_slot: SlotIndex = std.math.maxInt(SlotIndex);

comptime {
    std.debug.assert(max_kept_blocks <= no_slot);
}

/// A kept block. The kernel may discard the contents of a `MADV_FREE` block, so the list of
/// kept blocks cannot be threaded through the blocks themselves.
const Slot = struct {
    block: [*]align(std.heap.page_size_min) u8,
    next: SlotIndex,
};

/// Passed by pointer from `allocator_object.zig`, a compilation of its own
pub const Stats = extern struct {
    /// Bytes of blocks handed out and not freed.
    live_bytes: usize = 0,
    /// Bytes of freed blocks kept for reuse.
    retained_bytes: usize = 0,
    /// Allocations served by a kept block.
    reused_blocks: u64 = 0,
    /// Allocations that mapped a new block.
    mapped_blocks: u64 = 0,
    /// Blocks unmapped on free, as keeping them would exceed `max_retained`.
    unmapped_blocks: u64 = 0,
};

// libc's, as the aggregate mutex in `root.zig`.
var mutex: std.c.pthread_mutex_t = std.c.PTHREAD_MUTEX_INITIALIZER;
/// The newest kept block of each class. Indexed by `Class.index`.
var kept_blocks: [@bitSizeOf(usize)]SlotIndex = @splat(no_slot);
var slots: [max_kept_blocks]Slot = undefined;
/// Slots ever used: those from here on hold nothing yet.
var slots_len: SlotIndex = 0;
/// The newest of the slots below `slots_len` that hold no block.
var unused_slots: SlotIndex = no_slot;
var counters: Stats = .{};

/// A pooled block's size class, or null for a block that goes to libc. Blocks are sized up to
/// a power of two.
const Class = struct {
    index: usize,
    len: usize,

    fn of(size: usize, alignment: usize) ?Class {
        if (size < min_pooled or alignment > std.heap.page_size_min) return null;
        const index: usize = std.math.log2_int_ceil(usize, size);
        return .{ .index = index, .len = @as(usize, 1) << @intCast(index) };
    }
};

pub fn stats() Stats {
    _ = std.c.pthread_mutex_lock(&mutex);
    defer _ = std.c.pthread_mutex_unlock(&mutex);
    return counters;
}

pub fn alloc(size: usize, alignment: usize) callconv(.c) ?[*]u8 {
    const class = Class.of(size, alignment) orelse
        return std.heap.c_allocator.rawAlloc(size, .fromByteUnits(alignment), @returnAddress());
    const len = class.len;
    {
        _ = std.c.pthread_mutex_lock(&mutex);
        defer _ = std.c.pthread_mutex_unlock(&mutex);
        const index = kept_blocks[class.index];
        if (index != no_slot) {
            const slot = &slots[index];
            kept_blocks[class.index] = slot.next;
            slot.next = unused_slots;
            unused_slots = index;
            counters.retained_bytes -= len;
            counters.live_bytes += len;
            counters.reused_blocks += 1;
            return slot.block;
        }
    }
    const memory = std.posix.mmap(
        null,
        len,
        .{ .READ = true, .WRITE = true },
        .{ .TYPE = .PRIVATE, .ANONYMOUS = true },
        -1,
        0,
    ) catch return null;
    {
        _ = std.c.pthread_mutex_lock(&mutex);
        defer _ = std.c.pthread_mutex_unlock(&mutex);
        counters.live_bytes += len;
        counters.mapped_blocks += 1;
    }
    return memory.ptr;
}

pub fn free(ptr: [*]u8, size: usize, alignment: usize) callconv(.c) void {
    const class = Class.of(size, alignment) orelse
        return std.heap.c_allocator.rawFree(ptr[0..size], .fromByteUnits(alignment), @returnAddress());
    const len = class.len;
    const block: [*]align(std.heap.page_size_min) u8 = @alignCast(ptr);
    const keep = keep: {
        _ = std.c.pthread_mutex_lock(&mutex);
        defer _ = std.c.pthread_mutex_unlock(&mutex);
        counters.live_bytes -= len;
        if (counters.retained_bytes + len > max_retained) {
            counters.unmapped_blocks += 1;
            break :keep false;
        }
        // Counted before the block is listed, so that blocks being marked below cannot
        // together pass `max_retained`.
        counters.retained_bytes += len;
        break :keep true;
    };
    if (!keep) return std.posix.munmap(block[0..len]);

    // Before the block is listed: marking a block that another thread already took and wrote
    // to would let the kernel discard what it wrote. Only advice, so a kernel that refuses it
    // leaves a block that is kept as before.
    std.posix.madvise(block, len, std.posix.MADV.FREE) catch {};

    _ = std.c.pthread_mutex_lock(&mutex);
    defer _ = std.c.pthread_mutex_unlock(&mutex);
    var index = unused_slots;
    if (index != no_slot) {
        unused_slots = slots[index].next;
    } else {
        std.debug.assert(slots_len < max_kept_blocks);
        index = slots_len;
        slots_len += 1;
    }
    slots[index] = .{ .block = block, .next = kept_blocks[class.index] };
    kept_blocks[class.index] = index;
}

// The pool is shared with every other test of the module, so this compares against the
// counters it starts from.
test "a freed block is kept and reused, and one over the limit is unmapped" {
    const size = min_pooled + 1;
    const len = 2 * min_pooled;

    // Leaves a kept block of this class, whatever the pool held before.
    const first = alloc(size, 1) orelse return error.OutOfMemory;
    @memset(first[0..size], 0xaa);
    free(first, size, 1);
    const before = stats();

    const second = alloc(size, 1) orelse return error.OutOfMemory;
    try std.testing.expectEqual(first, second);
    @memset(second[0..size], 0xbb);
    try std.testing.expectEqual(@as(u8, 0xbb), second[size - 1]);
    var now = stats();
    try std.testing.expectEqual(before.live_bytes + len, now.live_bytes);
    try std.testing.expectEqual(before.retained_bytes - len, now.retained_bytes);
    try std.testing.expectEqual(before.reused_blocks + 1, now.reused_blocks);
    try std.testing.expectEqual(before.mapped_blocks, now.mapped_blocks);

    free(second, size, 1);
    now = stats();
    try std.testing.expectEqual(before.live_bytes, now.live_bytes);
    try std.testing.expectEqual(before.retained_bytes, now.retained_bytes);

    // Below `min_pooled` is libc's.
    const small = alloc(min_pooled - 1, 1) orelse return error.OutOfMemory;
    free(small, min_pooled - 1, 1);
    try std.testing.expectEqual(now, stats());

    // Never touched, so it costs address space only. With a block already kept it cannot be.
    const whole = alloc(max_retained, 1) orelse return error.OutOfMemory;
    free(whole, max_retained, 1);
    const after = stats();
    try std.testing.expectEqual(now.retained_bytes, after.retained_bytes);
    try std.testing.expectEqual(now.live_bytes, after.live_bytes);
    try std.testing.expectEqual(now.mapped_blocks + 1, after.mapped_blocks);
    try std.testing.expectEqual(now.unmapped_blocks + 1, after.unmapped_blocks);
}
