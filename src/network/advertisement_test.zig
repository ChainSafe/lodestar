const std = @import("std");
const ad = @import("advertisement.zig");
const Address = @import("udp").Address;
const udp: [2]?Address = .{ .{ .ip4 = .{ .octets = @splat(0), .port = 9000 } }, null };
const quic: [2]?Address = .{ .{ .ip4 = .{ .octets = @splat(0), .port = 9001 } }, null };

test "wildcard startup omits endpoints, hints fill them and explicit fields pin independently" {
    const empty = try ad.resolve(null, &.{}, &quic, &udp);
    try std.testing.expectEqualDeep(ad.Endpoints{}, empty.endpoints);
    const hint: ad.Hints = .{ .ip4 = .{ 198, 51, 100, 1 }, .udp = 40000 };
    const cached = try ad.resolve(&hint, &.{}, &quic, &udp);
    try std.testing.expectEqual(@as(?u16, 40000), cached.endpoints.udp);
    try std.testing.expectEqual(@as(?u16, 9001), cached.endpoints.quic);
    const fixed: ad.Endpoints = .{ .ip4 = .{ 192, 0, 2, 1 } };
    const pinned = try ad.resolve(&hint, &fixed, &quic, &udp);
    try std.testing.expectEqual(fixed.ip4, pinned.endpoints.ip4);
    try std.testing.expectEqual(@as(?u16, 9000), pinned.endpoints.udp);
    const port_only = try ad.resolve(null, &.{ .udp = 443, .quic = 444 }, &quic, &udp);
    try std.testing.expectEqualDeep(ad.Endpoints{}, port_only.endpoints);
    try std.testing.expectEqual(@as(?u16, 444), port_only.quic_ports[0]);
    const zero_hint_port = try ad.resolve(&.{ .ip4 = hint.ip4, .udp = 0 }, &.{}, &quic, &udp);
    try std.testing.expectEqual(hint.ip4, zero_hint_port.endpoints.ip4);
    try std.testing.expectEqual(@as(?u16, 9000), zero_hint_port.endpoints.udp);
}

test "invalid hints and disabled families are dropped but invalid fixed configuration fails" {
    const hints: ad.Hints = .{ .ip4 = @splat(0), .ip6 = @as([15]u8, @splat(0)) ++ .{1}, .udp = 1, .udp6 = 2 };
    try std.testing.expectEqualDeep(ad.Endpoints{}, (try ad.resolve(&hints, &.{}, &quic, &udp)).endpoints);
    const concrete: [2]?Address = .{ .{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = 9000 } }, null };
    try std.testing.expectEqual(@as(?u16, 9000), (try ad.resolve(&hints, &.{}, &quic, &concrete)).endpoints.udp);
    try std.testing.expectError(error.InvalidAdvertisement, ad.resolve(null, &.{ .ip4 = @splat(0) }, &quic, &udp));
    try std.testing.expectError(error.InvalidAdvertisement, ad.resolve(null, &.{ .udp6 = 1 }, &quic, &udp));
    try std.testing.expectError(error.InvalidAdvertisement, ad.resolve(null, &.{ .quic = 0 }, &quic, &udp));
    const zero_port = ad.resolve(null, &.{ .udp = 0 }, &quic, &udp);
    try std.testing.expectError(error.InvalidAdvertisement, zero_port);
    const no_quic: [2]?Address = .{ null, null };
    const quic_pin: ad.Endpoints = .{ .quic = 444 };
    const unbound_quic = ad.resolve(null, &quic_pin, &no_quic, &udp);
    try std.testing.expectError(error.InvalidAdvertisement, unbound_quic);
}

test "validate rejects ports without an address, zero ports and non-advertisable IPs" {
    const public: [4]u8 = .{ 192, 0, 2, 1 };
    const public6: [16]u8 = .{ 0x20, 1, 0x0d, 0xb8 } ++ @as([11]u8, @splat(0)) ++ .{1};
    try ad.validate(.{ .ip4 = public, .udp = 9000, .quic = 9001, .ip6 = public6, .udp6 = 9000 });
    const rejected = [_]ad.Endpoints{
        .{ .udp = 9000 },
        .{ .quic6 = 9001 },
        .{ .ip4 = public, .udp = 0 },
        .{ .ip4 = .{ 224, 0, 0, 1 } },
        .{ .ip6 = .{ 0xfe, 0x80 } ++ @as([13]u8, @splat(0)) ++ .{1} },
    };
    for (rejected, 0..) |endpoints, index| {
        errdefer std.debug.print("rejected row {d}\n", .{index});
        try std.testing.expectError(error.InvalidAdvertisement, ad.validate(endpoints));
    }
}

test "each address family resolves pins and listener ports independently" {
    const both_udp: [2]?Address = .{ udp[0], .{ .ip6 = .{ .octets = @splat(0), .port = 19000 } } };
    const both_quic: [2]?Address = .{ quic[0], .{ .ip6 = .{ .octets = @splat(0), .port = 19001 } } };
    const plan = try ad.resolve(&.{ .ip6 = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1}, .udp6 = 41000 }, &.{ .ip4 = .{ 192, 0, 2, 1 }, .udp6 = 443 }, &both_quic, &both_udp);
    try std.testing.expectEqual(@as(?u16, 9000), plan.endpoints.udp);
    try std.testing.expectEqual(@as(?u16, 443), plan.endpoints.udp6);
    try std.testing.expectEqual(@as(?u16, 19001), plan.endpoints.quic6);
}

test "advertisement never drops a listener IPv6 scope when copying its address" {
    const scoped: [2]?Address = .{ null, .{ .ip6 = .{ .octets = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1}, .port = 9000, .interface = 7 } } };
    try std.testing.expectError(error.InvalidAdvertisement, ad.resolve(null, &.{}, &scoped, &scoped));
    const fixed: ad.Endpoints = .{ .ip6 = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{2} };
    const resolved = try ad.resolve(null, &fixed, &scoped, &scoped);
    try std.testing.expectEqual(fixed.ip6, resolved.endpoints.ip6);
    try std.testing.expectEqual(@as(?u16, 9000), resolved.endpoints.udp6);
}
