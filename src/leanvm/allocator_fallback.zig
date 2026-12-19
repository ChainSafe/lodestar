//! Weak definitions of the allocator `rust/leanvm` calls.
//!
//! `root.zig` exports the real ones, which take precedence. A binary that links the leanVM archive
//! through the `xmss` module alone, without compiling `root.zig` in, gets these: libc's, through
//! which its keys and signatures allocate as any other memory.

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
