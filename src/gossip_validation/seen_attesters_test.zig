const std = @import("std");
const SeenAttesters = @import("SeenAttesters.zig");

test "marks once per epoch inside the window" {
    var seen = try SeenAttesters.init(std.testing.allocator, 130);
    defer seen.deinit();
    try std.testing.expectEqual(null, seen.isKnown(5, 1));

    seen.advance(5);
    try std.testing.expectEqual(false, seen.isKnown(5, 129).?);
    try std.testing.expectEqual(true, seen.markFirst(5, 129).?);
    try std.testing.expectEqual(false, seen.markFirst(5, 129).?);
    try std.testing.expectEqual(true, seen.isKnown(5, 129).?);
    try std.testing.expectEqual(true, seen.markFirst(3, 129).?);
    try std.testing.expectEqual(null, seen.markFirst(5, 130));
    try std.testing.expectEqual(null, seen.isKnown(2, 1));
    try std.testing.expectEqual(false, seen.isKnown(7, 1).?);

    try std.testing.expectEqual(true, seen.markFirst(6, 1).?);

    // Moving on keeps two epochs back and clears the reused slots.
    seen.advance(8);
    try std.testing.expectEqual(true, seen.isKnown(6, 1).?);
    try std.testing.expectEqual(null, seen.isKnown(5, 129));
    try std.testing.expectEqual(false, seen.isKnown(6, 129).?);
    try std.testing.expectEqual(false, seen.isKnown(10, 129).?);
}

const Marker = struct {
    seen: *SeenAttesters,
    first: u64 = 0,

    fn run(self: *Marker) void {
        for (0..4096) |index| {
            if (self.seen.markFirst(10, index).?) self.first += 1;
        }
    }
};

test "concurrent markers see each validator first exactly once" {
    var seen = try SeenAttesters.init(std.testing.allocator, 4096);
    defer seen.deinit();
    seen.advance(10);
    var markers: [4]Marker = @splat(.{ .seen = &seen });
    var threads: [markers.len]std.Thread = undefined;
    for (&markers, &threads) |*marker, *thread| thread.* = try std.Thread.spawn(.{}, Marker.run, .{marker});
    for (threads) |thread| thread.join();
    var total: u64 = 0;
    for (markers) |marker| total += marker.first;
    try std.testing.expectEqual(4096, total);
}
