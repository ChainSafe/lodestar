const std = @import("std");
const Registry = @import("Registry.zig");

fn allocateRegistry(allocator: std.mem.Allocator) !void {
    var registry = try Registry.init(allocator, 4, 42, .{ .handshaking_max = 4, .handshaking_per_source_max = 4, .handshaking_per_prefix_max = 4, .dialing_max = 4, .outbound_max = 4, .outbound_reserved = 0 });
    defer registry.deinit(allocator);
}

test "registry cleans every partial startup allocation" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, allocateRegistry, .{});
}
