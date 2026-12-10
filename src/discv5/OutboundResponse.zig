//! The reply to one inbound request, staged for sending. NODES fragments are cut by encoded
//! size, so up to sixteen records go out in as few packets as fit.

const std = @import("std");
const enr = @import("identity/enr.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");

peer: types.Endpoint = undefined,
records: [types.findnode_result_max]enr.Record = undefined,
boundaries: [types.findnode_response_packets_max + 1]u8 = undefined,
encoded: u8 = 0,
body: union(enum) {
    none,
    pong: message.Pong,
    nodes: Nodes,
    talk_response: message.RequestId,
} = .none,

const Nodes = struct {
    request_id: message.RequestId,
    packet_count: u8,
};

pub const RawRecords = [types.findnode_result_max][]const u8;

const message_type_size: usize = 1;
/// One prefix byte and two length bytes cover any list inside a 1280-byte packet.
const list_prefix_size_max: usize = 3;
/// One prefix byte and at most eight ID bytes.
const request_id_size_max: usize = 1 + 8;
/// A NODES total of 1 through 16 is a single byte.
const total_size: usize = 1;

const OutboundResponse = @This();

/// The returned NODES message borrows `raw` for its record slices.
pub fn next(self: *const OutboundResponse, raw: *RawRecords) ?message.Message {
    return switch (self.body) {
        .none => null,
        .pong => |value| if (self.encoded == 0) .{ .pong = value } else null,
        .talk_response => |request_id| if (self.encoded == 0)
            .{ .talk_response = .{ .request_id = request_id, .response = &.{} } }
        else
            null,
        .nodes => |value| blk: {
            if (self.encoded == value.packet_count) break :blk null;
            std.debug.assert(self.encoded < value.packet_count);
            const start = self.boundaries[self.encoded];
            const end = self.boundaries[self.encoded + 1];
            std.debug.assert(start <= end);
            std.debug.assert(end <= self.records.len);
            break :blk .{ .nodes = .{
                .request_id = value.request_id,
                .total = value.packet_count,
                .enrs = sliceRecords(self.records[start..end], raw),
            } };
        },
    };
}

pub fn advance(self: *OutboundResponse) void {
    std.debug.assert(!self.complete());
    self.encoded += 1;
}

pub fn complete(self: *const OutboundResponse) bool {
    return switch (self.body) {
        .none => true,
        .pong, .talk_response => self.encoded == 1,
        .nodes => |value| self.encoded == value.packet_count,
    };
}

pub fn preparePong(
    self: *OutboundResponse,
    peer: types.Endpoint,
    request_id: message.RequestId,
    local_enr_sequence: u64,
) void {
    self.peer = peer;
    self.encoded = 0;
    self.body = .{ .pong = .{
        .request_id = request_id,
        .enr_sequence = local_enr_sequence,
        .recipient_ip = switch (peer.address) {
            .ip4 => |address| .{ .ip4 = address.octets },
            .ip6 => |address| .{ .ip6 = address.octets },
        },
        .recipient_port = peer.address.port(),
    } };
}

pub fn prepareTalkResponse(self: *OutboundResponse, peer: types.Endpoint, request_id: message.RequestId) void {
    self.peer = peer;
    self.encoded = 0;
    self.body = .{ .talk_response = request_id };
}

/// Cuts `records[0..record_count]` into packets. The caller fills `records` in place first.
pub fn prepareNodes(
    self: *OutboundResponse,
    peer: types.Endpoint,
    request_id: message.RequestId,
    record_count: usize,
) void {
    std.debug.assert(record_count <= types.findnode_result_max);
    self.peer = peer;
    self.encoded = 0;

    const id = request_id.slice();
    const id_size: usize = if (id.len == 1 and id[0] < 0x80) 1 else 1 + id.len;
    // NODES plaintext is `0x04 || rlp([request_id, total, [enr, ...]])`:
    //   fixed_size       = 1 (type) + 3 (outer list) + 1..9 (request_id) + 1 (total) + 3 (enr list)
    //                    = 9..17 bytes
    //   records_size_max = 1193 - fixed_size = 1176..1184 bytes
    // A list prefix is < 3 bytes only for payloads <= 255 bytes (total <= 271 bytes), so both
    // prefixes are always 3 bytes at any split and `records_size_max` is exact.
    const fixed_size = message_type_size + list_prefix_size_max + id_size + total_size +
        list_prefix_size_max;
    const records_size_max = constants.ordinary_plaintext_size_max - fixed_size;

    var packet_count: u8 = 1;
    var records_size: usize = 0;
    self.boundaries[0] = 0;
    for (self.records[0..record_count], 0..) |*record, index| {
        if (records_size + record.length > records_size_max) {
            std.debug.assert(records_size > 0);
            std.debug.assert(packet_count < types.findnode_response_packets_max);
            self.boundaries[packet_count] = @intCast(index);
            packet_count += 1;
            records_size = 0;
        }
        records_size += record.length;
    }
    self.boundaries[packet_count] = @intCast(record_count);
    self.body = .{ .nodes = .{
        .request_id = request_id,
        .packet_count = packet_count,
    } };
}

fn sliceRecords(records: []const enr.Record, raw: *RawRecords) []const []const u8 {
    for (records, raw[0..records.len]) |*record, *slice| slice.* = record.slice();
    return raw[0..records.len];
}

comptime {
    std.debug.assert(@sizeOf(OutboundResponse) <= 8 * 1_024);
    // One record always fits beside the largest fixed part, so no packet is cut empty.
    std.debug.assert(message_type_size + list_prefix_size_max + request_id_size_max + total_size +
        list_prefix_size_max + constants.enr_size_max <= constants.ordinary_plaintext_size_max);
}

test {
    _ = @import("outbound_response_test.zig");
}
