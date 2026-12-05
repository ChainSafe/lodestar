//! Weak definitions of the allocator `rust/leanvm` calls.
//!
//! `root.zig` exports the real ones, which take precedence. A binary can link the leanVM archive
//! without compiling `root.zig` in, when nothing it runs uses leanVM: the linker still takes
//! objects from the archive on Linux, and those need the two symbols. Such a binary gets these.

const std = @import("std");

fn alloc(size: usize, alignment: usize) callconv(.c) ?[*]u8 {
    var ptr: ?*anyopaque = null;
    if (std.c.posix_memalign(&ptr, @max(alignment, @sizeOf(usize)), size) != 0) return null;
    return @ptrCast(ptr);
}

fn free(ptr: [*]u8, size: usize, alignment: usize) callconv(.c) void {
    _ = size;
    _ = alignment;
    std.c.free(ptr);
}

comptime {
    @export(&alloc, .{ .name = "lodestar_leanvm_alloc", .linkage = .weak });
    @export(&free, .{ .name = "lodestar_leanvm_free", .linkage = .weak });
}
