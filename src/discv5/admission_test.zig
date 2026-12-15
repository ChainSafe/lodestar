const Admission = @import("Admission.zig");
const AddressPrefix = @import("udp").AddressPrefix;
const std = @import("std");
const types = @import("types.zig");

test "discovery admission ignores ports and separates challenge and verification credit" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.source_quota.burst) |i| {
        source.ip4.port = @intCast(i + 1);
        try std.testing.expect(admission.allowChallenge(.open, &source, 0));
        try std.testing.expect(admission.allow(.handshake, &source, 0));
    }
    try std.testing.expect(!admission.allowChallenge(.open, &source, 249));
    try std.testing.expect(!admission.allow(.handshake, &source, 249));
    try std.testing.expect(admission.allowChallenge(.open, &source, 250));
    try std.testing.expect(admission.allow(.handshake, &source, 250));
    try std.testing.expect(!admission.allow(.handshake, &source, 0));
    try std.testing.expect(admission.allow(.handshake, &source, 1_250));
}

test "discovery admission groups IPv6 prefixes and shares global credit across families" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var source = types.Address{ .ip6 = .{ .octets = .{ 0x20, 1, 0xd, 0xb8 } ++ @as([12]u8, @splat(0)), .port = 1 } };
    for (0..Admission.source_quota.burst) |i| {
        source.ip6.octets[15] = @intCast(i);
        try std.testing.expect(admission.allow(.handshake, &source, 0));
    }
    source.ip6.octets[15] += 1;
    try std.testing.expect(!admission.allow(.handshake, &source, 0));
    for (0..Admission.global_quota.burst - Admission.source_quota.burst) |i| {
        const other = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, @intCast(i) }, .port = 1 } };
        try std.testing.expect(admission.allow(.handshake, &other, 0));
    }
    source.ip6.octets[7] = 1;
    try std.testing.expect(!admission.allow(.handshake, &source, 49));
    try std.testing.expect(admission.allow(.handshake, &source, 50));
    try std.testing.expect(admission.allowChallenge(.open, &source, 50));
}

test "a source over its own limit does not spend the challenge share" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const noisy = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..4 * Admission.challenge_share_quota.burst) |attempt| {
        try std.testing.expectEqual(attempt < Admission.source_quota.burst, admission.allowChallenge(.routed, &noisy, 0));
    }
    var allowed: usize = 0;
    for (0..Admission.challenge_share_quota.burst) |i| {
        const other = types.Address{ .ip4 = .{ .octets = .{ 198, 51, 100, @intCast(i + 1) }, .port = 1 } };
        allowed += @intFromBool(admission.allowChallenge(.routed, &other, 0));
    }
    try std.testing.expectEqual(@as(usize, Admission.challenge_share_quota.burst - Admission.source_quota.burst), allowed);
}

test "challenge shares split the node-wide budget without raising it" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const shares = [_]Admission.ChallengeShare{ .open, .routed };
    var allowed = [_]u64{ 0, 0 };
    var attempts: u16 = 0;
    for (0..2_001) |now_ms| {
        for (shares, &allowed) |share, *count| {
            for (0..Admission.global_quota.burst / 2 + 1) |_| {
                const source = types.Address{ .ip4 = .{ .octets = .{ 198, 51, @intCast(attempts / 256), @intCast(attempts % 256) }, .port = 1 } };
                attempts += 1;
                count.* += @intFromBool(admission.allowChallenge(share, &source, now_ms));
            }
            if (now_ms == 0) try std.testing.expectEqual(@as(u64, Admission.global_quota.burst / 2), count.*);
        }
        try std.testing.expect(allowed[0] + allowed[1] <= Admission.global_quota.maximumDuring(now_ms));
    }
    for (allowed) |count| try std.testing.expectEqual(Admission.global_quota.maximumDuring(2_000) / 2, count);
}

test "discovery admission groups IPv4-mapped sources by their IPv4 address" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const ip4 = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    var mapped = types.Address{ .ip6 = .{ .octets = @as([10]u8, @splat(0)) ++ .{ 0xff, 0xff, 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.source_quota.burst) |_| try std.testing.expect(admission.allow(.handshake, &mapped, 0));
    try std.testing.expect(!admission.allow(.handshake, &ip4, 0));
    mapped.ip6.octets[15] = 2;
    try std.testing.expect(admission.allow(.handshake, &mapped, 0));
}

test "discovery admission refuses full source accounting until credit has replenished" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    for (0..Admission.source_capacity) |i| {
        const source: AddressPrefix = .{ .ip4 = .{ 192, 0, @intCast(i / 256), @intCast(i % 256) } };
        admission.sources.putAssumeCapacityNoClobber(source, .{});
        admission.sources.getPtr(source).?.buckets[@backingInt(Admission.Stage.handshake)].charged_until_ms = 250;
    }
    const other = types.Address{ .ip4 = .{ .octets = .{ 192, 1, 0, 1 }, .port = 0 } };
    try std.testing.expect(!admission.allowChallenge(.open, &other, 249));
    try std.testing.expect(!admission.sources.contains(.{ .ip4 = other.ip4.octets }));
    try std.testing.expect(admission.allowChallenge(.open, &other, 250));
    try std.testing.expect(admission.sources.contains(.{ .ip4 = other.ip4.octets }));
}

test "record verification charges records rather than packets without spending refused global credit" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var address = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.record_global_quota.burst / Admission.record_source_quota.burst) |i| {
        address.ip4.octets[3] = @intCast(i + 1);
        for (0..2) |_| try std.testing.expect(admission.allowRecords(&address, types.findnode_result_max, 0));
        try std.testing.expect(!admission.allowRecords(&address, 1, 0));
    }
    address.ip4.octets[3] += 1;
    try std.testing.expect(!admission.allowRecords(&address, 1, 0));
    try std.testing.expect(admission.allowRecords(&address, 1, Admission.record_global_quota.interval_ms));
    try std.testing.expect(admission.allow(.handshake, &address, 0));
}

test "packet quotas admit full response bursts and bound repeated traffic from established sources" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    var address = types.Address{ .ip6 = .{ .octets = .{ 0x20, 1, 0xd, 0xb8 } ++ @as([12]u8, @splat(0)), .port = 1 } };
    inline for (.{ Admission.Stage.packet, Admission.Stage.response }) |stage| {
        for (0..Admission.packet_source_quota.burst) |i| {
            address.ip6.port = @intCast(i + 1);
            address.ip6.octets[15] = @intCast(i);
            address.ip6.interface = @intCast(i);
            try std.testing.expect(admission.allow(stage, &address, 0));
        }
        try std.testing.expect(!admission.allow(stage, &address, 24));
        try std.testing.expect(admission.allow(stage, &address, 25));
    }
    try std.testing.expectEqual(@as(u32, 1), admission.sources.count());
}

test "unsolicited packet exhaustion leaves a bounded expected response allowance" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    for (0..Admission.packet_global_quota.burst) |i| {
        const source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, @intCast(i) }, .port = 1 } };
        try std.testing.expect(admission.allow(.packet, &source, 0));
    }
    const expected = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 3, 1 }, .port = 1 } };
    try std.testing.expect(!admission.allow(.packet, &expected, 0));
    for (0..Admission.packet_source_quota.burst) |_| try std.testing.expect(admission.allow(.response, &expected, 0));
    try std.testing.expect(!admission.allow(.response, &expected, 0));
    try std.testing.expect(admission.allow(.packet, &expected, Admission.packet_global_quota.interval_ms));
}

test "source refusals preserve global credit and accounting stays fixed through source churn" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    for (0..Admission.packet_source_quota.burst) |_| try std.testing.expect(admission.allow(.packet, &source, 0));
    const global_before = admission.global[@backingInt(Admission.Stage.packet)].charged_until_ms;
    for (0..100) |_| try std.testing.expect(!admission.allow(.packet, &source, 0));
    try std.testing.expectEqual(global_before, admission.global[@backingInt(Admission.Stage.packet)].charged_until_ms);

    const capacity = admission.sources.capacity();
    for (0..Admission.source_capacity * 2) |i| {
        const address = types.Address{ .ip4 = .{ .octets = .{ 198, 51, @intCast(i / 256), @intCast(i % 256) }, .port = 1 } };
        try std.testing.expect(admission.allow(.packet, &address, @intCast((i + 1) * 100)));
        try std.testing.expect(admission.sources.count() <= Admission.source_capacity);
    }
    try std.testing.expectEqual(capacity, admission.sources.capacity());
}

test "discovery admission fails closed when a charge would overflow monotonic time" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    const source = types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 1 }, .port = 1 } };
    try std.testing.expect(!admission.allow(.handshake, &source, std.math.maxInt(u64)));
    try std.testing.expectEqual(@as(u64, 0), admission.global[1].charged_until_ms);
}

test "record admission sustains three full responses per hundred milliseconds" {
    var admission = try Admission.init(std.testing.allocator);
    defer admission.deinit(std.testing.allocator);
    for (0..100) |tick| {
        for (0..3) |peer| {
            const address: types.Address = .{ .ip4 = .{ .octets = .{ 192, 0, 2, @intCast(peer + 1) }, .port = 1 } };
            try std.testing.expect(admission.allowRecords(&address, types.findnode_result_max, tick * 100));
        }
    }
}
