//! The allocator the leanVM archive calls, which `build.zig` builds as its own object and links with the
//! archive: any binary with the `xmss` module may pull archive members in, whether or not it analyzes `xmss` or
//! `leanvm`, so the definitions cannot depend on that.

const allocator = @import("allocator.zig");

fn stats(out: *allocator.Stats) callconv(.c) void {
    out.* = allocator.stats();
}

comptime {
    @export(&allocator.alloc, .{ .name = "lodestar_leanvm_alloc" });
    @export(&allocator.free, .{ .name = "lodestar_leanvm_free" });
    @export(&stats, .{ .name = "lodestar_leanvm_allocator_stats" });
}
