//! An EIP-778 node record is bounded to 300 bytes. Only the identity scheme, key, IP, and UDP
//! pairs are interpreted. Every other pair is checked for order and kept as signed bytes.

const std = @import("std");
const crypto = @import("crypto.zig");
const types = @import("../types.zig");
const constants = @import("../wire/constants.zig");
const rlp = @import("../wire/rlp.zig");

const Keccak256 = std.crypto.hash.sha3.Keccak256;
const field_pairs_max: usize = constants.enr_size_max / 2;

pub const Error = rlp.Error || crypto.Error || error{
    InvalidRecord,
    TooManyFields,
    UnsupportedScheme,
};

pub const Field = struct {
    key: []const u8,
    value: Value,
    pub const Value = union(enum) { bytes: []const u8, uint: u64, raw: []const u8 };
};

/// An authenticated ENR. `init` and `initText` validate untrusted records;
/// `initTrusted` and `initFieldsTrusted` create locally signed records.
///
/// The encoded bytes are canonical. Common decoded fields are cached and must not
/// be mutated independently.
///
/// Signature validation authenticates the record, not its advertised endpoint.
pub const Record = struct {
    bytes: [constants.enr_size_max]u8,
    length: u16,
    sequence: u64,
    public_key: [33]u8,
    node_id: types.NodeId,
    ip4: ?[4]u8,
    ip6: ?[16]u8,
    udp: ?u16,
    udp6: ?u16,

    /// Encodes and signs a v4 `Record` with `sequence` and a single usable UDP endpoint.
    pub fn initTrusted(
        key_pair: *const crypto.KeyPair,
        sequence: u64,
        endpoint_value: types.Address,
    ) Error!Record {
        if (!endpoint_value.isUsable()) return error.InvalidRecord;
        const public_key = key_pair.public_key.toCompressedSec1();
        const endpoint_fields: [2]Field = switch (endpoint_value) {
            .ip4 => |*address| .{
                .{ .key = "ip", .value = .{ .bytes = &address.octets } },
                .{ .key = "udp", .value = .{ .uint = address.port } },
            },
            .ip6 => |*address| .{
                .{ .key = "ip6", .value = .{ .bytes = &address.octets } },
                .{ .key = "udp6", .value = .{ .uint = address.port } },
            },
        };

        const fields: [4]Field = .{
            .{ .key = "id", .value = .{ .bytes = "v4" } },
            endpoint_fields[0],
            .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
            endpoint_fields[1],
        };

        return initFieldsTrusted(key_pair, sequence, &fields);
    }

    /// Encodes and signs a `Record` from `sequence` and a sorted `fields` list.
    /// The fields must include `"id"` and `"secp256k1"`.
    pub fn initFieldsTrusted(
        key_pair: *const crypto.KeyPair,
        sequence: u64,
        fields: []const Field,
    ) Error!Record {
        if (fields.len > field_pairs_max) return error.TooManyFields;
        var content_buffer: [constants.enr_size_max]u8 = undefined;
        var content_writer = rlp.Writer.init(&content_buffer);
        const content = try content_writer.beginList();
        try writeGenericFields(&content_writer, sequence, fields);
        content_writer.finishList(content);
        var digest: [32]u8 = undefined;
        Keccak256.hash(content_writer.bytes(), &digest, .{});
        const signature = try crypto.sign(&digest, key_pair);
        var buffer: [constants.enr_size_max]u8 = undefined;
        var writer = rlp.Writer.init(&buffer);
        const outer = try writer.beginList();
        try writer.writeBytes(&signature);
        try writeGenericFields(&writer, sequence, fields);
        writer.finishList(outer);
        return fromSigned(writer.bytes(), key_pair);
    }

    /// Returns one encoded RLP value keyed by `key`.
    pub fn field(self: *const Record, key: []const u8) ?[]const u8 {
        // Every Record is validated by `parse` at construction, so these RLP reads cannot fail.
        var outer = rlp.Reader.init(self.slice());
        var list = outer.readList() catch unreachable;
        _ = list.readBytes() catch unreachable;
        _ = list.readUint() catch unreachable;
        for (0..field_pairs_max) |_| {
            if (list.atEnd()) return null;
            const name = list.readBytes() catch unreachable;
            const value = list.readRawItem() catch unreachable;
            switch (std.mem.order(u8, name, key)) {
                .eq => return value,
                .gt => return null,
                .lt => {},
            }
        }
        unreachable;
    }

    /// Decodes the RLP byte-string value for `key`, returning `null` if absent.
    pub fn fieldBytes(self: *const Record, key: []const u8) Error!?[]const u8 {
        return try decodeFieldBytes(self.field(key) orelse return null);
    }

    /// Parses and verifies an EIP-778 ENR (`[signature, seq, k, v, ...]`).
    ///
    /// Requires unique sorted keys and a valid signature over `rlp([seq, k, v, ...])`.
    pub fn init(data: []const u8) Error!Record {
        var record: Record = undefined;
        const parsed = try record.parse(data);
        var digest: [32]u8 = undefined;
        hashSignedPayload(parsed.signed_payload, &digest);
        const key = try crypto.verify(&digest, &parsed.signature, &record.public_key);
        record.node_id = nodeIdOf(&key);
        return record;
    }

    /// Parses `data` and derives its claimed `NodeId` without verifying the signature.
    /// Use only to filter out unwanted records before `Record.init`.
    pub fn unverifiedNodeId(data: []const u8) Error!types.NodeId {
        var record: Record = undefined;
        _ = try record.parse(data);
        const key = crypto.PublicKey.fromSec1(&record.public_key) catch return error.InvalidPublicKey;
        return nodeIdOf(&key);
    }

    /// Parses a locally signed record and checks that its `secp256k1` key matches `key_pair`
    /// without re-verifying the signature.
    fn fromSigned(data: []const u8, key_pair: *const crypto.KeyPair) Error!Record {
        var record: Record = undefined;
        _ = try record.parse(data);
        if (!std.mem.eql(u8, &record.public_key, &key_pair.public_key.toCompressedSec1()))
            return error.InvalidSignature;
        record.node_id = nodeIdOf(&key_pair.public_key);
        return record;
    }

    /// Computes the EIP-778 v4 node ID (`keccak256` of the 64-byte uncompressed secp256k1 key).
    fn nodeIdOf(key: *const crypto.PublicKey) types.NodeId {
        const uncompressed = key.toUncompressedSec1();
        var node_id: types.NodeId = undefined;
        Keccak256.hash(uncompressed[1..], &node_id, .{});
        return node_id;
    }

    /// Fills every field except `node_id`, which needs the decoded key.
    fn parse(self: *Record, data: []const u8) Error!struct { signature: [64]u8, signed_payload: []const u8 } {
        if (data.len > constants.enr_size_max) return error.InvalidRecord;
        var outer = rlp.Reader.init(data);
        var list = outer.readList() catch return error.InvalidRecord;
        if (!outer.atEnd()) return error.InvalidRecord;
        const signature = list.readBytes() catch return error.InvalidRecord;
        if (signature.len != 64) return error.InvalidRecord;
        const signed_payload = list.data[list.position..];
        self.* = .{
            .bytes = @splat(0),
            .length = @intCast(data.len),
            .sequence = list.readUint() catch return error.InvalidRecord,
            .public_key = undefined,
            .node_id = undefined,
            .ip4 = null,
            .ip6 = null,
            .udp = null,
            .udp6 = null,
        };
        @memcpy(self.bytes[0..data.len], data);

        var saw_public_key = false;
        var saw_v4 = false;
        var previous_key: ?[]const u8 = null;
        var fields: usize = 0;
        while (!list.atEnd() and fields < field_pairs_max) : (fields += 1) {
            const key = list.readBytes() catch return error.InvalidRecord;
            const value = list.readRawItem() catch return error.InvalidRecord;
            if (previous_key) |previous| {
                if (std.mem.order(u8, previous, key) != .lt) return error.InvalidRecord;
            }
            previous_key = key;
            if (std.mem.eql(u8, key, "id")) {
                const scheme = try decodeFieldBytes(value);
                if (!std.mem.eql(u8, scheme, "v4")) return error.UnsupportedScheme;
                saw_v4 = true;
            } else if (std.mem.eql(u8, key, "secp256k1")) {
                self.public_key = try decodeFieldArray(33, value);
                saw_public_key = true;
            } else if (std.mem.eql(u8, key, "ip")) {
                self.ip4 = try decodeFieldArray(4, value);
            } else if (std.mem.eql(u8, key, "ip6")) {
                self.ip6 = try decodeFieldArray(16, value);
            } else if (std.mem.eql(u8, key, "udp")) {
                self.udp = try parsePort(try decodeFieldBytes(value));
            } else if (std.mem.eql(u8, key, "udp6")) {
                self.udp6 = try parsePort(try decodeFieldBytes(value));
            }
        }
        if (!list.atEnd()) return error.TooManyFields;
        if (!saw_v4) return error.UnsupportedScheme;
        if (!saw_public_key) return error.InvalidRecord;
        return .{ .signature = signature[0..64].*, .signed_payload = signed_payload };
    }

    /// Decodes an `enr:` base64url text record and verifies it with `Record.init`.
    pub fn initText(text: []const u8) Error!Record {
        if (!std.mem.startsWith(u8, text, "enr:")) return error.InvalidRecord;
        const encoded = text[4..];
        const decoded_size = std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(encoded) catch
            return error.InvalidRecord;
        if (decoded_size > constants.enr_size_max) return error.InvalidRecord;
        var decoded: [constants.enr_size_max]u8 = undefined;
        std.base64.url_safe_no_pad.Decoder.decode(decoded[0..decoded_size], encoded) catch
            return error.InvalidRecord;
        return Record.init(decoded[0..decoded_size]);
    }

    /// Returns the canonical RLP-encoded bytes of this record.
    pub fn slice(self: *const Record) []const u8 {
        std.debug.assert(self.length <= self.bytes.len);
        return self.bytes[0..self.length];
    }

    /// Returns the Keccak-256 hash of the signed RLP content (`rlp([seq, k, v, ...])`).
    pub fn contentHash(self: *const Record) [32]u8 {
        // Every Record is validated by `parse` at construction, so these RLP reads cannot fail.
        var outer = rlp.Reader.init(self.slice());
        var fields = outer.readList() catch unreachable;
        _ = fields.readBytes() catch unreachable;
        var digest: [32]u8 = undefined;
        hashSignedPayload(fields.data[fields.position..], &digest);
        return digest;
    }

    /// Prefers the IPv4 endpoint. An IPv6 record uses `udp6` and falls back to `udp`, as the
    /// spec allows.
    pub fn endpoint(self: *const Record) ?types.Address {
        return self.endpointFor(.dual);
    }

    /// Returns the first usable endpoint supported by `mode` (IPv4 preferred over IPv6).
    pub fn endpointFor(self: *const Record, mode: types.Mode) ?types.Address {
        for (self.endpoints()) |candidate| if (candidate) |address| {
            if (mode.supports(address)) return address;
        };
        return null;
    }

    /// Returns the usable `[ip4, ip6]` UDP endpoints; IPv6 falls back to `udp` when `udp6` is
    /// absent.
    pub fn endpoints(self: *const Record) [2]?types.Address {
        var result: [2]?types.Address = .{ null, null };
        if (self.ip4) |ip| if (self.udp) |port| {
            const candidate: types.Address = .{ .ip4 = .{ .octets = ip, .port = port } };
            if (candidate.isUsable()) result[0] = candidate;
        };
        if (self.ip6) |ip| if (self.udp6 orelse self.udp) |port| {
            const candidate: types.Address = .{ .ip6 = .{ .octets = ip, .port = port } };
            if (candidate.isUsable()) result[1] = candidate;
        };
        return result;
    }
};

/// Writes `sequence` followed by `fields` into `writer`, rejecting unsorted or duplicate keys.
fn writeGenericFields(writer: *rlp.Writer, sequence: u64, fields: []const Field) Error!void {
    try writer.writeUint(sequence);
    var previous: ?[]const u8 = null;
    for (fields) |field_value| {
        if (previous) |key| {
            if (std.mem.order(u8, key, field_value.key) != .lt) return error.InvalidRecord;
        }
        previous = field_value.key;
        try writer.writeBytes(field_value.key);
        switch (field_value.value) {
            .bytes => |value| try writer.writeBytes(value),
            .uint => |value| try writer.writeUint(value),
            .raw => |value| try writer.writeRawItem(value),
        }
    }
}

/// Decodes a single RLP byte string with no trailing bytes.
fn decodeFieldBytes(encoded: []const u8) Error![]const u8 {
    var reader = rlp.Reader.init(encoded);
    const decoded = reader.readBytes() catch return error.InvalidRecord;
    if (!reader.atEnd()) return error.InvalidRecord;
    return decoded;
}

/// Decodes a single RLP byte string of exact length `size`.
fn decodeFieldArray(comptime size: usize, encoded: []const u8) Error![size]u8 {
    const decoded = try decodeFieldBytes(encoded);
    if (decoded.len != size) return error.InvalidRecord;
    return decoded[0..size].*;
}

/// Parses a canonical big-endian UDP port integer (0..2 bytes, no leading zeros).
fn parsePort(bytes: []const u8) Error!u16 {
    if (bytes.len > 2 or (bytes.len > 0 and bytes[0] == 0)) return error.InvalidRecord;
    return std.mem.readVarInt(u16, bytes, .big);
}

/// Hashes the signed ENR content (`rlp([seq, k, v, ...])`) into `digest`, rebuilding the RLP
/// list prefix for `payload` without the signature.
fn hashSignedPayload(payload: []const u8, digest: *[32]u8) void {
    std.debug.assert(payload.len <= constants.enr_size_max);
    var prefix: [rlp.prefix_size_max]u8 = undefined;
    const prefix_length = rlp.listPrefix(&prefix, payload.len);
    var hasher = Keccak256.init(.{});
    hasher.update(prefix[0..prefix_length]);
    hasher.update(payload);
    hasher.final(digest);
}

comptime {
    // What goes over the wire is the raw record of 300 bytes, but we cache
    // additional data (108 bytes). There is a 40 byte overhead to round to
    // the cache-line boundary (7 * 64 = 448).
    std.debug.assert(@sizeOf(Record) <= 448);
}

test {
    _ = @import("enr_test.zig");
}
