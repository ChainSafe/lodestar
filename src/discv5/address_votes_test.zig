const std = @import("std");
const Votes = @import("AddressVotes.zig");
const types = @import("types.zig");
const message = @import("wire/message.zig");

fn peer(id: u16) types.Endpoint {
    var node: types.NodeId = @splat(0);
    std.mem.writeInt(u16, node[0..2], id, .big);
    return .{ .node_id = node, .address = .{ .ip4 = .{ .octets = .{ 203, @intCast(id >> 8), @truncate(id), 1 }, .port = 9000 } } };
}
fn pong(port: u16) message.Pong {
    return .{ .request_id = message.RequestId.init(&.{1}) catch unreachable, .enr_sequence = 1, .recipient_ip = .{ .ip4 = .{ 198, 51, 100, 1 } }, .recipient_port = port };
}
fn vote(votes: *Votes, id: u16, port: u16, now_ms: u64) ?types.Address {
    return votes.observe(&peer(id), &pong(port), now_ms);
}

test "the address with the most live votes wins once it holds ten of them" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    for (0..Votes.quorum - 1) |i| try std.testing.expect(vote(&votes, @intCast(i), 443, 0) == null);
    // Ten votes are live, but the leader holds only nine.
    try std.testing.expect(vote(&votes, Votes.quorum - 1, 80, 0) == null);
    var winner: ?types.Address = null;
    for (Votes.quorum..2 * Votes.quorum) |i| winner = vote(&votes, @intCast(i), 80, 1);
    try std.testing.expectEqual(@as(u16, 80), winner.?.port());
    try std.testing.expectEqual(@as(usize, 2 * Votes.quorum), votes.count(0, 1));
    try std.testing.expectEqual(@as(usize, Votes.quorum), votes.count(0, Votes.lifetime_ms));
    try std.testing.expectEqual(@as(usize, 0), votes.count(0, Votes.lifetime_ms + 1));
    try std.testing.expect(vote(&votes, 0, 80, Votes.lifetime_ms + 1) == null);
}

test "a tie between the leading addresses returns no address" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    for (0..2 * Votes.quorum) |i| _ = vote(&votes, @intCast(i), if (i % 2 == 0) 443 else 80, 0);
    try std.testing.expect(vote(&votes, 2 * Votes.quorum - 1, 80, 0) == null);
    try std.testing.expectEqual(@as(u16, 80), vote(&votes, 2 * Votes.quorum, 80, 0).?.port());
}

test "a plurality short of ten votes returns no address" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    for (0..3 * Votes.quorum) |i| {
        const port: u16 = if (i < 2) 443 else @intCast(1_000 + i);
        try std.testing.expect(vote(&votes, @intCast(i), port, 0) == null);
    }
}

test "each node and each /24 holds one vote and its newest PONG replaces it" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    _ = vote(&votes, 1, 1, 0);
    var other = peer(2);
    other.address = peer(1).address;
    other.address.ip4.octets[3] = 2;
    _ = votes.observe(&other, &pong(2), 1);
    try std.testing.expectEqual(@as(usize, 1), votes.count(0, 1));
    _ = vote(&votes, 3, 1, 1);
    other.node_id = peer(3).node_id;
    other.address = peer(4).address;
    _ = votes.observe(&other, &pong(3), 2);
    try std.testing.expectEqual(@as(usize, 2), votes.count(0, 2));
    for (5..5 + Votes.quorum - 2) |i| _ = vote(&votes, @intCast(i), 3, 2);
    try std.testing.expectEqual(@as(u16, 3), vote(&votes, 20, 3, 2).?.port());
}

test "mapped IPv4 observations contribute exactly one native IPv4 vote" {
    for ([_]?u16{ null, 9443 }) |fixed_port| {
        var votes: Votes = .{};
        votes.init(.{ .{ .enabled = true, .fixed_port = fixed_port }, .{ .enabled = true } });
        const native = pong(443);
        var mapped = native;
        mapped.recipient_ip = .{ .ip6 = @as([10]u8, @splat(0)) ++ .{ 0xff, 0xff } ++ native.recipient_ip.ip4 };
        const expected: types.Address = .{ .ip4 = .{ .octets = native.recipient_ip.ip4, .port = fixed_port orelse native.recipient_port } };
        for (0..Votes.quorum) |i| {
            const source = peer(@intCast(i));
            const result = votes.observe(&source, if (i % 2 == 0) &mapped else &native, 0);
            try std.testing.expectEqual(i + 1, votes.count(0, 0));
            try std.testing.expectEqual(@as(usize, 0), votes.count(1, 0));
            if (i + 1 == Votes.quorum) {
                try std.testing.expectEqualDeep(@as(?types.Address, expected), result);
            } else {
                try std.testing.expect(result == null);
            }
            // The alternate encoding replaces the vote instead of adding one.
            _ = votes.observe(&source, if (i % 2 == 0) &native else &mapped, 1);
            try std.testing.expectEqual(i + 1, votes.count(0, 1));
        }
    }
}

test "LAN address inference still requires distinct source subnets" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    var report = pong(443);
    report.recipient_ip = .{ .ip4 = .{ 10, 0, 0, 100 } };
    // Same-scope local observations are allowed, but one LAN is only one vote.
    for (0..20) |i| {
        var source = peer(@intCast(i));
        source.address.ip4.octets = .{ 10, 0, 0, @intCast(i + 1) };
        try std.testing.expect(votes.observe(&source, &report, 0) == null);
        try std.testing.expectEqual(@as(usize, 1), votes.count(0, 0));
    }
}

test "invalid observations and disabled families do not vote" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
    try std.testing.expect(vote(&votes, 1, 0, 0) == null);
    var report = pong(443);
    report.recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } };
    try std.testing.expect(votes.observe(&peer(2), &report, 0) == null);
    report.recipient_ip = .{ .ip6 = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1} };
    try std.testing.expect(votes.observe(&peer(3), &report, 0) == null);
    try std.testing.expectEqual(@as(usize, 0), votes.count(0, 1));

    var disabled: Votes = .{};
    disabled.init(.{ .{}, .{} });
    try std.testing.expect(vote(&disabled, 1, 443, 0) == null);
    try std.testing.expectEqual(@as(usize, 0), disabled.count(0, 0));
}

test "mapped observations preserve native rejection of private and invalid IPv4 endpoints" {
    const rejected_ips = [_][4]u8{
        .{ 0, 0, 0, 0 },
        .{ 0, 1, 2, 3 },
        .{ 10, 0, 0, 1 },
        .{ 100, 64, 0, 1 },
        .{ 172, 16, 0, 1 },
        .{ 192, 168, 0, 1 },
        .{ 127, 0, 0, 1 },
        .{ 169, 254, 0, 1 },
        .{ 224, 0, 0, 1 },
        .{ 255, 255, 255, 255 },
    };
    for ([_]bool{ false, true }) |mapped| {
        for (rejected_ips) |ip| {
            var votes: Votes = .{};
            votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
            var report = pong(443);
            report.recipient_ip = if (mapped) .{ .ip6 = @as([10]u8, @splat(0)) ++ .{ 0xff, 0xff } ++ ip } else .{ .ip4 = ip };
            try std.testing.expect(votes.observe(&peer(1), &report, 0) == null);
            try std.testing.expectEqual(@as(usize, 0), votes.count(0, 0));
            try std.testing.expectEqual(@as(usize, 0), votes.count(1, 0));
        }
        // A configured port cannot make a zero-port PONG eligible.
        var votes: Votes = .{};
        votes.init(.{ .{ .enabled = true, .fixed_port = 9443 }, .{} });
        var report = pong(0);
        const ip = report.recipient_ip.ip4;
        if (mapped) report.recipient_ip = .{ .ip6 = @as([10]u8, @splat(0)) ++ .{ 0xff, 0xff } ++ ip };
        try std.testing.expect(votes.observe(&peer(1), &report, 0) == null);
        try std.testing.expectEqual(@as(usize, 0), votes.count(0, 0));
    }
}

test "normalization preserves genuine address family mismatches" {
    var source6 = peer(1);
    source6.address = .{ .ip6 = .{ .octets = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1}, .port = 9000 } };
    const native4 = pong(443);
    var mapped4 = native4;
    mapped4.recipient_ip = .{ .ip6 = @as([10]u8, @splat(0)) ++ .{ 0xff, 0xff } ++ native4.recipient_ip.ip4 };
    var native6 = native4;
    native6.recipient_ip = .{ .ip6 = source6.address.ip6.octets };
    const cases = .{
        .{ peer(1), native6 },
        .{ source6, native4 },
        .{ source6, mapped4 },
    };
    inline for (cases) |case| {
        var votes: Votes = .{};
        votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
        try std.testing.expect(votes.observe(&case[0], &case[1], 0) == null);
        try std.testing.expectEqual(@as(usize, 0), votes.count(0, 0));
        try std.testing.expectEqual(@as(usize, 0), votes.count(1, 0));
    }
}

test "IPv6 observations require distinct /48 sources" {
    var votes: Votes = .{};
    votes.init(.{ .{}, .{ .enabled = true } });
    var report = pong(443);
    report.recipient_ip = .{ .ip6 = .{ 0x20, 1 } ++ @as([13]u8, @splat(0)) ++ .{1} };
    var source = peer(0);
    source.address = .{ .ip6 = .{ .octets = report.recipient_ip.ip6, .port = 9000 } };
    _ = votes.observe(&source, &report, 0);
    for (1..20) |i| {
        source.node_id[0] = @intCast(i);
        source.address.ip6.octets[6] = @intCast(i);
        source.address.ip6.octets[7] = @intCast(i);
        source.address.ip6.octets[15] = @intCast(i);
        source.address.ip6.interface = @intCast(i);
        try std.testing.expect(votes.observe(&source, &report, 0) == null);
    }
    try std.testing.expectEqual(@as(usize, 1), votes.count(1, 0));
    for (1..10) |i| {
        source.node_id[0] = @intCast(i);
        source.address.ip6.octets[5] = @intCast(i);
        const observed = votes.observe(&source, &report, 1);
        try std.testing.expectEqual(i == 9, observed != null);
    }
    try std.testing.expectEqual(@as(usize, 10), votes.count(1, 1));
    try std.testing.expectEqual(@as(usize, 0), votes.count(0, 1));
}

test "a full table drops the vote closest to expiry" {
    var votes: Votes = .{};
    votes.init(.{ .{ .enabled = true }, .{} });
    for (0..Votes.capacity + 1) |i| _ = vote(&votes, @intCast(i), 1, i);
    try std.testing.expectEqual(@as(usize, Votes.capacity), votes.count(0, Votes.capacity));
    try std.testing.expectEqual(@as(usize, Votes.capacity - 1), votes.count(0, Votes.lifetime_ms + 1));
}
