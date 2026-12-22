//! Every layer shares the node identity, distance arithmetic, endpoint addresses, and protocol
//! constants defined here.

const std = @import("std");

pub const NodeId = [32]u8;

pub const distance_max: u16 = 256;
pub const distance_count: usize = distance_max + 1;
pub const findnode_result_max: usize = 16;
pub const findnode_response_packets_max: u8 = 16;

pub const Address = @import("udp").Address;
pub const Mode = @import("udp").SocketPair.Mode;

pub const Endpoint = struct {
    node_id: NodeId,
    address: Address,

    pub fn eql(self: *const Endpoint, other: *const Endpoint) bool {
        return std.mem.eql(u8, &self.node_id, &other.node_id) and self.address.eql(other.address);
    }
};

/// Why a datagram was not acted on. Admission pressure does not establish peer misconduct.
pub const RejectReason = enum {
    oversized_datagram,
    malformed_packet,
    malformed_message,
    invalid_record,
    unexpected_handshake,
    invalid_handshake,
    unexpected_challenge,
    unsolicited_response,
    invalid_response,
    duplicate_response,
    admission_limited,
};

/// Returns the log2 XOR distance, which is 0 for equal IDs and 256 when the top bits differ.
pub fn logDistance(left: *const NodeId, right: *const NodeId) u16 {
    return 256 - @as(u16, @clz(std.mem.readInt(u256, left, .big) ^ std.mem.readInt(u256, right, .big)));
}

/// Returns true when `left` is strictly closer to `target` than `right`.
pub fn xorCloser(left: *const NodeId, right: *const NodeId, target: *const NodeId) bool {
    const target_value = std.mem.readInt(u256, target, .big);
    return std.mem.readInt(u256, left, .big) ^ target_value < std.mem.readInt(u256, right, .big) ^ target_value;
}

/// Keeps `out[0..length]` ordered by XOR distance to `target`, dropping the farthest when full.
/// `T` is any struct with a `peer: Endpoint`.
pub fn insertClosest(
    comptime T: type,
    out: []*const T,
    length: usize,
    item: *const T,
    target: *const NodeId,
) usize {
    std.debug.assert(length <= out.len);
    var position: usize = 0;
    while (position < length and !xorCloser(&item.peer.node_id, &out[position].peer.node_id, target)) {
        position += 1;
    }
    if (position == out.len) return length;
    const new_length = @min(length + 1, out.len);
    @memmove(out[position + 1 .. new_length], out[position .. new_length - 1]);
    out[position] = item;
    return new_length;
}

test {
    _ = @import("types_test.zig");
}
