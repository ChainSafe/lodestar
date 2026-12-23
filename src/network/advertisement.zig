const std = @import("std");
const Address = @import("udp").Address;

pub const Endpoints = struct {
    ip4: ?[4]u8 = null,
    ip6: ?[16]u8 = null,
    udp: ?u16 = null,
    udp6: ?u16 = null,
    quic: ?u16 = null,
    quic6: ?u16 = null,
};
pub const Hints = struct {
    ip4: ?[4]u8 = null,
    ip6: ?[16]u8 = null,
    udp: ?u16 = null,
    udp6: ?u16 = null,
};
// TODO: the discovery caller must build its address-vote policy from `fixed` and the bound UDP
// listeners: learning only for a family with a listener and no fixed IP, and the fixed UDP port
// replacing the observed one.

pub const Resolved = struct {
    endpoints: Endpoints = .{},
    quic_ports: [2]?u16 = .{ null, null },
};

/// Cached endpoints are hints. An explicit IP fixes its discovery port, defaulting to the actual
/// listener port. `udp` and `quic` hold bound listeners: IPv4 at index 0 and IPv6 at index 1,
/// each with a nonzero port.
pub fn resolve(hints: ?*const Hints, fixed: *const Endpoints, quic: *const [2]?Address, udp: *const [2]?Address) error{InvalidAdvertisement}!Resolved {
    var resolved: Resolved = .{};
    const initial = hints orelse &Hints{};
    inline for (.{ .{ "ip4", "udp", "quic" }, .{ "ip6", "udp6", "quic6" } }, 0..) |fields, family| resolve_family: {
        inline for (.{ udp[family], quic[family] }) |bound| if (bound) |address| {
            std.debug.assert(address == @field(std.meta.Tag(Address), fields[0]));
            std.debug.assert(address.port() != 0);
        };
        const ip_pin = @field(fixed, fields[0]);
        const port_pin = @field(fixed, fields[1]);
        const quic_pin = @field(fixed, fields[2]);
        if (port_pin == 0 or quic_pin == 0) return error.InvalidAdvertisement;
        if (quic_pin != null and quic[family] == null) return error.InvalidAdvertisement;
        const listener = udp[family] orelse {
            if (ip_pin != null or port_pin != null or quic_pin != null) return error.InvalidAdvertisement;
            break :resolve_family;
        };
        const bound_ip = if (family == 0) listener.ip4.octets else listener.ip6.octets;
        if (ip_pin) |ip| if (!advertisable(fields[0], ip)) return error.InvalidAdvertisement;
        const hint_ip = @field(initial, fields[0]);
        const use_hint = ip_pin == null and hint_ip != null and advertisable(fields[0], hint_ip.?);
        var ip = ip_pin orelse if (use_hint) hint_ip else null;
        if (ip == null and listener.isAdvertisable()) {
            if (family == 1 and listener.ip6.interface != 0) return error.InvalidAdvertisement;
            ip = bound_ip;
        }
        resolved.quic_ports[family] = quic_pin orelse if (quic[family]) |address| address.port() else null;
        if (ip) |value| {
            @field(resolved.endpoints, fields[0]) = value;
            const hint_port = @field(initial, fields[1]);
            @field(resolved.endpoints, fields[1]) = port_pin orelse if (use_hint and hint_port != null and hint_port.? != 0) hint_port.? else listener.port();
            @field(resolved.endpoints, fields[2]) = resolved.quic_ports[family];
        }
    }
    return resolved;
}

pub fn validate(endpoints: Endpoints) error{InvalidAdvertisement}!void {
    if ((endpoints.udp != null or endpoints.quic != null) and endpoints.ip4 == null) return error.InvalidAdvertisement;
    if ((endpoints.udp6 != null or endpoints.quic6 != null) and endpoints.ip6 == null) return error.InvalidAdvertisement;
    inline for (.{ endpoints.udp, endpoints.udp6, endpoints.quic, endpoints.quic6 }) |port| if (port == 0) return error.InvalidAdvertisement;
    if (endpoints.ip4) |ip| if (!advertisable("ip4", ip)) return error.InvalidAdvertisement;
    if (endpoints.ip6) |ip| if (!advertisable("ip6", ip)) return error.InvalidAdvertisement;
}

fn advertisable(
    comptime family: []const u8,
    ip: @FieldType(@FieldType(Address, family), "octets"),
) bool {
    const address = @unionInit(Address, family, .{ .octets = ip, .port = 0 });
    return address.isAdvertisable();
}

test {
    _ = @import("advertisement_test.zig");
}
