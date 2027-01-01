const std = @import("std");
const BoundedArray = @import("bounded_array").BoundedArray;
const pb = @import("../wire/protobuf.zig");
const keys = @import("../wire/keys.zig");
const varint = @import("../wire/varint.zig");
const PeerId = @import("../wire/peer_id.zig").PeerId;
const Protocol = @import("../protocol.zig").Protocol;
const Set = @import("../capabilities.zig").Set;
const Address = @import("udp").Address;
const multiaddr = @import("../wire/multiaddr.zig");

pub const frame_max = 8192;
pub const encoded_frame_max = frame_max + pb.varintLen(frame_max);
pub const frames_max = 10;
pub const aggregate_max = frame_max * frames_max;
pub const Error = pb.Error || error{ InvalidField, FrameLimit, StringLimit, OccurrenceLimit, InvalidUtf8, InvalidKey, IdentityMismatch, Finished, InvalidAddress, BufferTooSmall };

const Field = struct {
    const public_key = 1;
    const listen_addrs = 2;
    const protocols = 3;
    const observed_addr = 4;
    const protocol_version = 5;
    const agent_version = 6;
};

const Agent = BoundedArray(u8, 256);
const ProtocolVersion = BoundedArray(u8, 64);

fn validateText(bytes: []const u8, comptime limit: usize) Error!void {
    if (bytes.len > limit) return error.StringLimit;
    if (!std.unicode.utf8ValidateSlice(bytes)) return error.InvalidUtf8;
}

fn initText(comptime T: type, bytes: []const u8) Error!T {
    try validateText(bytes, T.capacity);
    var text: T = .{};
    text.appendSliceAssumeCapacity(bytes);
    return text;
}

pub const Metadata = struct {
    agent: ?Agent = null,
    protocol_version: ?ProtocolVersion = null,
    protocols: Set = .{},
};

pub const Local = struct {
    public_key: [keys.protobuf_length]u8,
    agent: Agent,
    protocol_version: ProtocolVersion,
    addresses: Addresses = .{},

    const Addresses = BoundedArray(EncodedAddress, 8);
    const EncodedAddress = BoundedArray(u8, multiaddr.binary_length_max);

    pub fn validate(agent: []const u8, version: []const u8, addresses: []const Address) Error!void {
        try validateText(agent, Agent.capacity);
        try validateText(version, ProtocolVersion.capacity);
        _ = try encodeAddresses(addresses);
    }

    pub fn init(peer: *const PeerId, agent: []const u8, version: []const u8, addresses: []const Address) Error!Local {
        const key = peer.publicKey() catch return error.InvalidKey;
        return .{
            .public_key = key.encodeProtobuf(),
            .agent = try initText(Agent, agent),
            .protocol_version = try initText(ProtocolVersion, version),
            .addresses = try encodeAddresses(addresses),
        };
    }

    pub fn setAddresses(self: *Local, addresses: []const Address) Error!void {
        self.addresses = try encodeAddresses(addresses);
    }

    fn encodeAddresses(addresses: []const Address) Error!Addresses {
        if (addresses.len > Addresses.capacity) return error.OccurrenceLimit;
        var encoded: Addresses = .{};
        const entries = encoded.unusedCapacitySlice()[0..addresses.len];
        for (addresses, entries) |address, *entry| {
            if (!address.isUsable()) return error.InvalidAddress;
            entry.* = .{};
            const addr = multiaddr.Multiaddr{ .address = address };
            const bytes = addr.encode(entry.unusedCapacitySlice()) catch return error.InvalidAddress;
            entry.resize(bytes.len) catch unreachable;
        }
        encoded.resize(entries.len) catch unreachable;
        return encoded;
    }

    pub fn encode(self: *const Local, receive: Set, observed: ?Address, out: []u8) Error![]const u8 {
        var observed_storage: [multiaddr.binary_length_max]u8 = undefined;
        const observed_bytes: ?[]const u8 = if (observed) |address|
            (multiaddr.Multiaddr{ .address = address }).encode(&observed_storage) catch return error.InvalidAddress
        else
            null;
        const version = self.protocol_version.constSlice();
        const agent = self.agent.constSlice();
        var size = pb.bytesFieldSize(Field.public_key, self.public_key.len) +
            pb.bytesFieldSize(Field.protocol_version, version.len) +
            pb.bytesFieldSize(Field.agent_version, agent.len);
        if (observed_bytes) |bytes| size += pb.bytesFieldSize(Field.observed_addr, bytes.len);
        for (self.addresses.constSlice()) |*address| {
            size += pb.bytesFieldSize(Field.listen_addrs, address.constSlice().len);
        }
        var protocols = receive.bits.iterator(.{});
        while (protocols.next()) |index| {
            size += pb.bytesFieldSize(Field.protocols, Protocol.fromIndex(@intCast(index)).id().len);
        }
        if (size > frame_max) return error.FrameLimit;
        if (out.len < pb.varintLen(size) + size) return error.BufferTooSmall;
        var writer = pb.Writer.init(out);
        writer.varint(size);
        writer.bytesField(Field.public_key, &self.public_key);
        for (self.addresses.constSlice()) |*address| writer.bytesField(Field.listen_addrs, address.constSlice());
        protocols = receive.bits.iterator(.{});
        while (protocols.next()) |index| writer.bytesField(Field.protocols, Protocol.fromIndex(@intCast(index)).id());
        if (observed_bytes) |bytes| writer.bytesField(Field.observed_addr, bytes);
        writer.bytesField(Field.protocol_version, version);
        writer.bytesField(Field.agent_version, agent);
        std.debug.assert(writer.len == pb.varintLen(size) + size);
        return writer.written();
    }
};

/// Merges protobuf fields without retaining slices into the reusable frame.
const Merge = struct {
    const fields_per_frame_max = 128;
    const fields_max = 1024;
    const protocols_max = 64;
    const protocol_id_length_max = 256;
    const address_hint_length_max = 1024;

    expected: PeerId,
    metadata: Metadata = .{},
    fields: usize = 0,
    protocols: usize = 0,

    fn visit(self: *Merge, frame_fields: *usize) Error!void {
        if (frame_fields.* == fields_per_frame_max or self.fields == fields_max) return error.FieldLimit;
        frame_fields.* += 1;
        self.fields += 1;
    }

    fn message(self: *Merge, bytes: []const u8) Error!void {
        if (bytes.len > frame_max) return error.FrameLimit;
        var reader = pb.Reader.init(bytes);
        var fields: usize = 0;
        while (!reader.atEnd()) {
            try self.visit(&fields);
            const tag = try reader.tag();
            if (tag.field == Field.protocols) {
                if (self.protocols == protocols_max) return error.OccurrenceLimit;
                self.protocols += 1;
            }
            if (tag.wire != pb.wire_len) {
                try reader.skip(tag.wire);
                continue;
            }
            const value = try reader.lenDelimited();
            switch (tag.field) {
                Field.public_key => try self.publicKey(value),
                // Address hints are not retained; frame and field budgets bound skipping them.
                Field.listen_addrs, Field.observed_addr => if (value.len > address_hint_length_max) {
                    return error.StringLimit;
                },
                Field.protocols => {
                    try validateText(value, protocol_id_length_max);
                    if (Protocol.fromId(value)) |protocol| self.metadata.protocols.insert(protocol);
                },
                Field.protocol_version => self.metadata.protocol_version = try initText(ProtocolVersion, value),
                Field.agent_version => self.metadata.agent = try initText(Agent, value),
                else => {},
            }
        }
    }

    /// The key must be the deterministic protobuf encoding the libp2p peer id spec requires.
    fn publicKey(self: *Merge, bytes: []const u8) Error!void {
        const key = keys.PublicKey.decodeProtobuf(bytes) catch return error.InvalidKey;
        const peer = PeerId.fromPublicKey(&key);
        if (!self.expected.eql(&peer)) return error.IdentityMismatch;
    }
};

pub const Decoder = struct {
    frame: [frame_max]u8 = undefined,
    merge: Merge,
    prefix: [varint.length_max]u8 = undefined,
    prefix_len: u4 = 0,
    body_len: ?usize = null,
    filled: usize = 0,
    frames: usize = 0,
    aggregate: usize = 0,
    finished: bool = false,
    failed: bool = false,

    pub fn init(peer: *const PeerId) Decoder {
        return .{ .merge = .{ .expected = peer.* } };
    }

    pub fn feed(self: *Decoder, bytes: []const u8, fin: bool) Error!void {
        if (self.finished or self.failed) return error.Finished;
        errdefer self.failed = true;
        if (bytes.len > aggregate_max + varint.length_max * frames_max) return error.FrameLimit;
        var pos: usize = 0;
        while (pos < bytes.len) {
            if (self.body_len == null) {
                if (self.frames == frames_max) return error.FrameLimit;
                self.prefix[self.prefix_len] = bytes[pos];
                self.prefix_len += 1;
                pos += 1;
                const prefix = varint.decode(self.prefix[0..self.prefix_len]) catch |err| switch (err) {
                    error.Truncated => continue,
                    error.Overflow => return error.Overflow,
                };
                if (prefix.value > frame_max or prefix.value > aggregate_max - self.aggregate) return error.FrameLimit;
                self.body_len = @intCast(prefix.value);
                self.aggregate += @intCast(prefix.value);
            }
            const len = self.body_len.?;
            const count = @min(len - self.filled, bytes.len - pos);
            @memcpy(self.frame[self.filled..][0..count], bytes[pos..][0..count]);
            self.filled += count;
            pos += count;
            if (self.filled == len) {
                try self.merge.message(self.frame[0..len]);
                self.frames += 1;
                self.body_len = null;
                self.filled = 0;
                self.prefix_len = 0;
            }
        }
        if (fin) {
            if (self.frames == 0 or self.body_len != null or self.prefix_len != 0) return error.Truncated;
            self.finished = true;
        }
    }

    pub fn result(self: *const Decoder) ?Metadata {
        return if (self.finished) self.merge.metadata else null;
    }
};

test {
    _ = @import("codec_test.zig");
}
