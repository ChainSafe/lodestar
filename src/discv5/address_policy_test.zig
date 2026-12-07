const std = @import("std");
const address_policy = @import("address_policy.zig");
const support = @import("test_support.zig");
const types = @import("types.zig");
const address4 = support.address4;
const address6 = support.address6;

test "relay policy does not cross special address scopes" {
    const public = address4(203, 0, 113, 1, 9_000);
    const other_public = address4(198, 51, 100, 1, 9_000);
    const private = address4(10, 0, 0, 1, 9_000);
    const other_private = address4(192, 168, 1, 1, 9_000);
    const loopback = address4(127, 0, 0, 1, 9_000);
    const unspecified = address4(0, 0, 0, 0, 9_000);
    try std.testing.expect(address_policy.relayAllowed(public, other_public));
    try std.testing.expect(!address_policy.relayAllowed(public, private));
    try std.testing.expect(address_policy.relayAllowed(private, other_private));
    try std.testing.expect(address_policy.relayAllowed(loopback, loopback));
    try std.testing.expect(!address_policy.relayAllowed(private, loopback));
    try std.testing.expect(!address_policy.relayAllowed(public, unspecified));

    const public6 = address6(
        .{ 0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 },
        9_000,
    );
    const private6 = address6(.{ 0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 }, 9_000);
    const other_private6 = address6(.{ 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2 }, 9_000);
    const multicast6 = address6(.{ 0xff, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 }, 9_000);
    try std.testing.expect(!address_policy.relayAllowed(public6, private6));
    try std.testing.expect(address_policy.relayAllowed(private6, other_private6));
    try std.testing.expect(!address_policy.relayAllowed(private, private6));
    try std.testing.expect(!address_policy.relayAllowed(public6, multicast6));
    const mapped_private = address6(@as([10]u8, @splat(0)) ++ .{ 0xff, 0xff, 10, 0, 0, 1 }, 9000);
    try std.testing.expect(!address_policy.relayAllowed(private6, mapped_private));
    try std.testing.expect(!address_policy.relayAllowed(mapped_private, private6));
}

test "LAN diversity classification excludes public invalid and unnormalized endpoints" {
    const non_lan = [_]@import("types.zig").Address{
        address4(100, 63, 255, 1, 9000),
        address4(100, 128, 0, 1, 9000),
        address4(172, 15, 0, 1, 9000),
        address4(172, 32, 0, 1, 9000),
        address4(192, 167, 0, 1, 9000),
        address4(169, 253, 0, 1, 9000),
        address4(203, 0, 113, 1, 9000),
        address4(0, 0, 0, 0, 9000),
        address4(224, 0, 0, 1, 9000),
        address4(255, 255, 255, 255, 9000),
        address4(10, 0, 0, 1, 0),
        address6(.{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1}, 9000),
        address6(@as([16]u8, @splat(0)), 9000),
        address6(.{ 0xff, 2 } ++ @as([13]u8, @splat(0)) ++ .{1}, 9000),
        address6(@as([12]u8, @splat(0)) ++ .{ 10, 0, 0, 1 }, 9000),
        address6(@as([10]u8, @splat(0)) ++ .{ 0xff, 0xff, 10, 0, 0, 1 }, 9000),
        address6(@as([10]u8, @splat(0)) ++ .{ 0xff, 0xff, 203, 0, 113, 1 }, 9000),
        address6(.{0xfd} ++ @as([14]u8, @splat(0)) ++ .{1}, 0),
    };
    for (non_lan) |address| try std.testing.expect(!address_policy.isLan(address));
}

test "endpoint equality and subnet grouping preserve distinct identity policies" {
    var left = support.fakeEndpoint(1, 9000);
    var right = left;
    try std.testing.expect(left.eql(&right));
    right.node_id[0] ^= 1;
    try std.testing.expect(!left.eql(&right));
    try std.testing.expect(address_policy.sameSubnet(left.address, right.address));
    right = left;
    right.address.ip4.port += 1;
    right.address.ip4.octets[3] += 1;
    try std.testing.expect(!left.eql(&right));
    try std.testing.expect(address_policy.sameSubnet(left.address, right.address));
    right.address.ip4.octets[2] += 1;
    try std.testing.expect(!address_policy.sameSubnet(left.address, right.address));
    right.address = support.address6(@splat(0x20), 9000);
    try std.testing.expect(!address_policy.sameSubnet(left.address, right.address));
    left.address = right.address;
    right.address.ip6.interface = 1;
    try std.testing.expect(!left.eql(&right));
    right.address.ip6.octets[8] += 1;
    try std.testing.expect(address_policy.sameSubnet(left.address, right.address));
    right.address.ip6.octets[7] += 1;
    right.address.ip6.octets[6] += 1;
    try std.testing.expect(address_policy.sameSubnet(left.address, right.address));
    right.address.ip6.octets[5] += 1;
    try std.testing.expect(!address_policy.sameSubnet(left.address, right.address));
}

test "LAN diversity classification includes private loopback and link-local ranges" {
    const lan = [_][]const u8{
        "127.0.0.1",
        "127.0.2.19",
        "10.0.1.1",
        "10.22.0.3",
        "172.16.0.1",
        "172.31.252.251",
        "192.168.1.4",
        "169.254.1.1",
        "fc00::4",
        "fd12:3456::1",
        "fe80::f4a1:8eff:fec5:9d9d",
        "febf::ab32:2233",
        "::1",
    };
    for (lan, 0..) |text, index| {
        errdefer std.debug.print("LAN row {d}\n", .{index});
        try std.testing.expect(address_policy.isLan(try parseAddress(text)));
    }
    const public = [_][]const u8{ "192.0.2.1", "1.0.0.0", "172.32.0.1", "23.55.1.242", "2a00:1450:4001::1" };
    for (public, 0..) |text, index| {
        errdefer std.debug.print("public row {d}\n", .{index});
        try std.testing.expect(!address_policy.isLan(try parseAddress(text)));
    }
}

test "relay policy accepts public records from anyone and LAN records only from LAN sources" {
    // Rows from go-ethereum p2p/netutil/net_test.go TestCheckRelayIP.
    const rows = [_]struct { source: []const u8, candidate: []const u8, allowed: bool }{
        .{ .source = "23.55.1.242", .candidate = "192.168.0.1", .allowed = false },
        .{ .source = "127.0.0.1", .candidate = "127.0.2.19", .allowed = true },
        .{ .source = "127.0.0.1", .candidate = "23.55.1.242", .allowed = true },
        .{ .source = "192.168.0.1", .candidate = "192.168.0.1", .allowed = true },
        .{ .source = "192.168.0.1", .candidate = "23.55.1.242", .allowed = true },
        .{ .source = "23.55.1.242", .candidate = "23.55.1.242", .allowed = true },
    };
    for (rows, 0..) |row, index| {
        errdefer std.debug.print("relay row {d}\n", .{index});
        const source = try parseAddress(row.source);
        const candidate = try parseAddress(row.candidate);
        try std.testing.expectEqual(row.allowed, address_policy.relayAllowed(source, candidate));
    }
}

fn parseAddress(text: []const u8) !types.Address {
    return types.Address.fromNetwork(try types.Address.parseIpText(text, 9000));
}
