const Admission = @import("Admission.zig");
const AddressPrefix = @import("udp").AddressPrefix;
const std = @import("std");
const types = @import("types.zig");

test "challenge admission ignores ports and refills at source_quota.interval_ms" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.source_quota.burst) |i| {
        source.ip4.port = @intCast(i + 1);
        try std.testing.expect(admission.allow(&source, 0));
    }
    try std.testing.expect(!admission.allow(&source, 249));
    try std.testing.expect(admission.allow(&source, 250));
    try std.testing.expect(!admission.allow(&source, 0));
    try std.testing.expect(admission.allow(&source, 1_250));
}

test "challenge admission groups IPv6 /64 prefixes and shares global credit across families" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var source = types.Address{ .ip6 = .{ .octets = .{ 0x20, 1, 0xd, 0xb8 } ++ @as([12]u8, @splat(0)), .port = 1 } };
    for (0..Admission.source_quota.burst) |i| {
        source.ip6.port = @intCast(i + 1);
        source.ip6.octets[15] = @intCast(i);
        source.ip6.interface = @intCast(i);
        try std.testing.expect(admission.allow(&source, 0));
    }
    source.ip6.octets[15] += 1;
    try std.testing.expect(!admission.allow(&source, 0));
    try std.testing.expectEqual(@as(u32, 1), admission.sources.count());

    for (0..Admission.global_quota.burst - Admission.source_quota.burst) |i| {
        const other = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, @intCast(i) }, .port = 1 } };
        try std.testing.expect(admission.allow(&other, 0));
    }
    source.ip6.octets[7] = 1;
    try std.testing.expect(!admission.allow(&source, 49));
    try std.testing.expect(admission.allow(&source, 50));
}

test "refused source does not spend global credit" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const noisy = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.source_quota.burst) |_| try std.testing.expect(admission.allow(&noisy, 0));
    const global_before = admission.global.charged_until_ms;
    for (0..100) |_| try std.testing.expect(!admission.allow(&noisy, 0));
    try std.testing.expectEqual(global_before, admission.global.charged_until_ms);

    var allowed: usize = 0;
    for (0..Admission.global_quota.burst) |i| {
        const other = types.Address{ .ip4 = .{ .octets = .{ 198, 51, 100, @intCast(i + 1) }, .port = 1 } };
        allowed += @intFromBool(admission.allow(&other, 0));
    }
    try std.testing.expectEqual(@as(usize, Admission.global_quota.burst - Admission.source_quota.burst), allowed);
}

test "full sources table refuses until replenishment and stays fixed capacity through churn" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    for (0..Admission.source_capacity) |i| {
        const source: AddressPrefix = .{ .ip4 = .{ 192, 0, @intCast(i / 256), @intCast(i % 256) } };
        admission.sources.putAssumeCapacityNoClobber(source, .{ .charged_until_ms = 250 });
    }
    const other = types.Address{ .ip4 = .{ .octets = .{ 192, 1, 0, 1 }, .port = 0 } };
    try std.testing.expect(!admission.allow(&other, 249));
    try std.testing.expect(!admission.sources.contains(.{ .ip4 = other.ip4.octets }));
    try std.testing.expect(admission.allow(&other, 250));
    try std.testing.expect(admission.sources.contains(.{ .ip4 = other.ip4.octets }));

    const capacity = admission.sources.capacity();
    for (0..Admission.source_capacity * 2) |i| {
        const address = types.Address{ .ip4 = .{ .octets = .{ 198, 51, @intCast(i / 256), @intCast(i % 256) }, .port = 1 } };
        try std.testing.expect(admission.allow(&address, @intCast((i + 1) * 100 + 250)));
        try std.testing.expect(admission.sources.count() <= Admission.source_capacity);
    }
    try std.testing.expectEqual(capacity, admission.sources.capacity());
}

test "challenge admission fails closed when a charge would overflow monotonic time" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    try std.testing.expect(!admission.allow(&source, std.math.maxInt(u64)));
    try std.testing.expectEqual(@as(u64, 0), admission.global.charged_until_ms);
    try std.testing.expectEqual(@as(u32, 0), admission.sources.count());
}
