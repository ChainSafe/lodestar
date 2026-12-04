const std = @import("std");
const constants = @import("constants.zig");
const packet = @import("packet.zig");

const node_a_id = hexBytes("aaaa8419e9f49d0083561b48287df592939a8d19947d8c0ef88f2a4856a69fbb").*;
const node_b_id = hexBytes("bbbb9d047f0488c0b5a93c1c3f2d8bafc7c8ff337024a55434a0d0555de64db9").*;
const official_whoareyou = hexBytes("00000000000000000000000000000000088b3d434277464933a1ccc59f5967ad" ++
    "1d6035f15e528627dde75cd68292f9e6c27d6b66c8100a873fcbaed4e16b8d");
const official_handshake = hexBytes("00000000000000000000000000000000088b3d4342774649305f313964a39e55" ++
    "ea96c005ad521d8c7560413a7008f16c9e6d2f43bbea8814a546b7409ce783d3" ++
    "4c4f53245d08da4bb252012b2cba3f4f374a90a75cff91f142fa9be3e0a5f3ef" ++
    "268ccb9065aeecfd67a999e7fdc137e062b2ec4a0eb92947f0d9a74bfbf44dfb" ++
    "a776b21301f8b65efd5796706adff216ab862a9186875f9494150c4ae06fa4d1" ++
    "f0396c93f215fa4ef524f1eadf5f0f4126b79336671cbcf7a885b1f8bd2a5d83" ++
    "9cf8");
const official_handshake_read_key = hexBytes("4f9fac6de7567d1e3b1241dffe90f662");

test "ordinary packets round-trip without mutating input during decode" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const source_id = @as([constants.node_id_size]u8, @splat(0x22));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x33));
    const nonce = @as([constants.nonce_size]u8, @splat(0x44));
    const key = @as([16]u8, @splat(0x55));
    var raw: [constants.packet_size_max]u8 = undefined;
    const encoded = try packet.encodeOrdinary(&raw, .{
        .packet = .{
            .masking_iv = &masking_iv,
            .recipient_id = &recipient_id,
            .nonce = &nonce,
            .write_key = &key,
            .plaintext = "bounded plaintext",
        },
        .source_id = &source_id,
    });
    var before: [constants.packet_size_max]u8 = undefined;
    @memcpy(before[0..encoded.len], encoded);

    var decode_scratch: packet.DecodeScratch = .{};
    const decoded = try packet.decode(encoded, &recipient_id, &decode_scratch);
    try std.testing.expectEqualSlices(u8, before[0..encoded.len], encoded);
    try std.testing.expectEqual(packet.Flag.message, decoded.static_header.flag);
    try std.testing.expectEqual(source_id, decoded.form.message.source_id);

    var decrypt_scratch: packet.DecryptScratch = .{};
    const plaintext = try packet.decrypt(&decoded, &key, &decrypt_scratch);
    try std.testing.expectEqualSlices(u8, "bounded plaintext", plaintext);
}

test "WHOAREYOU returns the unmasked challenge data" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x22));
    const request_nonce = @as([constants.nonce_size]u8, @splat(0x33));
    const id_nonce = @as([constants.id_nonce_size]u8, @splat(0x44));
    var raw: [constants.whoareyou_packet_size]u8 = undefined;
    var challenge: [constants.whoareyou_packet_size]u8 = undefined;
    const encoded = try packet.encodeWhoareyou(&raw, .{
        .masking_iv = &masking_iv,
        .recipient_id = &recipient_id,
        .request_nonce = &request_nonce,
        .id_nonce = &id_nonce,
        .enr_sequence = 7,
    }, &challenge);
    try std.testing.expectEqualSlices(u8, &masking_iv, challenge[0..16]);
    try std.testing.expectEqualSlices(u8, "discv5", challenge[16..22]);
    try std.testing.expect(!std.mem.eql(u8, challenge[16..], encoded[16..]));

    var decode_scratch: packet.DecodeScratch = .{};
    const decoded = try packet.decode(encoded, &recipient_id, &decode_scratch);
    try std.testing.expectEqual(packet.Flag.whoareyou, decoded.static_header.flag);
    try std.testing.expectEqual(id_nonce, decoded.form.whoareyou.id_nonce);
    try std.testing.expectEqual(@as(u64, 7), decoded.form.whoareyou.enr_sequence);
}

test "handshake authdata and optional ENR round-trip" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const source_id = @as([constants.node_id_size]u8, @splat(0x22));
    const signature = @as([constants.id_signature_size]u8, @splat(0x33));
    const ephemeral_key = @as([constants.ephemeral_key_size]u8, @splat(0x44));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x55));
    const nonce = @as([constants.nonce_size]u8, @splat(0x66));
    const key = @as([16]u8, @splat(0x77));
    const enr = [_]u8{ 0x83, 'e', 'n', 'r' };
    var authdata_buffer: [constants.handshake_authdata_size_max]u8 = undefined;
    const authdata = try packet.buildHandshakeAuthdata(&authdata_buffer, .{
        .source_id = &source_id,
        .id_signature = &signature,
        .ephemeral_key = &ephemeral_key,
        .enr = &enr,
    });
    var raw: [constants.packet_size_max]u8 = undefined;
    const encoded = try packet.encodeHandshake(&raw, .{
        .packet = .{
            .masking_iv = &masking_iv,
            .recipient_id = &recipient_id,
            .nonce = &nonce,
            .write_key = &key,
            .plaintext = "handshake message",
        },
        .authdata = authdata,
    });

    var decode_scratch: packet.DecodeScratch = .{};
    const decoded = try packet.decode(encoded, &recipient_id, &decode_scratch);
    try std.testing.expectEqual(source_id, decoded.form.handshake.source_id);
    try std.testing.expectEqual(signature, decoded.form.handshake.id_signature.*);
    try std.testing.expectEqual(ephemeral_key, decoded.form.handshake.ephemeral_key.*);
    try std.testing.expectEqualSlices(u8, &enr, decoded.form.handshake.enr.?);
    raw[constants.masking_iv_size + constants.static_header_size + constants.node_id_size] ^= 1;
    try std.testing.expectError(error.InvalidAuthdata, packet.decode(encoded, &recipient_id, &decode_scratch));
}

test "authentication failure does not publish plaintext" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const source_id = @as([constants.node_id_size]u8, @splat(0x22));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x33));
    const nonce = @as([constants.nonce_size]u8, @splat(0x44));
    const key = @as([16]u8, @splat(0x55));
    const wrong_key = @as([16]u8, @splat(0x56));
    var raw: [constants.packet_size_max]u8 = undefined;
    const encoded = try packet.encodeOrdinary(&raw, .{
        .packet = .{
            .masking_iv = &masking_iv,
            .recipient_id = &recipient_id,
            .nonce = &nonce,
            .write_key = &key,
            .plaintext = "secret",
        },
        .source_id = &source_id,
    });
    var decode_scratch: packet.DecodeScratch = .{};
    const decoded = try packet.decode(encoded, &recipient_id, &decode_scratch);
    var decrypt_scratch: packet.DecryptScratch = .{};

    try std.testing.expectError(
        error.DecryptionFailed,
        packet.decrypt(&decoded, &wrong_key, &decrypt_scratch),
    );
    try std.testing.expectEqualStrings("secret", try packet.decrypt(&decoded, &key, &decrypt_scratch));
}

test "packet decode recovers after invalid framing" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x22));
    const request_nonce = @as([constants.nonce_size]u8, @splat(0x33));
    const id_nonce = @as([constants.id_nonce_size]u8, @splat(0x44));
    var raw: [constants.whoareyou_packet_size]u8 = undefined;
    _ = try packet.encodeWhoareyou(&raw, .{
        .masking_iv = &masking_iv,
        .recipient_id = &recipient_id,
        .request_nonce = &request_nonce,
        .id_nonce = &id_nonce,
        .enr_sequence = 7,
    }, null);
    raw[constants.masking_iv_size] ^= 1;
    var decode_scratch: packet.DecodeScratch = .{};

    try std.testing.expectError(
        error.InvalidProtocolId,
        packet.decode(&raw, &recipient_id, &decode_scratch),
    );
    raw[constants.masking_iv_size] ^= 1;
    const valid = try packet.decode(&raw, &recipient_id, &decode_scratch);
    try std.testing.expectEqual(@as(u64, 7), valid.form.whoareyou.enr_sequence);
}

test "packet size and handshake bounds fail before output mutation" {
    const recipient_id = @as([constants.node_id_size]u8, @splat(0x11));
    const source_id = @as([constants.node_id_size]u8, @splat(0x22));
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0x33));
    const nonce = @as([constants.nonce_size]u8, @splat(0x44));
    const key = @as([16]u8, @splat(0x55));
    const oversized = @as([constants.ordinary_plaintext_size_max + 1]u8, @splat(0));
    var raw = @as([constants.packet_size_max]u8, @splat(0xa5));
    const before = raw;

    try std.testing.expectError(error.InvalidPacket, packet.encodeOrdinary(&raw, .{
        .packet = .{
            .masking_iv = &masking_iv,
            .recipient_id = &recipient_id,
            .nonce = &nonce,
            .write_key = &key,
            .plaintext = &oversized,
        },
        .source_id = &source_id,
    }));
    try std.testing.expectEqualSlices(u8, &before, &raw);
}

test "handshake plaintext capacity accounts for the transmitted ENR" {
    try std.testing.expectEqual(
        constants.handshake_plaintext_size_max,
        try packet.handshakePlaintextCapacity(0),
    );
    try std.testing.expectEqual(
        @as(usize, 794),
        try packet.handshakePlaintextCapacity(constants.enr_size_max),
    );
    try std.testing.expectError(
        error.InvalidAuthdata,
        packet.handshakePlaintextCapacity(constants.enr_size_max + 1),
    );
}

test "decrypt opens the spec AES-GCM vector and rejects short ciphertexts" {
    // Vector from devp2p discv5-wire-test-vectors.md, also in nim-eth and @chainsafe/discv5.
    const key = hexBytes("9f2d77db7004bf8a1a85107ac686990b");
    const associated_data = hexBytes("93a7400fa0d6a694ebc24d5cf570f65d04215b6ac00757875e3f3a5f42107903");
    const ciphertext = hexBytes("a5d12a2d94b8ccb3ba55558229867dc13bfa3648");
    var decoded = packet.Packet{
        .masking_iv = associated_data[0..constants.masking_iv_size].*,
        .header = associated_data[constants.masking_iv_size..],
        .static_header = .{ .flag = .message, .nonce = hexBytes("27b5af763c446acd2749fe8e").*, .authdata_size = 0 },
        .ciphertext = ciphertext,
        .form = .{ .message = .{ .source_id = @splat(0) } },
    };
    var decrypt_scratch: packet.DecryptScratch = .{};
    try std.testing.expectEqualSlices(u8, hexBytes("01c20101"), try packet.decrypt(&decoded, key, &decrypt_scratch));

    const junk = @as([17]u8, @splat(4));
    for ([_]usize{ 0, 16, 17 }) |length| {
        errdefer std.debug.print("ciphertext length {d}\n", .{length});
        decoded.ciphertext = junk[0..length];
        try std.testing.expectError(error.DecryptionFailed, packet.decrypt(&decoded, key, &decrypt_scratch));
    }
}

test "packet decode rejects malformed datagram sizes and auth sizes" {
    var decode_scratch: packet.DecodeScratch = .{};
    const zeros = @as([constants.packet_size_max + 1]u8, @splat(0));
    // Cases from go-ethereum v5wire TestDecodeErrorsV5 and sigp/discv5 packet_decode_invalid_packet_size.
    try std.testing.expectError(error.InvalidPacket, packet.decode(zeros[0..0], &node_a_id, &decode_scratch));
    try std.testing.expectError(error.InvalidPacket, packet.decode(zeros[0..62], &node_a_id, &decode_scratch));
    try std.testing.expectError(error.InvalidProtocolId, packet.decode(zeros[0..63], &node_a_id, &decode_scratch));
    try std.testing.expectError(error.InvalidPacket, packet.decode(&zeros, &node_a_id, &decode_scratch));
    const short_handshake = official_handshake[0 .. official_handshake.len - 108];
    try std.testing.expectError(error.InvalidPacket, packet.decode(short_handshake, &node_b_id, &decode_scratch));

    const static_end = constants.masking_iv_size + constants.static_header_size;
    var bad_auth_size = official_handshake.*;
    @memcpy(bad_auth_size[0 .. static_end - 1], official_whoareyou[0 .. static_end - 1]);
    bad_auth_size[static_end - 1] = 255;
    try std.testing.expectError(error.InvalidAuthdata, packet.decode(&bad_auth_size, &node_b_id, &decode_scratch));
}

test "packet decode rejects unsupported versions and unknown flags" {
    const masking_iv = @as([constants.masking_iv_size]u8, @splat(0));
    const nonce = @as([constants.nonce_size]u8, @splat(0xff));
    const key = @as([16]u8, @splat(0));
    var raw: [constants.packet_size_max]u8 = undefined;
    const encoded = try packet.encodeOrdinary(&raw, .{
        .packet = .{
            .masking_iv = &masking_iv,
            .recipient_id = &node_b_id,
            .nonce = &nonce,
            .write_key = &key,
            .plaintext = hexBytes("01c20101"),
        },
        .source_id = &node_a_id,
    });
    var decode_scratch: packet.DecodeScratch = .{};
    const version_low = constants.masking_iv_size + 7;
    encoded[version_low] ^= 0x01 ^ 0x02;
    try std.testing.expectError(error.UnsupportedVersion, packet.decode(encoded, &node_b_id, &decode_scratch));
    encoded[version_low] ^= 0x01 ^ 0x02;
    const flag = constants.masking_iv_size + 8;
    encoded[flag] ^= 5;
    try std.testing.expectError(error.InvalidFlag, packet.decode(encoded, &node_b_id, &decode_scratch));
    encoded[flag] ^= 5;
    _ = try packet.decode(encoded, &node_b_id, &decode_scratch);
}

test "WHOAREYOU decode rejects message data and every truncation" {
    // Vector from Consensys/discovery WhoAreYouPacketTest.
    const raw = hexBytes("00000000000000000000000000000000088b3d4342774649335f313964a39e55" ++
        "ea96c005ad5286fb0239850e59482c3215abbab61bc2c7873fcbaed4e16b8c");
    var decode_scratch: packet.DecodeScratch = .{};
    const decoded = try packet.decode(raw, &node_b_id, &decode_scratch);
    try std.testing.expectEqual(@as([constants.nonce_size]u8, @splat(0xff)), decoded.static_header.nonce);
    try std.testing.expectEqual(@as([constants.id_nonce_size]u8, @splat(0xdd)), decoded.form.whoareyou.id_nonce);
    try std.testing.expectEqual(@as(u64, 1), decoded.form.whoareyou.enr_sequence);
    var encoded: [constants.whoareyou_packet_size]u8 = undefined;
    try std.testing.expectEqualSlices(u8, raw, try packet.encodeWhoareyou(&encoded, .{
        .masking_iv = &decoded.masking_iv,
        .recipient_id = &node_b_id,
        .request_nonce = &decoded.static_header.nonce,
        .id_nonce = &decoded.form.whoareyou.id_nonce,
        .enr_sequence = 1,
    }, null));

    var with_message = @as([raw.len + 32]u8, @splat(0));
    @memcpy(with_message[0..raw.len], raw);
    try std.testing.expectError(error.InvalidPacket, packet.decode(&with_message, &node_b_id, &decode_scratch));
    for (0..raw.len) |length| {
        errdefer std.debug.print("WHOAREYOU prefix length {d}\n", .{length});
        try std.testing.expectError(error.InvalidPacket, packet.decode(raw[0..length], &node_b_id, &decode_scratch));
    }
}

test "every truncation of the official handshake vector is rejected" {
    var decode_scratch: packet.DecodeScratch = .{};
    var decrypt_scratch: packet.DecryptScratch = .{};
    for (0..official_handshake.len) |length| {
        errdefer std.debug.print("handshake prefix length {d}\n", .{length});
        const decoded = packet.decode(official_handshake[0..length], &node_b_id, &decode_scratch) catch |err| {
            try std.testing.expectEqual(error.InvalidPacket, err);
            continue;
        };
        try std.testing.expectError(
            error.DecryptionFailed,
            packet.decrypt(&decoded, official_handshake_read_key, &decrypt_scratch),
        );
    }
}

fn hexBytes(comptime encoded: []const u8) *const [encoded.len / 2]u8 {
    const bytes = comptime blk: {
        @setEvalBranchQuota(10_000);
        var result: [encoded.len / 2]u8 = undefined;
        _ = std.fmt.hexToBytes(&result, encoded) catch unreachable;
        break :blk result;
    };
    return &bytes;
}
