//! The packet codec handles header masking, the ordinary message, WHOAREYOU and handshake packet
//! forms, and AES-GCM sealing, following the discv5 wire spec:
//! https://github.com/ethereum/devp2p/blob/master/discv5/discv5-wire.md#packet-encoding

const std = @import("std");
const constants = @import("constants.zig");
const types = @import("../types.zig");

const Aes128 = std.crypto.core.aes.Aes128;
const Aes128Gcm = std.crypto.aead.aes_gcm.Aes128Gcm;
const protocol_id = "discv5";
const version: u16 = 1;

pub const Error = error{
    BufferTooSmall,
    InvalidAuthdata,
    InvalidFlag,
    InvalidPacket,
    InvalidProtocolId,
    UnsupportedVersion,
};

pub const Flag = enum(u8) {
    message = 0,
    whoareyou = 1,
    handshake = 2,
};

pub const StaticHeader = struct {
    flag: Flag,
    nonce: [constants.nonce_size]u8,
    authdata_size: u16,
};

pub const HandshakeAuthdata = struct {
    source_id: types.NodeId,
    id_signature: *const [constants.id_signature_size]u8,
    ephemeral_key: *const [constants.ephemeral_key_size]u8,
    enr: ?[]const u8,
};

pub const Form = union(Flag) {
    message: struct { source_id: types.NodeId },
    whoareyou: struct {
        id_nonce: [constants.id_nonce_size]u8,
        enr_sequence: u64,
    },
    handshake: HandshakeAuthdata,
};

pub const Packet = struct {
    /// The masking IV followed by the unmasked header, as AES-GCM authenticates them.
    associated_data: []const u8,
    static_header: StaticHeader,
    ciphertext: []const u8,
    form: Form,
};

pub const DecodeScratch = struct {
    associated_data: [constants.associated_data_size_max]u8 = undefined,
};

pub const DecryptScratch = struct {
    plaintext: [constants.ordinary_plaintext_size_max]u8 = undefined,
};

pub const MessageArgs = struct {
    masking_iv: *const [constants.masking_iv_size]u8,
    recipient_id: *const types.NodeId,
    nonce: *const [constants.nonce_size]u8,
    write_key: *const [16]u8,
    plaintext: []const u8,
};

pub const WhoareyouArgs = struct {
    masking_iv: *const [constants.masking_iv_size]u8,
    request_nonce: *const [constants.nonce_size]u8,
    id_nonce: *const [constants.id_nonce_size]u8,
    enr_sequence: u64,
};

pub const HandshakeAuthdataArgs = struct {
    source_id: *const types.NodeId,
    id_signature: *const [constants.id_signature_size]u8,
    ephemeral_key: *const [constants.ephemeral_key_size]u8,
    enr: []const u8,
};

/// The result borrows `raw` and `scratch`.
pub fn decode(
    raw: []const u8,
    recipient_id: *const types.NodeId,
    scratch: *DecodeScratch,
) Error!Packet {
    try validatePacketSize(raw.len);
    const masking_key = recipient_id[0..constants.masking_iv_size];
    const masking_iv = raw[0..constants.masking_iv_size];
    const static_end = constants.masking_iv_size + constants.static_header_size;
    @memcpy(scratch.associated_data[0..static_end], raw[0..static_end]);
    const static_header_bytes = scratch.associated_data[constants.masking_iv_size..static_end];
    aesCtr(masking_key, masking_iv, static_header_bytes);
    const static_header = try parseStaticHeader(static_header_bytes);
    const header_size = constants.static_header_size + @as(usize, static_header.authdata_size);
    if (header_size > constants.header_size_max) return error.InvalidAuthdata;
    const message_offset = constants.masking_iv_size + header_size;
    if (message_offset > raw.len) return error.InvalidPacket;

    // CTR cannot resume inside a block, so the whole header is unmasked again from its start.
    const header = scratch.associated_data[constants.masking_iv_size..message_offset];
    @memcpy(header, raw[constants.masking_iv_size..message_offset]);
    aesCtr(masking_key, masking_iv, header);
    const authdata = header[constants.static_header_size..];
    const ciphertext = raw[message_offset..];
    const form = try parseForm(static_header.flag, authdata, ciphertext.len);

    return .{
        .associated_data = scratch.associated_data[0..message_offset],
        .static_header = static_header,
        .ciphertext = ciphertext,
        .form = form,
    };
}

/// Decrypts a `.message` or `.handshake` packet returned by `decode` (`ciphertext.len` at least
/// `constants.gcm_tag_size` and plaintext length at most `constants.ordinary_plaintext_size_max`).
/// The result borrows `scratch`.
pub fn decrypt(
    packet: *const Packet,
    read_key: *const [16]u8,
    scratch: *DecryptScratch,
) error{DecryptionFailed}![]const u8 {
    std.debug.assert(packet.static_header.flag != .whoareyou);
    std.debug.assert(packet.ciphertext.len >= constants.gcm_tag_size);
    const plaintext_length = packet.ciphertext.len - constants.gcm_tag_size;
    std.debug.assert(plaintext_length <= constants.ordinary_plaintext_size_max);
    const ciphertext = packet.ciphertext[0..plaintext_length];
    const tag = packet.ciphertext[plaintext_length..][0..constants.gcm_tag_size].*;
    const plaintext = scratch.plaintext[0..plaintext_length];
    Aes128Gcm.decrypt(
        plaintext,
        ciphertext,
        tag,
        packet.associated_data,
        packet.static_header.nonce,
        read_key.*,
    ) catch return error.DecryptionFailed;
    return plaintext;
}

/// Returns the unmasked WHOAREYOU packet, the spec's challenge-data.
pub fn whoareyouChallengeData(args: WhoareyouArgs) [constants.whoareyou_packet_size]u8 {
    var authdata: [constants.whoareyou_authdata_size]u8 = undefined;
    @memcpy(authdata[0..constants.id_nonce_size], args.id_nonce);
    std.mem.writeInt(
        u64,
        authdata[constants.id_nonce_size..constants.whoareyou_authdata_size],
        args.enr_sequence,
        .big,
    );
    var challenge_data: [constants.whoareyou_packet_size]u8 = undefined;
    @memcpy(challenge_data[0..constants.masking_iv_size], args.masking_iv);
    writeHeader(challenge_data[constants.masking_iv_size..], .whoareyou, args.request_nonce, &authdata);
    return challenge_data;
}

/// Masks `challenge_data` into the WHOAREYOU datagram for `recipient_id`.
pub fn encodeWhoareyou(
    out: []u8,
    recipient_id: *const types.NodeId,
    challenge_data: *const [constants.whoareyou_packet_size]u8,
) Error![]u8 {
    if (out.len < constants.whoareyou_packet_size) return error.BufferTooSmall;
    const encoded = out[0..constants.whoareyou_packet_size];
    @memcpy(encoded, challenge_data);
    aesCtr(
        recipient_id[0..constants.masking_iv_size],
        challenge_data[0..constants.masking_iv_size],
        encoded[constants.masking_iv_size..],
    );
    return encoded;
}

/// Writes handshake authdata into `out`. `args.enr.len` must be at most `constants.enr_size_max`.
pub fn buildHandshakeAuthdata(
    out: *[constants.handshake_authdata_size_max]u8,
    args: HandshakeAuthdataArgs,
) []u8 {
    std.debug.assert(args.enr.len <= constants.enr_size_max);
    const authdata = out[0 .. constants.handshake_authdata_size_min + args.enr.len];
    @memcpy(authdata[0..constants.node_id_size], args.source_id);
    authdata[constants.node_id_size] = constants.id_signature_size;
    authdata[constants.node_id_size + 1] = constants.ephemeral_key_size;
    const signature_end = constants.handshake_authdata_head_size +
        constants.id_signature_size;
    @memcpy(
        authdata[constants.handshake_authdata_head_size..signature_end],
        args.id_signature,
    );
    const ephemeral_key_end = signature_end + constants.ephemeral_key_size;
    @memcpy(authdata[signature_end..ephemeral_key_end], args.ephemeral_key);
    @memcpy(authdata[ephemeral_key_end..], args.enr);
    return authdata;
}

/// Encodes a `.message` or `.handshake` packet into `out`. `flag` must not be `.whoareyou`,
/// `authdata` must be a 32-byte source ID (`.message`) or handshake authdata built by
/// `buildHandshakeAuthdata` (`.handshake`), and the total encoded packet size must be at most
/// `constants.packet_size_max`.
pub fn encodeMessage(
    out: []u8,
    flag: Flag,
    authdata: []const u8,
    args: MessageArgs,
) Error![]u8 {
    std.debug.assert(flag != .whoareyou);
    const header_size = constants.static_header_size + authdata.len;
    const message_offset = constants.masking_iv_size + header_size;
    switch (flag) {
        .message => std.debug.assert(authdata.len == constants.node_id_size),
        .handshake => std.debug.assert(authdata.len >= constants.handshake_authdata_size_min and
            authdata.len <= constants.handshake_authdata_size_max),
        .whoareyou => unreachable,
    }
    const tag_offset = message_offset + args.plaintext.len;
    const packet_size = tag_offset + constants.gcm_tag_size;
    std.debug.assert(packet_size <= constants.packet_size_max);
    if (out.len < packet_size) return error.BufferTooSmall;

    const encoded = out[0..packet_size];
    @memcpy(encoded[0..constants.masking_iv_size], args.masking_iv);
    const header = encoded[constants.masking_iv_size..message_offset];
    writeHeader(header, flag, args.nonce, authdata);
    const ciphertext = encoded[message_offset..tag_offset];
    var tag: [constants.gcm_tag_size]u8 = undefined;
    Aes128Gcm.encrypt(
        ciphertext,
        &tag,
        args.plaintext,
        encoded[0..message_offset],
        args.nonce.*,
        args.write_key.*,
    );
    @memcpy(encoded[tag_offset..], &tag);
    aesCtr(args.recipient_id[0..constants.masking_iv_size], args.masking_iv, header);
    return encoded;
}

fn parseStaticHeader(bytes: *const [constants.static_header_size]u8) Error!StaticHeader {
    if (!std.mem.eql(u8, bytes[0..protocol_id.len], protocol_id))
        return error.InvalidProtocolId;
    if (std.mem.readInt(u16, bytes[6..8], .big) != version)
        return error.UnsupportedVersion;
    const flag = std.enums.fromInt(Flag, bytes[8]) orelse return error.InvalidFlag;
    return .{
        .flag = flag,
        .nonce = bytes[9..21].*,
        .authdata_size = std.mem.readInt(u16, bytes[21..23], .big),
    };
}

fn parseForm(flag: Flag, authdata: []const u8, ciphertext_size: usize) Error!Form {
    switch (flag) {
        .message => {
            if (authdata.len != constants.node_id_size) return error.InvalidAuthdata;
            if (ciphertext_size < constants.gcm_tag_size) return error.InvalidPacket;
            return .{ .message = .{ .source_id = authdata[0..constants.node_id_size].* } };
        },
        .whoareyou => {
            if (authdata.len != constants.whoareyou_authdata_size)
                return error.InvalidAuthdata;
            if (ciphertext_size != 0) return error.InvalidPacket;
            return .{ .whoareyou = .{
                .id_nonce = authdata[0..constants.id_nonce_size].*,
                .enr_sequence = std.mem.readInt(
                    u64,
                    authdata[constants.id_nonce_size..constants.whoareyou_authdata_size],
                    .big,
                ),
            } };
        },
        .handshake => {
            if (authdata.len < constants.handshake_authdata_size_min)
                return error.InvalidAuthdata;
            if (authdata.len > constants.handshake_authdata_size_max)
                return error.InvalidAuthdata;
            if (authdata[constants.node_id_size] != constants.id_signature_size)
                return error.InvalidAuthdata;
            if (authdata[constants.node_id_size + 1] != constants.ephemeral_key_size)
                return error.InvalidAuthdata;
            if (ciphertext_size < constants.gcm_tag_size) return error.InvalidPacket;
            const signature_start = constants.handshake_authdata_head_size;
            const signature_end = signature_start + constants.id_signature_size;
            const ephemeral_key_end = signature_end + constants.ephemeral_key_size;
            return .{ .handshake = .{
                .source_id = authdata[0..constants.node_id_size].*,
                .id_signature = authdata[signature_start..][0..constants.id_signature_size],
                .ephemeral_key = authdata[signature_end..][0..constants.ephemeral_key_size],
                .enr = if (authdata.len == ephemeral_key_end) null else authdata[ephemeral_key_end..],
            } };
        },
    }
}

fn validatePacketSize(packet_size: usize) Error!void {
    if (packet_size < constants.packet_size_min) return error.InvalidPacket;
    if (packet_size > constants.packet_size_max) return error.InvalidPacket;
}

fn writeHeader(
    out: []u8,
    flag: Flag,
    nonce: *const [constants.nonce_size]u8,
    authdata: []const u8,
) void {
    const header_size = constants.static_header_size + authdata.len;
    std.debug.assert(header_size <= out.len);
    std.debug.assert(authdata.len <= std.math.maxInt(u16));
    @memcpy(out[0..protocol_id.len], protocol_id);
    std.mem.writeInt(u16, out[6..8], version, .big);
    out[8] = @backingInt(flag);
    @memcpy(out[9..21], nonce);
    std.mem.writeInt(u16, out[21..23], @intCast(authdata.len), .big);
    @memcpy(out[constants.static_header_size..header_size], authdata);
}

// Header masking is AES-128-CTR keyed by the first 16 bytes of the recipient's node ID. It hides
// the packet structure from anyone who does not know the destination node.
fn aesCtr(key: *const [16]u8, iv: *const [16]u8, bytes: []u8) void {
    std.debug.assert(bytes.len <= constants.header_size_max);
    const aes = Aes128.initEnc(key.*);
    // SAFETY: In-place bytes (`dst == src`) is safe:
    // `ctr` has no `noalias` requirement, derives the keystream solely from key and counter,
    // and reads each block/byte before overwriting it.
    //
    // See: https://codeberg.org/ziglang/zig/src/commit/be248cc1fdc3cc654f9ec8ba68514bcb93b204fe/lib/std/crypto/modes.zig#L52-L72
    std.crypto.core.modes.ctr(@TypeOf(aes), aes, bytes, bytes, iv.*, .big);
}

comptime {
    std.debug.assert(@sizeOf(Packet) <= 160);
    std.debug.assert(@sizeOf(Form) <= 96);
    std.debug.assert(@sizeOf(DecodeScratch) < 512);
    std.debug.assert(@sizeOf(DecryptScratch) < 2 * 1_024);
}

test {
    _ = @import("packet_test.zig");
}
