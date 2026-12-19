//! Address space reserved once and committed in place.
//!
//! `init` reserves the whole range without backing it, so its address never changes.
//! `commit` makes part of it readable and writable. Committed memory reads as zero until
//! written, and the OS backs a page only when it is first written. Reading or writing
//! outside the committed parts faults.

const std = @import("std");
const posix = std.posix;

const Reservation = @This();

memory: []align(std.heap.page_size_min) u8,

pub fn init(len: usize) error{OutOfMemory}!Reservation {
    std.debug.assert(len > 0);
    const page_aligned_len = std.mem.alignForward(usize, len, std.heap.pageSize());
    const memory = posix.mmap(
        null,
        page_aligned_len,
        .{},
        .{ .TYPE = .PRIVATE, .ANONYMOUS = true },
        -1,
        0,
    ) catch return error.OutOfMemory;
    return .{ .memory = memory };
}

pub fn deinit(self: *Reservation) void {
    posix.munmap(self.memory);
    self.* = undefined;
}

/// Commits every page that overlaps `memory[start..end]`. Pages already committed keep
/// their contents.
pub fn commit(self: *const Reservation, start: usize, end: usize) error{OutOfMemory}!void {
    std.debug.assert(start <= end);
    std.debug.assert(end <= self.memory.len);
    const page_size = std.heap.pageSize();
    const first = std.mem.alignBackward(usize, start, page_size);
    const last = std.mem.alignForward(usize, end, page_size);
    if (first == last) return;

    const pages = self.memory[first..last];
    switch (posix.errno(posix.system.mprotect(@ptrCast(@alignCast(pages.ptr)), pages.len, .{ .READ = true, .WRITE = true }))) {
        .SUCCESS => {},
        .NOMEM => return error.OutOfMemory,
        else => unreachable,
    }
}

test {
    _ = @import("reservation_test.zig");
}
