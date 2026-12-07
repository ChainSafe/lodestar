const std = @import("std");
const crypto = @import("crypto.zig");
const enr = @import("enr.zig");
const types = @import("../types.zig");
const rlp_mod = @import("../wire/rlp.zig");

test "ENR content hash identifies signed fields independently of signature nonce" {
    const key = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{1}));
    const original = try enr.Record.create(&key, 7, .{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = 9000 } });
    const digest = try original.contentHash();
    var signature = try key.signPrehashed(digest, @splat(1));
    const scalar = std.crypto.ecc.Secp256k1.scalar;
    if (std.mem.readInt(u256, &signature.s, .big) > scalar.field_order / 2) {
        signature.s = try scalar.neg(signature.s, .big);
    }
    var outer = rlp_mod.Reader.init(original.slice());
    var fields = try outer.readList();
    const old_signature = try fields.readBytes();
    const offset = @intFromPtr(old_signature.ptr) - @intFromPtr(original.bytes[0..].ptr);
    const signature_bytes = signature.toBytes();
    try std.testing.expect(!std.mem.eql(u8, old_signature, &signature_bytes));
    var encoded = original.bytes;
    @memcpy(encoded[offset..][0..signature_bytes.len], &signature_bytes);
    const resigned = try enr.Record.init(encoded[0..original.length]);
    try std.testing.expectEqual(digest, try resigned.contentHash());
    const updated = try enr.Record.create(&key, 8, original.endpoint().?);
    try std.testing.expect(!std.mem.eql(u8, &digest, &try updated.contentHash()));
}

test "EIP-778 record validates signature identity and endpoint" {
    const text =
        "enr:-IS4QHCYrYZbAKWCBRlAy5zzaDZXJBGkcnh4MHcBFZntXNFrdvJjX04jRzjzCBOo" ++
        "nrkTfj499SZuOh8R33Ls8RRcy5wBgmlkgnY0gmlwhH8AAAGJc2VjcDI1NmsxoQPK" ++
        "Y0yuDUmstAHYpMa2_oxVtw0RW_QAdpzBQA8yWM0xOIN1ZHCCdl8";
    const record = try enr.Record.initText(text);
    const expected_id = hexBytes(
        32,
        "a448f24c6d18e575453db13171562b71999873db5b286df957af199ec94617f7",
    );
    try std.testing.expectEqual(@as(u64, 1), record.sequence);
    try std.testing.expectEqual(expected_id, record.node_id);
    for (record.bytes[record.length..]) |byte| {
        try std.testing.expectEqual(@as(u8, 0), byte);
    }
    try std.testing.expectEqual(
        types.Address{ .ip4 = .{
            .octets = .{ 127, 0, 0, 1 },
            .port = 30_303,
        } },
        record.endpoint().?,
    );

    var tampered = record.bytes;
    tampered[record.length - 1] ^= 1;
    try std.testing.expectError(
        error.InvalidSignature,
        enr.Record.init(tampered[0..record.length]),
    );
}

test "EIP-778 record accepts unknown list values" {
    const text =
        "enr:-Ku4QB83BHEIa8uU6Q932c7EddcaxbDY-LlL_71dkEaHP3rPL4old52mYB8Oy-" ++
        "CuCrFKPiCcKpHFRFZ6jps6UmK7s82GAZ7PBP-ug2V0aMfGhAfJRi6AgmlkgnY0" ++
        "gmlwhKRGnbyJc2VjcDI1NmsxoQPNpMD5QcpDsSXoH4DyuU0vZoPAcrqYb8kD" ++
        "hpsh_hgmD4RzbmFwwIN0Y3CCdl2DdWRwgqBjhHVkcDaCdl0";
    const record = try enr.Record.initText(text);
    try std.testing.expectEqual(
        types.Address{ .ip4 = .{ .octets = .{ 164, 70, 157, 188 }, .port = 41_059 } },
        record.endpoint().?,
    );
}

test "EIP-778 record creation round-trips IPv4 and IPv6 endpoints" {
    const key_pair = try crypto.keyPairFromSecret(&(@as([32]u8, @splat(0x42))));
    const endpoints = [_]types.Address{
        .{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = 9_000 } },
        .{ .ip6 = .{
            .octets = .{ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 },
            .port = 9_001,
        } },
    };
    for (endpoints) |endpoint| {
        const record = try enr.Record.create(&key_pair, 7, endpoint);
        try std.testing.expectEqualDeep(record, try enr.Record.init(record.slice()));
        try std.testing.expectEqual(@as(u64, 7), record.sequence);
        try std.testing.expectEqual(endpoint, record.endpoint().?);
        try std.testing.expectEqual(
            crypto.compressedPublicKey(&key_pair),
            record.public_key,
        );
    }

    try std.testing.expectError(
        error.InvalidRecord,
        enr.Record.create(
            &key_pair,
            1,
            .{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = 0 } },
        ),
    );
}

fn hexBytes(comptime length: usize, comptime encoded: []const u8) [length]u8 {
    var result: [length]u8 = undefined;
    _ = std.fmt.hexToBytes(&result, encoded) catch unreachable;
    return result;
}

test "ENR generic fields preserve signed extensions and exact record boundary" {
    const key = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{1}));
    const public_key = crypto.compressedPublicKey(&key);
    const fields = [_]enr.Field{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "x", .value = .{ .raw = &.{0xc0} } },
    };
    const record = try enr.Record.createFields(&key, 7, &fields);
    try std.testing.expectEqualDeep(record, try enr.Record.init(record.slice()));
    try std.testing.expectEqualSlices(u8, &.{0xc0}, (try record.field("x")).?);
    try std.testing.expect((try record.field("missing")) == null);
    var changed = record;
    changed.bytes[changed.length - 1] = 0x80;
    try std.testing.expectError(error.InvalidSignature, enr.Record.init(changed.slice()));
    const other = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{2}));
    try std.testing.expectError(error.InvalidSignature, enr.Record.createFields(&other, 7, &fields));

    var padding: [200]u8 = @splat(1);
    var padded = fields;
    padded[2].value = .{ .bytes = padding[0..177] };
    const full = try enr.Record.createFields(&key, 7, &padded);
    try std.testing.expectEqual(@as(usize, 300), full.slice().len);
    padded[2].value = .{ .bytes = padding[0..178] };
    try std.testing.expectError(error.BufferTooSmall, enr.Record.createFields(&key, 7, &padded));
    try std.testing.expectError(error.InvalidRecord, enr.Record.createFields(&key, 7, &.{ fields[1], fields[0] }));
    try std.testing.expectError(error.InvalidRecord, enr.Record.createFields(&key, 7, &.{ fields[0], fields[0], fields[1] }));
}

test "ENR mapped IPv6 remains signed content but is not an operational endpoint" {
    const key = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{1}));
    const public_key = crypto.compressedPublicKey(&key);
    const mapped = @as([10]u8, @splat(0)) ++ [_]u8{ 0xff, 0xff, 192, 0, 2, 1 };
    const fields = [_]enr.Field{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 192, 0, 2, 2 } } },
        .{ .key = "ip6", .value = .{ .bytes = &mapped } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9000 } },
        .{ .key = "udp6", .value = .{ .uint = 9001 } },
    };
    const record = try enr.Record.createFields(&key, 7, &fields);
    const parsed = try enr.Record.init(record.slice());
    try std.testing.expectEqualSlices(u8, record.slice(), parsed.slice());
    try std.testing.expectEqualSlices(u8, &mapped, (try parsed.fieldBytes("ip6")).?);
    try std.testing.expectEqual(try record.contentHash(), try parsed.contentHash());
    try std.testing.expectEqualDeep(types.Address{ .ip4 = .{ .octets = .{ 192, 0, 2, 2 }, .port = 9000 } }, parsed.endpointFor(.dual).?);
    try std.testing.expectEqual(null, parsed.endpoints()[1]);
    try std.testing.expectEqual(null, parsed.endpointFor(.ip6));
    const no_fallback = try enr.Record.createFields(&key, 7, &.{ fields[0], fields[2], fields[3], fields[4], fields[5] });
    try std.testing.expectEqual(null, no_fallback.endpoint());
}

test "ENR generic raw extensions validate nested canonical RLP before signing" {
    const key = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{2}));
    const public_key = crypto.compressedPublicKey(&key);
    var fields = [_]enr.Field{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "x", .value = .{ .raw = &.{0xc0} } },
    };
    for ([_][]const u8{ &.{ 0xc1, 0xff }, &.{ 0xc2, 0xc1, 0xb8 }, &.{ 0xc2, 0x81, 0x01 }, &.{ 0xc3, 0xb8, 0x01, 0x80 }, &.{ 0xc3, 0xb9, 0, 56 }, &.{ 0xc2, 0xc2, 0x80 }, &.{ 0xc0, 0x80 } }) |raw| {
        fields[2].value = .{ .raw = raw };
        try std.testing.expectError(error.InvalidRecord, enr.Record.createFields(&key, 1, &fields));
    }
    for ([_][]const u8{ &.{0xc0}, &.{ 0xc4, 0xc2, 0x01, 0x80, 0xc0 }, &.{ 0xc3, 0xc2, 0xc1, 0x80 } }) |raw| {
        fields[2].value = .{ .raw = raw };
        const record = try enr.Record.createFields(&key, 1, &fields);
        try std.testing.expectEqualSlices(u8, raw, (try record.field("x")).?);
    }
}

// Literal signed malformed record retained from the independent review probe.
test "ENR verified record rejects signed malformed nested extension" {
    const bytes = hexBytes(122, "f878b840814e3ece4bf074b9bacac98322a3e4b6fe737c48105d59cf7a756fdf21e0cf9b6a0af549bad074a4c16948d4caa6d8d8529d383be1cc0d7bdbaa16d975c697380182696482763489736563703235366b31a102c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee578c1ff");
    try std.testing.expectError(error.InvalidRecord, enr.Record.init(&bytes));
}

test "ENR nested raw extension reaches exact size bound without recursive parsing" {
    const rlp = @import("../wire/rlp.zig");
    var nested: [300]u8 = undefined;
    nested[0] = 0xc0;
    var length: usize = 1;
    for (0..115) |_| {
        var scratch: [300]u8 = undefined;
        var writer = rlp.Writer.init(&scratch);
        const mark = try writer.beginList();
        try writer.writeRawItem(nested[0..length]);
        writer.finishList(mark);
        length = writer.bytes().len;
        @memcpy(nested[0..length], writer.bytes());
    }
    try std.testing.expectEqual(@as(usize, 176), length);
    var extension: [300]u8 = undefined;
    var writer = rlp.Writer.init(&extension);
    const mark = try writer.beginList();
    try writer.writeRawItem(nested[0..length]);
    try writer.writeBytes(&.{});
    writer.finishList(mark);
    try std.testing.expectEqual(@as(usize, 179), writer.bytes().len);
    const key = try crypto.keyPairFromSecret(&(@as([31]u8, @splat(0)) ++ .{2}));
    const public_key = crypto.compressedPublicKey(&key);
    const record = try enr.Record.createFields(&key, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "x", .value = .{ .raw = writer.bytes() } },
    });
    try std.testing.expectEqual(@as(usize, 300), record.slice().len);
    try std.testing.expectEqualSlices(u8, writer.bytes(), (try record.field("x")).?);
}

// Bootnodes from @chainsafe/discv5 test/e2e/mainnetBootnodes.test.ts and packages/cli/src/networks.
test "real-world bootnode ENRs decode with their advertised endpoints" {
    for (bootnodes, 0..) |bootnode, index| {
        errdefer std.debug.print("bootnode {d}: {s}\n", .{ index, bootnode.text });
        const record = try enr.Record.initText(bootnode.text);
        const endpoints = record.endpoints();
        try std.testing.expectEqual(try address(bootnode.ip4, bootnode.udp), endpoints[0].?);
        if (bootnode.ip6) |ip6| {
            try std.testing.expectEqual(try address(ip6, bootnode.udp6), endpoints[1].?);
        } else {
            try std.testing.expectEqual(null, endpoints[1]);
        }
    }
}

// Records from Consensys/discovery NodeRecordTest.java and NodesMessageTest.java.
test "Teku records keep signed eth, eth2 and quic fields beside their endpoints" {
    const eth2 = try enr.Record.initText("enr:-KK4QH0RsNJmIG0EX9LSnVxMvg-CAOr3ZFF92hunU63uE7wcYBjG1cFbUTvEa5G_4nDJkRhUq9q2ck9xY-VX1RtBsruBtIRldGgykIL0pysBABAg__________-CaWSCdjSCaXCEEnXQ0YlzZWNwMjU2azGhA1grTzOdMgBvjNrk-vqWtTZsYQIi0QawrhoZrsn5Hd56g3RjcIIjKIN1ZHCCIyg");
    try std.testing.expectEqual(@as(u64, 180), eth2.sequence);
    try std.testing.expectEqual(try address("18.117.208.209", 9000), eth2.endpoint().?);
    try std.testing.expectEqualSlices(u8, &hexBytes(16, "82f4a72b01001020ffffffffffffffff"), (try eth2.fieldBytes("eth2")).?);

    const quic = try enr.Record.initText("enr:-MS4QEyTlybz9KMHKN7pXHOvlD8Q1muUXN7mbeUCPjSyKOEYScKDpmkaxxuE8DOC-YlCIqweCQpEw8uLG4s4z0huDAEUh2F0dG5ldHOIAAAAAAAGAACEZXRoMpBprg6ZBQFwAP__________gmlkgnY0gmlwhIjzqrKEcXVpY4IjKYlzZWNwMjU2azGhA-tFvPZaDfibme3y3o9xderqssFhY1Pnjw6AwqwreQz7iHN5bmNuZXRzAIN0Y3CCIyiDdWRwgiMo");
    try std.testing.expectEqual(@as(u64, 20), quic.sequence);
    try std.testing.expectEqual(try address("136.243.170.178", 9000), quic.endpoint().?);
    try std.testing.expectEqualSlices(u8, &.{ 0x23, 0x29 }, (try quic.fieldBytes("quic")).?);

    const attnets = try enr.Record.initText("enr:-LK4QH1xnjotgXwg25IDPjrqRGFnH1ScgNHA3dv1Z8xHCp4uP3N3Jjl_aYv_WIxQRdwZvSukzbwspXZ7JjpldyeVDzMCh2F0dG5ldHOIAAAAAAAAAACEZXRoMpB53wQoAAAQIP__________gmlkgnY0gmlwhIe1te-Jc2VjcDI1NmsxoQOkcGXqbCJYbcClZ3z5f6NWhX_1YPFRYRRWQpJjwSHpVIN0Y3CCIyiDdWRwgiMo");
    try std.testing.expectEqual(@as(u64, 2), attnets.sequence);
    try std.testing.expectEqual(try address("135.181.181.239", 9000), attnets.endpoint().?);
    try std.testing.expectEqualSlices(u8, &hexBytes(16, "79df042800001020ffffffffffffffff"), (try attnets.fieldBytes("eth2")).?);
    try std.testing.expectEqualSlices(u8, &hexBytes(8, "0000000000000000"), (try attnets.fieldBytes("attnets")).?);

    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "b71c71a67e1177ad4e901695e1b4b9ee17ae16c6668d313eac2f96dbcda3f291"));
    const public_key = crypto.compressedPublicKey(&key_pair);
    const eth = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "eth", .value = .{ .raw = &hexBytes(8, "c7c6847a739ef180") } },
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 127, 0, 0, 1 } } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "tcp", .value = .{ .uint = 30_303 } },
    });
    const eth_text = "-JC4QBF-k6ezIoeB4BTMx9sLpFmcTZT4nBGUZLJ0JeYlT_rtfpVIa02sdfJwjUcXCb1h_HwGUtgPwwz2cbJiyAP4wT4Bg2V0aMfGhHpznvGAgmlkgnY0gmlwhH8AAAGJc2VjcDI1NmsxoQPKY0yuDUmstAHYpMa2_oxVtw0RW_QAdpzBQA8yWM0xOIN0Y3CCdl8";
    var encoded: [400]u8 = undefined;
    try std.testing.expectEqualStrings(
        eth_text,
        std.base64.url_safe_no_pad.Encoder.encode(&encoded, eth.slice()),
    );
    try std.testing.expectEqual(null, eth.endpoint());
    const decoded = try enr.Record.initText("enr:" ++ eth_text);
    try std.testing.expectEqual(@as(u64, 1), decoded.sequence);
    try std.testing.expectEqualSlices(u8, &hexBytes(8, "c7c6847a739ef180"), (try decoded.field("eth")).?);
    try std.testing.expectEqual(null, decoded.endpoint());
}

// Record from sigp/discv5 src/rpc.rs test_large_enr_hex_data.
test "Lighthouse record of 286 bytes exposes both endpoints and list-valued fields" {
    const bytes = hexBytes(286, "f9011bb840f986dbbaaf794e76c2dcd945e01686a6566409b4cf6ab2690fcdd347e958d35c2846bf61a001486623b6c805525e73a534212d313021c29b02bd0d85e799b8b9820162876174746e657473880080010000000000836367630986636c69656e74d18a4c69676874686f75736585372e312e30846574683290ce852d7070202361ffffffffffffffff8269648276348269708492be185a83697036902a03b0c0000200f000000000ca96f001836e666484ce852d70847175696382232985717569633682232989736563703235366b31a102463c7e28da88f61941e66ae44dd6d38a27f107ca2106158746b7d7f47eb765278873796e636e6574730f837463708223288474637036822328837564708223288475647036822328");
    const record = try enr.Record.init(&bytes);
    try std.testing.expectEqual(@as(u64, 354), record.sequence);
    const endpoints = record.endpoints();
    try std.testing.expectEqual(try address("146.190.24.90", 9000), endpoints[0].?);
    try std.testing.expectEqual(try address("2a03:b0c0:2:f0::ca96:f001", 9000), endpoints[1].?);
    try std.testing.expectEqualSlices(u8, &hexBytes(18, "d18a4c69676874686f75736585372e312e30"), (try record.field("client")).?);
}

// Record from @chainsafe/enr test/unit/enr.test.ts.
test "eth2 field of a signed record reads back as its raw bytes" {
    const record = try enr.Record.initText("enr:-Ku4QMh15cIjmnq-co5S3tYaNXxDzKTgj0ufusA-QfZ66EWHNsULt2kb0eTHoo1Dkjvvf6CAHDS1Di-htjiPFZzaIPcLh2F0dG5ldHOIAAAAAAAAAACEZXRoMpD2d10HAAABE________x8AgmlkgnY0gmlwhHZFkMSJc2VjcDI1NmsxoQIWSDEWdHwdEA3Lw2B_byeFQOINTZ0GdtF9DBjes6JqtIN1ZHCCIyg");
    try std.testing.expectEqual(@as(u64, 11), record.sequence);
    try std.testing.expectEqual(try address("118.69.144.196", 9000), record.endpoint().?);
    try std.testing.expectEqualSlices(u8, &hexBytes(16, "f6775d0700000113ffffffffffff1f00"), (try record.fieldBytes("eth2")).?);
}

test "EIP-778 example key signs the example record byte for byte" {
    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "b71c71a67e1177ad4e901695e1b4b9ee17ae16c6668d313eac2f96dbcda3f291"));
    const record = try enr.Record.create(&key_pair, 1, .{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = 30_303 } });
    var encoded: [400]u8 = undefined;
    try std.testing.expectEqualStrings(
        "-IS4QHCYrYZbAKWCBRlAy5zzaDZXJBGkcnh4MHcBFZntXNFrdvJjX04jRzjzCBOonrkTfj499SZuOh8R33Ls8RRcy5wBgmlkgnY0gmlwhH8AAAGJc2VjcDI1NmsxoQPKY0yuDUmstAHYpMa2_oxVtw0RW_QAdpzBQA8yWM0xOIN1ZHCCdl8",
        std.base64.url_safe_no_pad.Encoder.encode(&encoded, record.slice()),
    );
    var outer = rlp_mod.Reader.init(record.slice());
    var list = try outer.readList();
    try std.testing.expectEqualSlices(
        u8,
        &hexBytes(64, "7098ad865b00a582051940cb9cf36836572411a47278783077011599ed5cd16b76f2635f4e234738f30813a89eb9137e3e3df5266e3a1f11df72ecf1145ccb9c"),
        try list.readBytes(),
    );
    try std.testing.expectEqual(hexBytes(33, "03ca634cae0d49acb401d8a4c6b6fe8c55b70d115bf400769cc1400f3258cd3138"), record.public_key);
    try std.testing.expectEqual(hexBytes(32, "a448f24c6d18e575453db13171562b71999873db5b286df957af199ec94617f7"), record.node_id);
}

test "decode rejects validly signed records with unsorted, duplicate or malformed keys" {
    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "5d2908f3f09ea1ff2e327c3f623159639b00af406e9009de5fd4b910fc34049d"));
    const public_key = crypto.compressedPublicKey(&key_pair);
    const uncompressed = try crypto.uncompressedPublicKey(&public_key);
    var long_key: [67]u8 = undefined;
    long_key[0..64].* = uncompressed[1..65].*;
    long_key[64..67].* = .{ 1, 2, 3 };

    var buffer: [enr_buffer_size]u8 = undefined;
    const sorted = try signedRecord(&buffer, &key_pair, &.{ .{ "id", "v4" }, .{ "secp256k1", &public_key }, .{ "udp", &.{ 0x76, 0x5f } } });
    _ = try enr.Record.init(sorted);
    var trailing: [enr_buffer_size + 1]u8 = undefined;
    @memcpy(trailing[0..sorted.len], sorted);
    trailing[sorted.len] = 0x01;
    try std.testing.expectError(error.InvalidRecord, enr.Record.init(trailing[0 .. sorted.len + 1]));

    const cases = [_][]const [2][]const u8{
        &.{ .{ "udp", &.{ 0x76, 0x5f } }, .{ "secp256k1", &public_key }, .{ "ip", &.{ 1, 2, 3, 4 } }, .{ "id", "v4" } },
        &.{ .{ "udp", &.{ 0x16, 0x2e } }, .{ "tcp", &.{ 0x04, 0xd2 } }, .{ "secp256k1", &public_key }, .{ "id", "v4" } },
        &.{ .{ "id", "v4" }, .{ "ip", &.{ 1, 2, 3, 4 } }, .{ "ip", &.{ 9, 9, 9, 9 } }, .{ "secp256k1", &public_key }, .{ "udp", &.{ 0x76, 0x5f } } },
        &.{ .{ "id", "v4" }, .{ "secp256k1", &public_key }, .{ "tcp", &.{ 0x04, 0xd2 } }, .{ "tcp", &.{ 0x04, 0xd2 } } },
        &.{ .{ "id", "v4" }, .{ "secp256k1", uncompressed[1..65] } },
        &.{ .{ "id", "v4" }, .{ "secp256k1", &long_key } },
    };
    for (cases, 0..) |pairs, index| {
        errdefer std.debug.print("case {d}\n", .{index});
        try std.testing.expectError(error.InvalidRecord, enr.Record.init(try signedRecord(&buffer, &key_pair, pairs)));
    }
}

// Inputs from nim-eth tests/test_enr.nim, go-ethereum p2p/enr/enr_test.go and @chainsafe/enr enr.test.ts.
test "decode rejects malformed RLP, empty text and invalid base64" {
    const byte_cases = [_][]const u8{
        &.{},
        &.{0xf7},
        &.{0x7f},
        &.{0xc0},
        &.{ 0xc1, 0x01 },
        &.{ 0xc2, 0x01, 0x02 },
        &.{ 0xc3, 0x01, 0x02, 0x03 },
        &.{ 0xc4, 0x01, 0x02, 0x03, 0x04 },
        &.{ 0xc5, 0x01, 0x02, 0x03, 0x04, 0x05 },
    };
    for (byte_cases, 0..) |bytes, index| {
        errdefer std.debug.print("byte case {d}\n", .{index});
        try std.testing.expectError(error.InvalidRecord, enr.Record.init(bytes));
    }
    const text_cases = [_][]const u8{
        "",
        "enr:",
        "enr:-IS4QHCYrYZbAKWCBRlAy5zzaDZXJBGkcnhMHcBFZntXNFrdv*jX04jRzjzCBOonrkTfj499SZuOh8R33Ls8RRcy5wBgmlkgnY0gmlwhH8AAAGJc2VjcDI1NmsxoQPKY0yuDUmstAHYpMa2_oxVtw0RW_QAdpzBQA8yWM0xOIN1ZHCCdl8",
        "enr:-CYrYZbKWCBRlAy5zzaDZXJBGkcnh4MHcBFZnuXNFrdvJjX04jRzjw",
        "enr:-IS4QJ2d11eu6dC7E7LoXeLMgMP3kom1u3SE8esFSWvaHoo0dP1jg8O3-nx9ht-EO3CmG7L6OkHcMmoIh00IYWB92QABgmlkgnY0gmlwhH8AAAGJc2d11eu6dCsxoQIB_c-jQMOXsbjWkbN-kj99H57gfId5pfb4wa1qxwV4CIN1ZHCCIyk",
        "enr:-Kv4QAGwOT8StqmwI5LHaIymIO4ooFKfNkEjWa0f1P8OsElgBh2Ijb-GrD_-b9W4kcPFcwyn5HEQmRcqXNqdpVo1heoBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpAAAAAAAAAAAP__________gmlkgnY0gmlwhBLf22SJc2VjcDI1NmsxoQJxCnE6v_x2ekgY_uoE1rtwzvGy40mq9eD66XfHPBWgIIN1ZHCCD6A",
        "enr:-IS4QKk3X9EqxA3x83AbCiyAnSuPDMvK52dC50Hm1XGDd5tEyQhM3VcJL-PbDkDg5APz_povv0-Syqk0nancoNW-enrcq0BgmlkgnY0gmlwhH8AAAGJc2VjcDI1NmsxoQM1E5yUsp9v8Qj9tv3ZWXCvaFBvrPNdz8KPI1NhWfQWzIN1ZHCA",
    };
    for (text_cases, 0..) |text, index| {
        errdefer std.debug.print("text case {d}\n", .{index});
        try std.testing.expectError(error.InvalidRecord, enr.Record.initText(text));
    }
}

// Cases from @chainsafe/enr enr.test.ts and Consensys/discovery IdentitySchemaV4InterpreterTest.java.
test "ENR UDP port shapes and family fallbacks select the matching endpoint" {
    const key_pair = try crypto.keyPairFromSecret(&hexBytes(32, "b71c71a67e1177ad4e901695e1b4b9ee17ae16c6668d313eac2f96dbcda3f291"));
    const public_key = crypto.compressedPublicKey(&key_pair);
    const port_cases = [_]struct { udp: []const u8, port: ?u16 }{
        .{ .udp = &.{80}, .port = 80 },
        .{ .udp = &.{53}, .port = 53 },
        .{ .udp = &.{}, .port = null },
    };
    for (port_cases, 0..) |case, index| {
        errdefer std.debug.print("port case {d}\n", .{index});
        const created = try enr.Record.createFields(&key_pair, 1, &.{
            .{ .key = "id", .value = .{ .bytes = "v4" } },
            .{ .key = "ip", .value = .{ .bytes = &.{ 127, 0, 0, 1 } } },
            .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
            .{ .key = "udp", .value = .{ .bytes = case.udp } },
        });
        const record = try enr.Record.init(created.slice());
        if (case.port) |port| {
            try std.testing.expectEqual(types.Address{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = port } }, record.endpoint().?);
            try std.testing.expectEqual(types.Address{ .ip4 = .{ .octets = .{ 127, 0, 0, 1 }, .port = port } }, record.endpoints()[0].?);
        } else {
            try std.testing.expectEqual(null, record.endpoint());
            try std.testing.expectEqual(null, record.endpoints()[0]);
        }
    }

    const ip6_with_udp = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip6", .value = .{ .bytes = &hexBytes(16, "20010db8000000000000000000000001") } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "tcp6", .value = .{ .uint = 100 } },
        .{ .key = "udp", .value = .{ .uint = 30_303 } },
    });
    try std.testing.expectEqual(try address("2001:db8::1", 30_303), (try enr.Record.init(ip6_with_udp.slice())).endpoint().?);

    const ip4_with_udp6 = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 192, 0, 2, 1 } } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp6", .value = .{ .uint = 30_303 } },
    });
    try std.testing.expectEqual(null, (try enr.Record.init(ip4_with_udp6.slice())).endpoint());

    const udp_without_ip = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 30_303 } },
    });
    try std.testing.expectEqual(null, (try enr.Record.init(udp_without_ip.slice())).endpoint());

    const unusable_endpoints = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 0, 0, 0, 0 } } },
        .{ .key = "ip6", .value = .{ .bytes = &@as([16]u8, @splat(0)) } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9000 } },
        .{ .key = "udp6", .value = .{ .uint = 9001 } },
    });
    const parsed_unusable = try enr.Record.init(unusable_endpoints.slice());
    try std.testing.expectEqual(null, parsed_unusable.endpoints()[0]);
    try std.testing.expectEqual(null, parsed_unusable.endpoints()[1]);

    const ip6_zero_port = try enr.Record.createFields(&key_pair, 1, &.{
        .{ .key = "id", .value = .{ .bytes = "v4" } },
        .{ .key = "ip", .value = .{ .bytes = &.{ 192, 0, 2, 1 } } },
        .{ .key = "ip6", .value = .{ .bytes = &hexBytes(16, "20010db8000000000000000000000001") } },
        .{ .key = "secp256k1", .value = .{ .bytes = &public_key } },
        .{ .key = "udp", .value = .{ .uint = 9000 } },
        .{ .key = "udp6", .value = .{ .uint = 0 } },
    });
    const parsed_ip6_zero = try enr.Record.init(ip6_zero_port.slice());
    try std.testing.expectEqual(try address("192.0.2.1", 9000), parsed_ip6_zero.endpoints()[0].?);
    try std.testing.expectEqual(null, parsed_ip6_zero.endpoints()[1]);
}

const enr_buffer_size = 512;

fn signedRecord(buffer: *[enr_buffer_size]u8, key_pair: *const crypto.KeyPair, pairs: []const [2][]const u8) ![]const u8 {
    var content_buffer: [enr_buffer_size]u8 = undefined;
    var content = rlp_mod.Writer.init(&content_buffer);
    const content_mark = try content.beginList();
    try writePairs(&content, pairs);
    content.finishList(content_mark);
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha3.Keccak256.hash(content.bytes(), &digest, .{});
    const signature = try crypto.sign(&digest, key_pair);
    var writer = rlp_mod.Writer.init(buffer);
    const mark = try writer.beginList();
    try writer.writeBytes(&signature);
    try writePairs(&writer, pairs);
    writer.finishList(mark);
    return writer.bytes();
}

fn writePairs(writer: *rlp_mod.Writer, pairs: []const [2][]const u8) !void {
    try writer.writeUint(1);
    for (pairs) |pair| {
        try writer.writeBytes(pair[0]);
        try writer.writeBytes(pair[1]);
    }
}

fn address(ip: []const u8, port: u16) !types.Address {
    return types.Address.fromNetwork(try types.Address.parseIpText(ip, port));
}

const Bootnode = struct {
    text: []const u8,
    ip4: []const u8,
    udp: u16,
    ip6: ?[]const u8 = null,
    udp6: u16 = 0,
};

const bootnodes = [_]Bootnode{
    .{ .text = "enr:-Iu4QLm7bZGdAt9NSeJG0cEnJohWcQTQaI9wFLu3Q7eHIDfrI4cwtzvEW3F3VbG9XdFXlrHyFGeXPn9snTCQJ9bnMRABgmlkgnY0gmlwhAOTJQCJc2VjcDI1NmsxoQIZdZD6tDYpkpEfVo5bgiU8MGRjhcOmHGD2nErK0UKRrIN0Y3CCIyiDdWRwgiMo", .ip4 = "3.147.37.0", .udp = 9000 },
    .{ .text = "enr:-Iu4QEDJ4Wa_UQNbK8Ay1hFEkXvd8psolVK6OhfTL9irqz3nbXxxWyKwEplPfkju4zduVQj6mMhUCm9R2Lc4YM5jPcIBgmlkgnY0gmlwhANrfESJc2VjcDI1NmsxoQJCYz2-nsqFpeEj6eov9HSi9QssIVIVNr0I89J1vXM9foN0Y3CCIyiDdWRwgiMo", .ip4 = "3.107.124.68", .udp = 9000 },
    .{ .text = "enr:-Ku4QImhMc1z8yCiNJ1TyUxdcfNucje3BGwEHzodEZUan8PherEo4sF7pPHPSIB1NNuSg5fZy7qFsjmUKs2ea1Whi0EBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpD1pf1CAAAAAP__________gmlkgnY0gmlwhBLf22SJc2VjcDI1NmsxoQOVphkDqal4QzPMksc5wnpuC3gvSC8AfbFOnZY_On34wIN1ZHCCIyg", .ip4 = "18.223.219.100", .udp = 9000 },
    .{ .text = "enr:-Ku4QP2xDnEtUXIjzJ_DhlCRN9SN99RYQPJL92TMlSv7U5C1YnYLjwOQHgZIUXw6c-BvRg2Yc2QsZxxoS_pPRVe0yK8Bh2F0dG5ldHOIAAAAAAAAAACEZXRoMpD1pf1CAAAAAP__________gmlkgnY0gmlwhBLf22SJc2VjcDI1NmsxoQMeFF5GrS7UZpAH2Ly84aLK-TyvH-dRo0JM1i8yygH50YN1ZHCCJxA", .ip4 = "18.223.219.100", .udp = 10000 },
    .{ .text = "enr:-Ku4QPp9z1W4tAO8Ber_NQierYaOStqhDqQdOPY3bB3jDgkjcbk6YrEnVYIiCBbTxuar3CzS528d2iE7TdJsrL-dEKoBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpD1pf1CAAAAAP__________gmlkgnY0gmlwhBLf22SJc2VjcDI1NmsxoQMw5fqqkw2hHC4F5HZZDPsNmPdB1Gi8JPQK7pRc9XHh-oN1ZHCCKvg", .ip4 = "18.223.219.100", .udp = 11000 },
    .{ .text = "enr:-Le4QPUXJS2BTORXxyx2Ia-9ae4YqA_JWX3ssj4E_J-3z1A-HmFGrU8BpvpqhNabayXeOZ2Nq_sbeDgtzMJpLLnXFgAChGV0aDKQtTA_KgEAAAAAIgEAAAAAAIJpZIJ2NIJpcISsaa0Zg2lwNpAkAIkHAAAAAPA8kv_-awoTiXNlY3AyNTZrMaEDHAD2JKYevx89W0CcFJFiskdcEzkH_Wdv9iW42qLK79ODdWRwgiMohHVkcDaCI4I", .ip4 = "172.105.173.25", .udp = 9000, .ip6 = "2400:8907::f03c:92ff:fe6b:a13", .udp6 = 9090 },
    .{ .text = "enr:-Le4QLHZDSvkLfqgEo8IWGG96h6mxwe_PsggC20CL3neLBjfXLGAQFOPSltZ7oP6ol54OvaNqO02Rnvb8YmDR274uq8ChGV0aDKQtTA_KgEAAAAAIgEAAAAAAIJpZIJ2NIJpcISLosQxg2lwNpAqAX4AAAAAAPA8kv_-ax65iXNlY3AyNTZrMaEDBJj7_dLFACaxBfaI8KZTh_SSJUjhyAyfshimvSqo22WDdWRwgiMohHVkcDaCI4I", .ip4 = "139.162.196.49", .udp = 9000, .ip6 = "2a01:7e00::f03c:92ff:fe6b:1eb9", .udp6 = 9090 },
    .{ .text = "enr:-Le4QH6LQrusDbAHPjU_HcKOuMeXfdEB5NJyXgHWFadfHgiySqeDyusQMvfphdYWOzuSZO9Uq2AMRJR5O4ip7OvVma8BhGV0aDKQtTA_KgEAAAAAIgEAAAAAAIJpZIJ2NIJpcISLY9ncg2lwNpAkAh8AgQIBAAAAAAAAAAmXiXNlY3AyNTZrMaECDYCZTZEksF-kmgPholqgVt8IXr-8L7Nu7YrZ7HUpgxmDdWRwgiMohHVkcDaCI4I", .ip4 = "139.99.217.220", .udp = 9000, .ip6 = "2402:1f00:8102:100::997", .udp6 = 9090 },
    .{ .text = "enr:-Le4QIqLuWybHNONr933Lk0dcMmAB5WgvGKRyDihy1wHDIVlNuuztX62W51voT4I8qD34GcTEOTmag1bcdZ_8aaT4NUBhGV0aDKQtTA_KgEAAAAAIgEAAAAAAIJpZIJ2NIJpcISLY04ng2lwNpAkAh8AgAIBAAAAAAAAAA-fiXNlY3AyNTZrMaEDscnRV6n1m-D9ID5UsURk0jsoKNXt1TIrj8uKOGW6iluDdWRwgiMohHVkcDaCI4I", .ip4 = "139.99.78.39", .udp = 9000, .ip6 = "2402:1f00:8002:100::f9f", .udp6 = 9090 },
    .{ .text = "enr:-Ku4QHqVeJ8PPICcWk1vSn_XcSkjOkNiTg6Fmii5j6vUQgvzMc9L1goFnLKgXqBJspJjIsB91LTOleFmyWWrFVATGngBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhAMRHkWJc2VjcDI1NmsxoQKLVXFOhp2uX6jeT0DvvDpPcU8FWMjQdR4wMuORMhpX24N1ZHCCIyg", .ip4 = "3.17.30.69", .udp = 9000 },
    .{ .text = "enr:-Ku4QG-2_Md3sZIAUebGYT6g0SMskIml77l6yR-M_JXc-UdNHCmHQeOiMLbylPejyJsdAPsTHJyjJB2sYGDLe0dn8uYBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhBLY-NyJc2VjcDI1NmsxoQORcM6e19T1T9gi7jxEZjk_sjVLGFscUNqAY9obgZaxbIN1ZHCCIyg", .ip4 = "18.216.248.220", .udp = 9000 },
    .{ .text = "enr:-Ku4QPn5eVhcoF1opaFEvg1b6JNFD2rqVkHQ8HApOKK61OIcIXD127bKWgAtbwI7pnxx6cDyk_nI88TrZKQaGMZj0q0Bh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhDayLMaJc2VjcDI1NmsxoQK2sBOLGcUb4AwuYzFuAVCaNHA-dy24UuEKkeFNgCVCsIN1ZHCCIyg", .ip4 = "54.178.44.198", .udp = 9000 },
    .{ .text = "enr:-Ku4QEWzdnVtXc2Q0ZVigfCGggOVB2Vc1ZCPEc6j21NIFLODSJbvNaef1g4PxhPwl_3kax86YPheFUSLXPRs98vvYsoBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhDZBrP2Jc2VjcDI1NmsxoQM6jr8Rb1ktLEsVcKAPa08wCsKUmvoQ8khiOl_SLozf9IN1ZHCCIyg", .ip4 = "54.65.172.253", .udp = 9000 },
    .{ .text = "enr:-LK4QA8FfhaAjlb_BXsXxSfiysR7R52Nhi9JBt4F8SPssu8hdE1BXQQEtVDC3qStCW60LSO7hEsVHv5zm8_6Vnjhcn0Bh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhAN4aBKJc2VjcDI1NmsxoQJerDhsJ-KxZ8sHySMOCmTO6sHM3iCFQ6VMvLTe948MyYN0Y3CCI4yDdWRwgiOM", .ip4 = "3.120.104.18", .udp = 9100 },
    .{ .text = "enr:-LK4QKWrXTpV9T78hNG6s8AM6IO4XH9kFT91uZtFg1GcsJ6dKovDOr1jtAAFPnS2lvNltkOGA9k29BUN7lFh_sjuc9QBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpC1MD8qAAAAAP__________gmlkgnY0gmlwhANAdd-Jc2VjcDI1NmsxoQLQa6ai7y9PMN5hpLe5HmiJSlYzMuzP7ZhwRiwHvqNXdoN0Y3CCI4yDdWRwgiOM", .ip4 = "3.64.117.223", .udp = 9100 },
    .{ .text = "enr:-IS4QPi-onjNsT5xAIAenhCGTDl4z-4UOR25Uq-3TmG4V3kwB9ljLTb_Kp1wdjHNj-H8VVLRBSSWVZo3GUe3z6k0E-IBgmlkgnY0gmlwhKB3_qGJc2VjcDI1NmsxoQMvAfgB4cJXvvXeM6WbCG86CstbSxbQBSGx31FAwVtOTYN1ZHCCIyg", .ip4 = "160.119.254.161", .udp = 9000 },
    .{ .text = "enr:-KG4QPUf8-g_jU-KrwzG42AGt0wWM1BTnQxgZXlvCEIfTQ5hSmptkmgmMbRkpOqv6kzb33SlhPHJp7x4rLWWiVq5lSECgmlkgnY0gmlwhFPlR9KDaXA2kCoGxcAJAAAVAAAAAAAAABCJc2VjcDI1NmsxoQLdUv9Eo9sxCt0tc_CheLOWnX59yHJtkBSOL7kpxdJ6GYN1ZHCCIyiEdWRwNoIjKA", .ip4 = "83.229.71.210", .udp = 9000, .ip6 = "2a06:c5c0:900:15::10", .udp6 = 9000 },
    .{ .text = "enr:-KG4QIH7EyRfHFmXLZaG6j0bMvow18k63nKWPfppuKh6iBHMPGM93HX3W3hl7jZdv_Hz8yd_jXVHX2loStJKOZqNRu0BgmlkgnY0gmlwhNRj2kKDaXA2kCoAHKALAA0CAAAAAAAAAF6Jc2VjcDI1NmsxoQMngQgKvKJR49-jugrZ_05LhAHbUlSCwZ_HyqVCb3SXYoN1ZHCCTrqEdWRwNoJOug", .ip4 = "212.99.218.66", .udp = 20154, .ip6 = "2a00:1ca0:b00:d02::5e", .udp6 = 20154 },
    .{ .text = "enr:-KG4QJIyNiCpvXrnK8dugxmFckcIduvuQraNlX0GlKwF-XyPeZ-ZG7_yHhsr08K85X1utedECuRXhXiPYJoMogs8ai4BgmlkgnY0gmlwhIHUpj2DaXA2kCYEqIAABAHQAAAAA2GdUACJc2VjcDI1NmsxoQNQbzy36fddhPGH1I6D5rQyj8zUDGWQAkkWS37qBLB_yIN1ZHCCIyiEdWRwNoIjKA", .ip4 = "129.212.166.61", .udp = 9000, .ip6 = "2604:a880:4:1d0:0:3:619d:5000", .udp6 = 9000 },
    .{ .text = "enr:-KG4QDU7s2q7Cl_qGr2BucsrhN1bKywwstBqMLUtR6f_pOejVAjXLAQsFBOCSgALH_Oy7eshQ2ic7CbFwRZIxZGIMMsBgmlkgnY0gmlwhJB-_BiDaXA2kCQAYYABAADQAAAAAYEgYAGJc2VjcDI1NmsxoQLACT5Njs8OjnCiL4_11wgqunT0BPxQ5PndoKoF6ICNWYN1ZHCCIyiEdWRwNoIjKA", .ip4 = "144.126.252.24", .udp = 9000, .ip6 = "2400:6180:100:d0:0:1:8120:6001", .udp6 = 9000 },
    .{ .text = "enr:-KG4QD_qJswcSJKmI_kjUZ-QbUuLUzniIakQbJKgh4YFzluGEKikFzaVoIbS7jpbw2K9hjmWTn7Ha3zyNIm0Ysu-dSgBgmlkgnY0gmlwhLKc14yDaXA2kCoBBP8A9DxKAAAAAAAAAAGJc2VjcDI1NmsxoQOVp1YSg2ZkGenRZi4iGebFira2xZrER7F_WW55-Rd3boN1ZHCCIyiEdWRwNoIjKA", .ip4 = "178.156.215.140", .udp = 9000, .ip6 = "2a01:4ff:f4:3c4a::1", .udp6 = 9000 },
    .{ .text = "enr:-KG4QIFbm7kLOmOeiDwjSxLXEN0Ms4advV742CYLpGUCndm2XvAnM9uKVdWpydb8Gpstk44eFDlZlPDyV2gX7uH7KHgBgmlkgnY0gmlwhAXfXlGDaXA2kCoBBP8C8BytAAAAAAAAAAGJc2VjcDI1NmsxoQIAizAK-MKs-s08GzGzoPVIaBmfdKqosqxSkwxUuV2UnIN1ZHCCIyiEdWRwNoIjKA", .ip4 = "5.223.94.81", .udp = 9000, .ip6 = "2a01:4ff:2f0:1cad::1", .udp6 = 9000 },
    .{ .text = "enr:-KO4QP7MmB3juk8rUjJHcUoxZDU9Np4FlW0HyDEGIjSO7GD9PbSsabu7713cWSUWKDkxIypIXg1A-6lG7ySRGOMZHeGCAmuEZXRoMpDTH2GRkAAAc___________gmlkgnY0gmlwhBSoyGOJc2VjcDI1NmsxoQNta5b_bexSSwwrGW2Re24MjfMntzFd0f2SAxQtMj3ueYN0Y3CCIyiDdWRwgiMo", .ip4 = "20.168.200.99", .udp = 9000 },
    .{ .text = "enr:-KG4QCK5YeEoL55e2hoS6nCregwx0Zd6NQ3rhVDfeg5Q8ozUNmUYTskpmuqo2WYFo3z24-cWC9qrU3yYKDSJ299lh8sBgmlkgnY0gmlwhNRj2kKDaXA2kCoAHKALAA0CAAAAAAAAAF6Jc2VjcDI1NmsxoQLzqnTxu_nlM8V_semraAjfbH9HZpcbVUCXH2qanVPsroN1ZHCCTruEdWRwNoJOuw", .ip4 = "212.99.218.66", .udp = 20155, .ip6 = "2a00:1ca0:b00:d02::5e", .udp6 = 20155 },
    .{ .text = "enr:-KG4QF0FvRL7Eqc4oURFhOkS0V6guntLnw54dYgTruM7z9TAMWhRpCrxZ7Pd536-q4qlwdW13czht8_UEWwGyJesu1gBgmlkgnY0gmlwhIHUpj2DaXA2kCYEqIAABAHQAAAAA2GdUACJc2VjcDI1NmsxoQL5iA7gNCs4SDmnXz8Isacq0EJbJfvV_uJlccoHxHU5ZYN1ZHCCI4yEdWRwNoIjjA", .ip4 = "129.212.166.61", .udp = 9100, .ip6 = "2604:a880:4:1d0:0:3:619d:5000", .udp6 = 9100 },
    .{ .text = "enr:-KG4QI4reJ1D_BwCwg6EKAuo2HEWoIVVNjphtOTJP2gzPVLSTYM3NFwp39TAKw-7QiQ2NVts7DK4rjJR2BEcAwh3BckBgmlkgnY0gmlwhJB-_BiDaXA2kCQAYYABAADQAAAAAYEgYAGJc2VjcDI1NmsxoQLXzHa5K0M3F4pqErIhleMByA8votAUhUXylRT6SWX2HoN1ZHCCI4yEdWRwNoIjjA", .ip4 = "144.126.252.24", .udp = 9100, .ip6 = "2400:6180:100:d0:0:1:8120:6001", .udp6 = 9100 },
    .{ .text = "enr:-KG4QI1KOrogxK8u3Oc0QLdgkNTbAPuAMtixa6Vx05N-Bl7IOCVURUvqZ2N6JA97ts7YG1B4D3hQvZ9uQlCPYVjy1DABgmlkgnY0gmlwhLKc14yDaXA2kCoBBP8A9DxKAAAAAAAAAAGJc2VjcDI1NmsxoQLB0ZhHGRmVwXja_4o-GRN1VVJYRI11F45CTAlu1s00Q4N1ZHCCI4yEdWRwNoIjjA", .ip4 = "178.156.215.140", .udp = 9100, .ip6 = "2a01:4ff:f4:3c4a::1", .udp6 = 9100 },
    .{ .text = "enr:-KG4QKU4YfXfB3_BVI7u0VvXnSJI6cqo-tCRm-Ggh3XxBImcYvrUoKUDbIjJjG9-QphuH6gzScdf69t597M0nHut4kABgmlkgnY0gmlwhAXfXlGDaXA2kCoBBP8C8BytAAAAAAAAAAGJc2VjcDI1NmsxoQL0y83XKpPgvY7XReWg9S8bdI2UUIe5dE0N7rjOIIj4xYN1ZHCCI4yEdWRwNoIjjA", .ip4 = "5.223.94.81", .udp = 9100, .ip6 = "2a01:4ff:2f0:1cad::1", .udp6 = 9100 },
    .{ .text = "enr:-KG4QJejf8KVtMeAPWFhN_P0c4efuwu1pZHELTveiXUeim6nKYcYcMIQpGxxdgT2Xp9h-M5pr9gn2NbbwEAtxzu50Y8BgmlkgnY0gmlwhEEVkQCDaXA2kCoBBPnAEJg4AAAAAAAAAAGJc2VjcDI1NmsxoQLEh_eVvk07AQABvLkTGBQTrrIOQkzouMgSBtNHIRUxOIN1ZHCCIyiEdWRwNoIjKA", .ip4 = "65.21.145.0", .udp = 9000, .ip6 = "2a01:4f9:c010:9838::1", .udp6 = 9000 },
    .{ .text = "enr:-KG4QEfvG40PslpTF5F0SAnDMHYwQu7u9dMxVmglDyR0iKEsTUr0MilWHWKPh_Cyo0cHt0muy2SsrWpiC2sC_TRPiMcBgmlkgnY0gmlwhNRj2kKDaXA2kCoAHKALAA0CAAAAAAAAAF6Jc2VjcDI1NmsxoQIM-dQNDiL8ldy7S8t_bkW9awktKz1HHSF2Qups_K5S64N1ZHCCTryEdWRwNoJOvA", .ip4 = "212.99.218.66", .udp = 20156, .ip6 = "2a00:1ca0:b00:d02::5e", .udp6 = 20156 },
    .{ .text = "enr:-KG4QDNae3UVXdwSvWbZYotO9IpGRiBDzXr4owQ1_ONk_sOtIuZoI55Ja8EGtD-kzY5I_0bTaYpVefgRK2q2hD1T8sABgmlkgnY0gmlwhIHUpj2DaXA2kCYEqIAABAHQAAAAA2GdUACJc2VjcDI1NmsxoQMu3GRf_l288UJNQcXiLp4NbOQmigxSx14ddTal4tBp9IN1ZHCCI_CEdWRwNoIj8A", .ip4 = "129.212.166.61", .udp = 9200, .ip6 = "2604:a880:4:1d0:0:3:619d:5000", .udp6 = 9200 },
    .{ .text = "enr:-KG4QOOHORt2Kmo3lgoRTcqJnxH07aELtuidFEuBzN8Xdbzkfb4MblrUOXJnDEJ8RzXpTXWBEqM3q0DRphMm8xOIVbIBgmlkgnY0gmlwhJB-_BiDaXA2kCQAYYABAADQAAAAAYEgYAGJc2VjcDI1NmsxoQOf6T6A1lri5bTBzvb3sAb42Ki9L1pSqQsNzqvBUr7BjoN1ZHCCI_CEdWRwNoIj8A", .ip4 = "144.126.252.24", .udp = 9200, .ip6 = "2400:6180:100:d0:0:1:8120:6001", .udp6 = 9200 },
    .{ .text = "enr:-KG4QM0TIrjoocAJvIY2XYOa1UzeSM1c2d3rBf1QzyxchGmzJ3OPdLKUFrjBRCPDYHhq69pEB5YKmFtKOBuF63k1pB4BgmlkgnY0gmlwhLKc14yDaXA2kCoBBP8A9DxKAAAAAAAAAAGJc2VjcDI1NmsxoQNFCY3Kl3VQfYl3lqOTN8YG0598xcIrlg1mmqKzdpLm5IN1ZHCCI_CEdWRwNoIj8A", .ip4 = "178.156.215.140", .udp = 9200, .ip6 = "2a01:4ff:f4:3c4a::1", .udp6 = 9200 },
    .{ .text = "enr:-KG4QLBt5eeWOp11A7l2WfR-sC5j3SYybU0PeEepotPzpt4kZE0nDFFZCy8NPjun3dcM8D4_xmYxZCB0WTnitKj7dAMBgmlkgnY0gmlwhAXfXlGDaXA2kCoBBP8C8BytAAAAAAAAAAGJc2VjcDI1NmsxoQLhrnwm2X7ZcxLideAlCmQvGkyHXMl7KXL0K-WDOdAoLIN1ZHCCI_CEdWRwNoIj8A", .ip4 = "5.223.94.81", .udp = 9200, .ip6 = "2a01:4ff:2f0:1cad::1", .udp6 = 9200 },
    .{ .text = "enr:-KG4QKRSUi4IOAIK_xt5ERrwW_J47wmNCLWFh7Jo0hFE69drZsiZ5Pb5CEcM_njFTTLlIR6SCf67HTcSV1g6hCXdhWkCgmlkgnY0gmlwhLkvrBODaXA2kCoGxcAWAAAYAAAAAAAAABCJc2VjcDI1NmsxoQPU7g2jQGTz8BYbB2vLTb39S_PrcZAehwMM0b3bWsM5rIN1ZHCCIyiEdWRwNoIjKA", .ip4 = "185.47.172.19", .udp = 9000, .ip6 = "2a06:c5c0:1600:18::10", .udp6 = 9000 },
    .{ .text = "enr:-Ly4QIAhiTHk6JdVhCdiLwT83wAolUFo5J4nI5HrF7-zJO_QEw3cmEGxC1jvqNNUN64Vu-xxqDKSM528vKRNCehZAfEBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpCCS-QxAgAAZP__________gmlkgnY0gmlwhEFtZ5SJc2VjcDI1NmsxoQJwgL5C-30E8RJmW8gCb7sfwWvvfre7wGcCeV4X1G2wJYhzeW5jbmV0cwCDdGNwgiMog3VkcIIjKA", .ip4 = "65.109.103.148", .udp = 9000 },
    .{ .text = "enr:-Ly4QDhEjlkf8fwO5uWAadexy88GXZneTuUCIPHhv98v8ZfXMtC0S1S_8soiT0CMEgoeLe9Db01dtkFQUnA9YcnYC_8Bh2F0dG5ldHOIAAAAAAAAAACEZXRoMpCCS-QxAgAAZP__________gmlkgnY0gmlwhEFtZ5WJc2VjcDI1NmsxoQMRSho89q2GKx_l2FZhR1RmnSiQr6o_9hfXfQUuW6bjMohzeW5jbmV0cwCDdGNwgiMog3VkcIIjKA", .ip4 = "65.109.103.149", .udp = 9000 },
    .{ .text = "enr:-Ly4QLKgv5M2D4DYJgo6s4NG_K4zu4sk5HOLCfGCdtgoezsbfRbfGpQ4iSd31M88ec3DHA5FWVbkgIas9EaJeXia0nwBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpCCS-QxAgAAZP__________gmlkgnY0gmlwhI1eYRaJc2VjcDI1NmsxoQLpK_A47iNBkVjka9Mde1F-Kie-R0sq97MCNKCxt2HwOIhzeW5jbmV0cwCDdGNwgiMog3VkcIIjKA", .ip4 = "141.94.97.22", .udp = 9000 },
    .{ .text = "enr:-Ly4QF_0qvji6xqXrhQEhwJR1W9h5dXV7ZjVCN_NlosKxcgZW6emAfB_KXxEiPgKr_-CZG8CWvTiojEohG1ewF7P368Bh2F0dG5ldHOIAAAAAAAAAACEZXRoMpCCS-QxAgAAZP__________gmlkgnY0gmlwhI1eYUqJc2VjcDI1NmsxoQIpNRUT6llrXqEbjkAodsZOyWv8fxQkyQtSvH4sg2D7n4hzeW5jbmV0cwCDdGNwgiMog3VkcIIjKA", .ip4 = "141.94.97.74", .udp = 9000 },
    .{ .text = "enr:-Ly4QCD5D99p36WafgTSxB6kY7D2V1ca71C49J4VWI2c8UZCCPYBvNRWiv0-HxOcbpuUdwPVhyWQCYm1yq2ZH0ukCbQBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpCCS-QxAgAAZP__________gmlkgnY0gmlwhI1eYVSJc2VjcDI1NmsxoQJJMSV8iSZ8zvkgbi8cjIGEUVJeekLqT0LQha_co-siT4hzeW5jbmV0cwCDdGNwgiMog3VkcIIjKA", .ip4 = "141.94.97.84", .udp = 9000 },
    .{ .text = "enr:-KK4QKXJq1QOVWuJAGige4uaT8LRPQGCVRf3lH3pxjaVScMRUfFW1eiiaz8RwOAYvw33D4EX-uASGJ5QVqVCqwccxa-Bi4RldGgykCGm-DYDAABk__________-CaWSCdjSCaXCEM0QnzolzZWNwMjU2azGhAhNvrRkpuK4MWTf3WqiOXSOePL8Zc-wKVpZ9FQx_BDadg3RjcIIjKIN1ZHCCIyg", .ip4 = "51.68.39.206", .udp = 9000 },
    .{ .text = "enr:-LO4QO87Rn2ejN3SZdXkx7kv8m11EZ3KWWqoIN5oXwQ7iXR9CVGd1dmSyWxOL1PGsdIqeMf66OZj4QGEJckSi6okCdWBpIdhdHRuZXRziAAAAABgAAAAhGV0aDKQPr_UhAQAAGT__________4JpZIJ2NIJpcIQj0iX1iXNlY3AyNTZrMaEDd-_eqFlWWJrUfEp8RhKT9NxdYaZoLHvsp3bbejPyOoeDdGNwgiMog3VkcIIjKA", .ip4 = "35.210.37.245", .udp = 9000 },
    .{ .text = "enr:-LK4QIJUAxX9uNgW4ACkq8AixjnSTcs9sClbEtWRq9F8Uy9OEExsr4ecpBTYpxX66cMk6pUHejCSX3wZkK2pOCCHWHEBh2F0dG5ldHOIAAAAAAAAAACEZXRoMpA-v9SEBAAAZP__________gmlkgnY0gmlwhCPSnDuJc2VjcDI1NmsxoQNuaAjFE-ANkH3pbeBdPiEIwjR5kxFuKaBWxHkqFuPz5IN0Y3CCIyiDdWRwgiMo", .ip4 = "35.210.156.59", .udp = 9000 },
    .{ .text = "enr:-IS4QC9xcSNOKeUBrjOX1-qwcPDGOvRK-Aql_YnRfuYsuXElQawANMLTOz1YfrZTMI07B7DAl9hmk3ic5G7ZHQbq4HsUgmlkgnY0gmlwhDNL9gKJc2VjcDI1NmsxoQOzB8HdKe07eQBOxu5nexAWECV47zxlau23oEYqoToy9YN1ZHCCIyg", .ip4 = "51.75.246.2", .udp = 9000 },
    .{ .text = "enr:-IS4QMpCWNqXmqbtXg7vQyYBwV2xTDpgTNpgAz060TY5cpJ3JdjuwAkLG01Vf9Vlfb0jtRhJEpj0CfteG-3K_V36bmECgmlkgnY0gmlwhDmBRt6Jc2VjcDI1NmsxoQNkoifSsk1ijP3-OR9pcL2VWCSfD5_syapyrXA83GcAvYN1ZHCCIyg", .ip4 = "57.129.70.222", .udp = 9000 },
    .{ .text = "enr:-IS4QBa3hl_BcjrY4z_OvhRBx7qUMBFGkjkoedGNMXgC_fzLRBsg161SipeHWAkUnSuvBg_7529-Qfxcc7CAbokn4fMCgmlkgnY0gmlwhDmA_HuJc2VjcDI1NmsxoQL8xX-V_pyU_l3AIfVokHKMN1OMUG02vcy4AMOxdyi5jIN1ZHCCIyg", .ip4 = "57.128.252.123", .udp = 9000 },
    .{ .text = "enr:-IS4QEuUku9zL0V3hFHt41fqmEdvphEvrOg0D4K_TgiiaePCDH2IPzt6B3O6NLHtgJNXk3UW68DL6KVBD4rjoW-nW9ACgmlkgnY0gmlwhDYnlGKJc2VjcDI1NmsxoQP3W66lisn2YOJF4B0QDEnURZ6tqzpi5gBy9rbMfpC70YN1ZHCCIyg", .ip4 = "54.39.148.98", .udp = 9000 },
    .{ .text = "enr:-Nm4QJu8GfhE2rRqm0bHTe1smgBLyNaDeR4jSOuH7j4YOWDCae9Zxejt0TDYmOl3I-F5k4ptKjI1Zuwe332Fm0Yw17OGAZ_6u35jh2F0dG5ldHOI__________-DY2djgYCEZXRoMpBclDgHgHMxgwAGAAAAAAAAgmlkgnY0gmlwhI5djeSDbmZkhJjJEM-EcXVpY4IyyIlzZWNwMjU2azGhAt7VH1W8VHb4u-uKSNx_bkuwlG53pOYmZacvWOLy_E6viHN5bmNuZXRzAIN0Y3CCIyiDdWRwgiMo", .ip4 = "142.93.141.228", .udp = 9000 },
    .{ .text = "enr:-QEZuEAIY_Gyc62AY753YbfjXvJC1bJ-iiMjuiNXQSGS9bE2UAaVN5DHoBixt_nfo7mei1nDvL9tJvO1NoM0sbIGXo4zRYdhdHRuZXRziP__________g2NnYwSGY2xpZW500YpMaWdodGhvdXNlhTguMi4xhGV0aDKQXJQ4B4BzMYMABgAAAAAAAIJpZIJ2NIJpcIQuZUmFg2lwNpAqA7DAAAEA4AAAAAGlQMALg25mZISYyRDPhHF1aWOCIymFcXVpYzaCIymJc2VjcDI1NmsxoQIDtUPCwK4eWR0IJb5l-3zwOxxrE0TTAIRwWPkCWTiWgYhzeW5jbmV0cw-DdGNwgiMohHRjcDaCIyiDdWRwgiMohHVkcDaCIyg", .ip4 = "46.101.73.133", .udp = 9000, .ip6 = "2a03:b0c0:1:e0:0:1:a540:c00b", .udp6 = 9000 },
    .{ .text = "enr:-QEAuEAMEaYw8LFo5LX16MPNsQOvIHH7eAgcLz4gk2x_ZPhDDBquq2ALyWfmjnK1Qgq-Yt__H-U9DZ4Sfh5Jf_qk36l0BodhdHRuZXRziAAAAAAAAMAAg2NnYwSEZXRoMpBclDgHgHMxgwAGAAAAAAAAgmlkgnY0gmlwhKpA04yDaXA2kCQAYYAAEAIAAAAAANjJMAuDbmZkhJjJEM-EcXVpY4IjKYVxdWljNoIjK4lzZWNwMjU2azGhA7tBIf5SwD2Tzmy25-uslQAsAFL-zM6DX0G78yFef4TgiHN5bmNuZXRzAIN0Y3CCIyiEdGNwNoIjKoN1ZHCCIyiEdWRwNoIjKg", .ip4 = "170.64.211.140", .udp = 9000, .ip6 = "2400:6180:10:200::d8c9:300b", .udp6 = 9002 },
};
