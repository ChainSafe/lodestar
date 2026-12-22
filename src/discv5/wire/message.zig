//! RLP codec for the 6 discv5 protocol messages (PING, PONG, FINDNODE, NODES, TALKREQ,
//! TALKRESP) carried in decrypted packet payloads.
//!
//! discv5 wire spec:
//! https://github.com/ethereum/devp2p/blob/master/discv5/discv5-wire.md#protocol-messages
const std = @import("std");
const constants = @import("constants.zig");
const rlp = @import("rlp.zig");
const types = @import("../types.zig");

pub const Error = rlp.Error || error{
    InvalidMessage,
    UnsupportedMessage,
};

pub const RequestId = struct {
    bytes: [8]u8,
    length: u8,

    pub fn init(bytes: []const u8) Error!RequestId {
        if (bytes.len > 8) return error.InvalidMessage;
        var request_id = RequestId{
            .bytes = @as([8]u8, @splat(0)),
            .length = @intCast(bytes.len),
        };
        @memcpy(request_id.bytes[0..bytes.len], bytes);
        return request_id;
    }

    pub fn slice(self: *const RequestId) []const u8 {
        std.debug.assert(self.length <= self.bytes.len);
        return self.bytes[0..self.length];
    }
};

pub const RecipientIp = union(enum) {
    ip4: [4]u8,
    ip6: [16]u8,
};

pub const Ping = struct {
    request_id: RequestId,
    enr_sequence: u64,
};

pub const Pong = struct {
    request_id: RequestId,
    enr_sequence: u64,
    recipient_ip: RecipientIp,
    recipient_port: u16,
};

pub const FindNode = struct {
    request_id: RequestId,
    distances: []const u16,
};

pub const Nodes = struct {
    request_id: RequestId,
    total: u64,
    enrs: []const []const u8,
};

pub const TalkRequest = struct {
    request_id: RequestId,
    protocol: []const u8,
    request: []const u8,
};

pub const TalkResponse = struct {
    request_id: RequestId,
    response: []const u8,
};

pub const DecodeScratch = struct {
    distances: [types.distance_count]u16 = undefined,
    enrs: [types.findnode_result_max][]const u8 = undefined,
};

pub const Message = union(enum) {
    ping: Ping,
    pong: Pong,
    find_node: FindNode,
    nodes: Nodes,
    talk_request: TalkRequest,
    talk_response: TalkResponse,

    pub fn encode(self: *const Message, out: *[constants.ordinary_plaintext_size_max]u8) Error![]u8 {
        out[0] = self.code();
        var writer = rlp.Writer.init(out[1..]);
        try encodePayload(self, &writer);
        return out[0 .. 1 + writer.bytes().len];
    }

    /// Decodes a wire message. Returned slices point into `data` and `scratch`.
    pub fn decode(data: []const u8, scratch: *DecodeScratch) Error!Message {
        if (data.len == 0 or data.len > constants.ordinary_plaintext_size_max) {
            return error.InvalidMessage;
        }
        if (data[0] < 0x01 or data[0] > 0x06) return error.UnsupportedMessage;

        var list = try readMessageList(data);
        const request_id = try readRequestId(&list);
        const result: Message = switch (data[0]) {
            0x01 => .{ .ping = .{
                .request_id = request_id,
                .enr_sequence = try list.readUint(),
            } },
            0x02 => blk: {
                const enr_sequence = try list.readUint();
                const ip_bytes = try list.readBytes();
                const port = try list.readUint();
                if (port > std.math.maxInt(u16)) return error.InvalidMessage;
                break :blk .{ .pong = .{
                    .request_id = request_id,
                    .enr_sequence = enr_sequence,
                    .recipient_ip = switch (ip_bytes.len) {
                        4 => .{ .ip4 = ip_bytes[0..4].* },
                        16 => .{ .ip6 = ip_bytes[0..16].* },
                        else => return error.InvalidMessage,
                    },
                    .recipient_port = @intCast(port),
                } };
            },
            0x03 => blk: {
                var distances = try list.readList();
                var seen = std.bit_set.Static(types.distance_count).empty;
                var distances_count: usize = 0;
                while (!distances.atEnd()) {
                    const distance = try distances.readUint();
                    if (distance > types.distance_max) continue;
                    const index: usize = @intCast(distance);
                    if (seen.isSet(index)) continue;
                    seen.set(index);
                    scratch.distances[distances_count] = @intCast(distance);
                    distances_count += 1;
                }
                break :blk .{ .find_node = .{
                    .request_id = request_id,
                    .distances = scratch.distances[0..distances_count],
                } };
            },
            0x04 => blk: {
                const total = try list.readUint();
                var enrs = try list.readList();
                var enrs_count: usize = 0;
                while (!enrs.atEnd()) {
                    if (enrs_count == types.findnode_result_max) return error.InvalidMessage;
                    scratch.enrs[enrs_count] = try enrs.readRawItem();
                    enrs_count += 1;
                }
                break :blk .{ .nodes = .{
                    .request_id = request_id,
                    .total = total,
                    .enrs = scratch.enrs[0..enrs_count],
                } };
            },
            0x05 => .{ .talk_request = .{
                .request_id = request_id,
                .protocol = try list.readBytes(),
                .request = try list.readBytes(),
            } },
            0x06 => .{ .talk_response = .{
                .request_id = request_id,
                .response = try list.readBytes(),
            } },
            else => unreachable,
        };
        if (!list.atEnd()) return error.InvalidEncoding;
        return result;
    }

    pub fn requestId(self: *const Message) RequestId {
        return switch (self.*) {
            inline else => |value| value.request_id,
        };
    }

    fn code(self: *const Message) u8 {
        return switch (self.*) {
            .ping => 0x01,
            .pong => 0x02,
            .find_node => 0x03,
            .nodes => 0x04,
            .talk_request => 0x05,
            .talk_response => 0x06,
        };
    }
};

fn encodePayload(message: *const Message, writer: *rlp.Writer) Error!void {
    const message_mark = try writer.beginList();
    try writer.writeBytes(message.requestId().slice());
    switch (message.*) {
        .ping => |*ping| try writer.writeUint(ping.enr_sequence),
        .pong => |*pong| {
            try writer.writeUint(pong.enr_sequence);
            switch (pong.recipient_ip) {
                inline else => |*octets| try writer.writeBytes(octets),
            }
            try writer.writeUint(pong.recipient_port);
        },
        .find_node => |*find_node| {
            if (find_node.distances.len > types.distance_count) return error.InvalidMessage;
            const distances_mark = try writer.beginList();
            for (find_node.distances) |distance| {
                if (distance > types.distance_max) return error.InvalidMessage;
                try writer.writeUint(distance);
            }
            writer.finishList(distances_mark);
        },
        .nodes => |*nodes| {
            if (nodes.enrs.len > types.findnode_result_max) return error.InvalidMessage;
            try writer.writeUint(nodes.total);
            const enrs_mark = try writer.beginList();
            for (nodes.enrs) |enr| try writer.writeRawItem(enr);
            writer.finishList(enrs_mark);
        },
        .talk_request => |*talk_request| {
            try writer.writeBytes(talk_request.protocol);
            try writer.writeBytes(talk_request.request);
        },
        .talk_response => |*talk_response| try writer.writeBytes(talk_response.response),
    }
    writer.finishList(message_mark);
}

fn readMessageList(data: []const u8) Error!rlp.Reader {
    if (data.len < 2) return error.InvalidMessage;
    var outer = rlp.Reader.init(data[1..]);
    const list = try outer.readList();
    if (!outer.atEnd()) return error.InvalidEncoding;
    return list;
}

fn readRequestId(reader: *rlp.Reader) Error!RequestId {
    return RequestId.init(try reader.readBytes());
}

comptime {
    std.debug.assert(@sizeOf(RequestId) <= 16);
    std.debug.assert(@sizeOf(Message) <= 64);
    std.debug.assert(@sizeOf(DecodeScratch) <= 3 * 1_024);
}

test {
    _ = @import("message_test.zig");
}
