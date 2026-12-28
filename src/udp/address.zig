const std = @import("std");

/// Address families a node binds.
pub const Mode = enum {
    ip4,
    ip6,
    dual,

    pub fn supports(self: Mode, address: Address) bool {
        return switch (address) {
            .ip4 => self != .ip6,
            .ip6 => self != .ip4,
        };
    }
};

/// Endpoint address shared by discovery and QUIC. Addresses on different IPv6 interfaces
/// are distinct endpoints. IPv6 flow information does not identify an endpoint, so we omit it.
///
/// We keep this separate from `std.Io.net.IpAddress` so comparisons and hash-map lookups
/// agree. The standard type's `eql` ignores the IPv6 interface, while `AutoHashMap` includes
/// both interface and flow information.
pub const Address = union(enum) {
    ip4: struct {
        octets: [4]u8,
        port: u16,
    },
    ip6: struct {
        octets: [16]u8,
        port: u16,
        interface: u32 = 0,
    },

    pub const unspecified: Address = .{ .ip4 = .{ .octets = .{ 0, 0, 0, 0 }, .port = 0 } };

    pub fn port(self: Address) u16 {
        return switch (self) {
            .ip4 => |value| value.port,
            .ip6 => |value| value.port,
        };
    }

    /// Basic remote-endpoint eligibility; consumers still apply relay and admission policy.
    /// Construction does not imply usability: listeners and placeholders may be unspecified.
    pub fn isUsable(self: Address) bool {
        if (self == .ip6 and isIp4Mapped(self.ip6.octets)) return false;
        return switch (self) {
            inline else => |value| value.port != 0 and !std.mem.allEqual(u8, &value.octets, 0),
        };
    }

    /// std reads any "::ffff:" prefix as an IPv4-mapped address and rejects hex groups after it,
    /// while its formatter spells such addresses that way. Naming the leading zero group routes
    /// them through the general parser.
    pub fn parseIpText(text: []const u8, port_number: u16) error{InvalidAddress}!std.Io.net.IpAddress {
        const mapped_prefix = "::ffff:";
        if (std.ascii.startsWithIgnoreCase(text, mapped_prefix) and std.mem.findScalar(u8, text, '.') == null) {
            var spelled: [64]u8 = undefined;
            if (text.len + 1 > spelled.len) return error.InvalidAddress;
            spelled[0] = '0';
            @memcpy(spelled[1..][0..text.len], text);
            return std.Io.net.IpAddress.parse(spelled[0 .. text.len + 1], port_number) catch error.InvalidAddress;
        }
        return std.Io.net.IpAddress.parse(text, port_number) catch error.InvalidAddress;
    }

    pub fn isIp4Mapped(ip: [16]u8) bool {
        return std.mem.allEqual(u8, ip[0..10], 0) and ip[10] == 0xff and ip[11] == 0xff;
    }

    pub fn isIp6LinkLocal(ip: [16]u8) bool {
        return ip[0] == 0xfe and ip[1] & 0xc0 == 0x80;
    }

    /// LAN contacts do not need routing diversity quotas. This does not change relay scope
    /// or the distinct-subnet requirement for address observations.
    pub fn isLan(self: Address) bool {
        if (!self.isUsable()) return false;
        return switch (self.class()) {
            .private, .loopback, .link_local => true,
            .public, .invalid => false,
        };
    }

    /// Groups discovery contacts by IPv4 /24 or IPv6 /48, the longest globally routed prefixes,
    /// ignoring ports and interface scopes. `AddressPrefix` is the narrower /32 or /64 grouping.
    pub fn sameRoutedSubnet(self: Address, other: Address) bool {
        return switch (self) {
            .ip4 => |ip| other == .ip4 and std.mem.eql(u8, ip.octets[0..3], other.ip4.octets[0..3]),
            .ip6 => |ip| other == .ip6 and std.mem.eql(u8, ip.octets[0..6], other.ip6.octets[0..6]),
        };
    }

    pub fn relayAllowed(source: Address, candidate: Address) bool {
        const source_class = source.class();
        if (source_class == .invalid) return false;
        return switch (candidate.class()) {
            .invalid => false,
            .public => true,
            .loopback => source_class == .loopback,
            .private, .link_local => source_class != .public,
        };
    }

    /// Whether this IP may be announced to peers; the port is not checked. IPv6 link-local is
    /// excluded because its interface scope is local to this host, so peers cannot use it.
    pub fn isAdvertisable(self: Address) bool {
        return switch (self.class()) {
            .invalid => false,
            .link_local => self == .ip4,
            .public, .private, .loopback => true,
        };
    }

    fn class(self: Address) enum { invalid, public, private, loopback, link_local } {
        switch (self) {
            .ip4 => |value| {
                const ip = value.octets;
                if (ip[0] == 0 or ip[0] >= 224) return .invalid;
                if (ip[0] == 127) return .loopback;
                if (ip[0] == 169 and ip[1] == 254) return .link_local;
                if (ip[0] == 10 or
                    (ip[0] == 100 and ip[1] >= 64 and ip[1] <= 127) or
                    (ip[0] == 172 and ip[1] >= 16 and ip[1] <= 31) or
                    (ip[0] == 192 and ip[1] == 168)) return .private;
            },
            .ip6 => |value| {
                const ip = value.octets;
                if (ip[0] == 0xff) return .invalid;
                if (std.mem.allEqual(u8, ip[0..15], 0) and ip[15] == 1) return .loopback;
                if (isIp4Mapped(ip)) return .invalid;
                if (std.mem.allEqual(u8, ip[0..12], 0)) return .invalid;
                if (isIp6LinkLocal(ip)) return .link_local;
                if (ip[0] & 0xfe == 0xfc or
                    (ip[0] == 0xfe and ip[1] & 0xc0 == 0xc0)) return .private;
            },
        }
        return .public;
    }

    pub fn normalized(self: *const Address) Address {
        if (self.* == .ip6 and isIp4Mapped(self.ip6.octets))
            return .{ .ip4 = .{ .octets = self.ip6.octets[12..16].*, .port = self.ip6.port } };
        return self.*;
    }

    /// Normalizes socket input: mapped IPv6 becomes IPv4 and IPv6 flow information is discarded.
    /// ENR and multiaddr consumers instead reject mapped IPv6 as an advertised IPv6 endpoint.
    pub fn fromNetwork(address: std.Io.net.IpAddress) Address {
        const endpoint: Address = switch (address) {
            .ip4 => |ip| .{ .ip4 = .{ .octets = ip.bytes, .port = ip.port } },
            .ip6 => |ip| .{ .ip6 = .{ .octets = ip.bytes, .port = ip.port, .interface = ip.interface.index } },
        };
        return endpoint.normalized();
    }

    pub fn toNetwork(self: Address) std.Io.net.IpAddress {
        return switch (self) {
            .ip4 => |ip| .{ .ip4 = .{ .bytes = ip.octets, .port = ip.port } },
            .ip6 => |ip| .{ .ip6 = .{ .bytes = ip.octets, .port = ip.port, .flow = 0, .interface = .{ .index = ip.interface } } },
        };
    }

    pub fn eql(self: Address, other: Address) bool {
        return std.meta.eql(self, other);
    }
};

test {
    _ = @import("address_test.zig");
}
