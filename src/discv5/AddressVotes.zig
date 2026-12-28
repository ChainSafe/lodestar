//! Per-family (IPv4 and IPv6) fixed-capacity vote tables that infer our external IP and UDP port
//! from the endpoints peers echo back in PONG replies.
//!
//! Each table holds up to 200 live votes (5-minute lifetime, one vote per node ID and routed
//! subnet: IPv4 /24 or IPv6 /48) and reports the clear leader once it reaches `quorum`. The
//! caller decides which PONGs may vote.
const std = @import("std");
const types = @import("types.zig");
const message = @import("wire/message.zig");

pub const capacity = 200;
pub const quorum = 10;
pub const lifetime_ms: u64 = 300_000;

tables: [2]Table = .{ .{}, .{} },

pub const Policy = struct { enabled: bool = false, fixed_port: ?u16 = null };

/// The address one source saw us at, until the vote expires.
const Vote = struct {
    peer: types.Endpoint,
    observed: types.Address,
    expires_ms: u64,
};
/// The policy and votes for one address family.
const Table = struct {
    policy: Policy = .{},
    votes: [capacity]?Vote = @splat(null),
};
const AddressVotes = @This();

pub fn init(self: *AddressVotes, policy: [2]Policy) void {
    self.* = .{};
    for (&self.tables, policy) |*table, value| {
        std.debug.assert(value.fixed_port == null or value.fixed_port.? != 0);
        table.policy = value;
    }
}

pub fn count(self: *const AddressVotes, family: usize, now_ms: u64) usize {
    var live: usize = 0;
    for (&self.tables[family].votes) |*slot| if (slot.*) |vote| {
        live += @intFromBool(vote.expires_ms > now_ms);
    };
    return live;
}

/// Records the address `peer` saw us at and returns the address with the most live votes once it
/// holds at least `quorum` of them, as geth's IPTracker does. A tie returns null.
/// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/netutil/iptrack.go#L77-L95
pub fn observe(self: *AddressVotes, peer: *const types.Endpoint, pong: *const message.Pong, now_ms: u64) ?types.Address {
    const table = &self.tables[index(peer.address)];
    if (!table.policy.enabled or pong.recipient_port == 0) return null;
    const reported: types.Address = switch (pong.recipient_ip) {
        .ip4 => |ip| .{ .ip4 = .{ .octets = ip, .port = table.policy.fixed_port orelse pong.recipient_port } },
        .ip6 => |ip| .{ .ip6 = .{ .octets = ip, .port = table.policy.fixed_port orelse pong.recipient_port } },
    };
    const observed = reported.normalized();
    if (index(observed) != index(peer.address) or !observed.isUsable() or !peer.address.relayAllowed(observed)) return null;
    if (observed == .ip6 and types.Address.isIp6LinkLocal(observed.ip6.octets)) return null;
    replace(table, &.{ .peer = peer.*, .observed = observed, .expires_ms = now_ms +| lifetime_ms }, now_ms);

    var best: ?types.Address = null;
    var best_votes: usize = 0;
    var tied = false;
    for (&table.votes) |*slot| if (slot.*) |vote| {
        if (vote.expires_ms <= now_ms) continue;
        var votes: usize = 0;
        for (&table.votes) |*other| if (other.*) |counted| {
            votes += @intFromBool(counted.expires_ms > now_ms and counted.observed.eql(vote.observed));
        };
        if (votes > best_votes) {
            best = vote.observed;
            best_votes = votes;
            tied = false;
        } else if (votes == best_votes and !best.?.eql(vote.observed)) {
            tied = true;
        }
    };
    return if (best_votes >= quorum and !tied) best else null;
}

fn replace(table: *Table, vote: *const Vote, now_ms: u64) void {
    var available: ?usize = null;
    var oldest: usize = 0;
    var oldest_expiry: u64 = std.math.maxInt(u64);
    for (&table.votes, 0..) |*slot, i| {
        if (slot.*) |*existing| {
            if (existing.expires_ms <= now_ms or collides(&existing.peer, &vote.peer)) {
                slot.* = null;
            } else if (existing.expires_ms < oldest_expiry) {
                oldest = i;
                oldest_expiry = existing.expires_ms;
            }
        }
        if (slot.* == null and available == null) available = i;
    }
    table.votes[available orelse oldest] = vote.*;
}

fn collides(a: *const types.Endpoint, b: *const types.Endpoint) bool {
    if (std.mem.eql(u8, &a.node_id, &b.node_id)) return true;
    return a.address.sameRoutedSubnet(b.address);
}

fn index(address: types.Address) usize {
    return if (address == .ip4) 0 else 1;
}

test {
    _ = @import("address_votes_test.zig");
}
