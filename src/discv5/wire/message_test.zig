const std = @import("std");
const Record = @import("../identity/enr.zig").Record;
const constants = @import("constants.zig");
const message = @import("message.zig");
const rlp = @import("rlp.zig");
const types = @import("../types.zig");

test "request IDs preserve length and reject more than eight bytes" {
    const short = try message.RequestId.init(&.{ 0x01, 0x00 });
    try std.testing.expectEqualSlices(u8, &.{ 0x01, 0x00 }, short.slice());
    try std.testing.expectError(
        error.InvalidMessage,
        message.RequestId.init(&(@as([9]u8, @splat(0)))),
    );
}

test "all RPC messages round-trip" {
    const request_id = try message.RequestId.init(&.{ 0x01, 0x00 });
    const enr = [_]u8{ 0x83, 'e', 'n', 'r' };
    const enrs = [_][]const u8{&enr};
    const cases = [_]message.Message{
        .{ .ping = .{ .request_id = request_id, .enr_sequence = 2 } },
        .{ .pong = .{
            .request_id = request_id,
            .enr_sequence = 3,
            .recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } },
            .recipient_port = 9_000,
        } },
        .{ .find_node = .{ .request_id = request_id, .distances = &.{ 0, 1, 256 } } },
        .{ .nodes = .{ .request_id = request_id, .total = 1, .enrs = &enrs } },
        .{ .talk_request = .{
            .request_id = request_id,
            .protocol = "portal",
            .request = "request",
        } },
        .{ .talk_response = .{ .request_id = request_id, .response = "response" } },
    };

    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var scratch: message.DecodeScratch = .{};
    for (&cases) |*expected| {
        const bytes = try expected.encode(&encoded);
        const actual = try message.Message.decode(bytes, &scratch);
        try expectMessageEqual(expected, &actual);
    }
}

test "message decoder rejects trailing fields and bytes" {
    var buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const ping = message.Message{ .ping = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .enr_sequence = 2,
    } };
    const encoded = try ping.encode(&buffer);
    var with_trailing: [65]u8 = undefined;
    @memcpy(with_trailing[0..encoded.len], encoded);
    with_trailing[encoded.len] = 0x80;
    var scratch: message.DecodeScratch = .{};
    try std.testing.expectError(
        error.InvalidEncoding,
        message.Message.decode(with_trailing[0 .. encoded.len + 1], &scratch),
    );

    const extra_field = [_]u8{ 0x01, 0xc3, 0x01, 0x02, 0x80 };
    try std.testing.expectError(
        error.InvalidEncoding,
        message.Message.decode(&extra_field, &scratch),
    );
}

test "FINDNODE skips out-of-range decoded distances and preserves valid values" {
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var scratch: message.DecodeScratch = .{};
    for ([_]struct { input: []const u64, expected: []const u16 }{
        .{ .input = &.{ 257, 0, 65_536, 256, std.math.maxInt(u64), 1, 256 }, .expected = &.{ 0, 256, 1 } },
        .{ .input = &.{ 257, 65_536, std.math.maxInt(u64) }, .expected = &.{} },
    }) |case| {
        encoded[0] = 0x03;
        var writer = rlp.Writer.init(encoded[1..]);
        const outer = try writer.beginList();
        try writer.writeBytes(&.{0x01});
        const distances = try writer.beginList();
        for (case.input) |distance| try writer.writeUint(distance);
        writer.finishList(distances);
        writer.finishList(outer);
        const decoded = try message.Message.decode(encoded[0 .. writer.bytes().len + 1], &scratch);
        try std.testing.expectEqualSlices(u16, case.expected, decoded.find_node.distances);
    }
    const valid: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{ 2, 3 } } };
    const decoded = try message.Message.decode(try valid.encode(&encoded), &scratch);
    try std.testing.expectEqualSlices(u16, &.{ 2, 3 }, decoded.find_node.distances);
}

test "FINDNODE still rejects malformed and noncanonical distance encodings" {
    var scratch: message.DecodeScratch = .{};
    for ([_]struct { anyerror, []const u8 }{
        .{ error.UnexpectedType, &.{ 0x03, 0xc3, 0x01, 0xc1, 0xc0 } }, // A list is not an integer.
        .{ error.InvalidEncoding, &.{ 0x03, 0xc5, 0x01, 0xc3, 0x82, 0x00, 0x01 } }, // Leading zero.
        .{ error.InvalidEncoding, &.{ 0x03, 0xc4, 0x01, 0xc2, 0x81, 0x01 } }, // Noncanonical short string.
        .{ error.InvalidEncoding, &.{ 0x03, 0xc4, 0x01, 0xc2, 0x82, 0x01 } }, // Truncated integer.
        .{ error.UnexpectedType, &.{ 0x03, 0xc6, 0x01, 0xc4, 0x82, 0x01, 0x01, 0xc0 } }, // 257 then a list.
        .{ error.Overflow, &.{ 0x03, 0xcc, 0x01, 0xca, 0x89, 0x01, 0, 0, 0, 0, 0, 0, 0, 0 } }, // Integer overflow.
    }) |case| try std.testing.expectError(case[0], message.Message.decode(case[1], &scratch));
    const oversized = @as([constants.ordinary_plaintext_size_max + 1]u8, @splat(0));
    try std.testing.expectError(error.InvalidMessage, message.Message.decode(&oversized, &scratch));
}

test "FINDNODE local encoding still rejects out-of-range distances" {
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    for ([_]u16{ 257, std.math.maxInt(u16) }) |distance| {
        const outbound: message.Message = .{ .find_node = .{ .request_id = try .init(&.{1}), .distances = &.{ 0, distance } } };
        try std.testing.expectError(error.InvalidMessage, outbound.encode(&encoded));
    }
}

test "NODES enforces the bounded ENR count" {
    const request_id = try message.RequestId.init(&.{});
    const enrs = @as([types.findnode_result_max + 1][]const u8, @splat(&.{0x80}));
    const nodes = message.Message{ .nodes = .{
        .request_id = request_id,
        .total = 1,
        .enrs = &enrs,
    } };
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    try std.testing.expectError(error.InvalidMessage, nodes.encode(&encoded));
}

test "message decoder rejects invalid PONG endpoints and excessive NODES records" {
    var encoded: [128]u8 = undefined;
    var scratch: message.DecodeScratch = .{};
    for ([_]struct { ip: []const u8, port: u64 }{
        .{ .ip = &.{ 127, 0, 0, 1, 1 }, .port = 9000 },
        .{ .ip = &.{ 127, 0, 0, 1 }, .port = 65_536 },
    }) |case| {
        encoded[0] = 2;
        var writer = rlp.Writer.init(encoded[1..]);
        const outer = try writer.beginList();
        try writer.writeBytes(&.{1});
        try writer.writeUint(1);
        try writer.writeBytes(case.ip);
        try writer.writeUint(case.port);
        writer.finishList(outer);
        try std.testing.expectError(error.InvalidMessage, message.Message.decode(encoded[0 .. 1 + writer.bytes().len], &scratch));
    }
    encoded[0] = 4;
    var writer = rlp.Writer.init(encoded[1..]);
    const outer = try writer.beginList();
    try writer.writeBytes(&.{1});
    try writer.writeUint(1);
    const records = try writer.beginList();
    for (0..types.findnode_result_max + 1) |_| try writer.writeBytes(&.{});
    writer.finishList(records);
    writer.finishList(outer);
    try std.testing.expectError(error.InvalidMessage, message.Message.decode(encoded[0 .. 1 + writer.bytes().len], &scratch));
}

test "FINDNODE decoding publishes each distance once" {
    const request_id = try message.RequestId.init(&.{0x01});
    const find_node = message.Message{ .find_node = .{
        .request_id = request_id,
        .distances = &.{ 256, 0, 256, 1, 0 },
    } };
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const bytes = try find_node.encode(&encoded);
    var scratch: message.DecodeScratch = .{};
    const decoded = try message.Message.decode(bytes, &scratch);
    try std.testing.expectEqualSlices(u16, &.{ 256, 0, 1 }, decoded.find_node.distances);
}

test "FINDNODE decoder bounds large duplicate lists by distinct values" {
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    encoded[0] = 0x03;
    var writer = rlp.Writer.init(encoded[1..]);
    const outer = try writer.beginList();
    try writer.writeBytes(&.{0x01});
    const distances = try writer.beginList();
    for (0..300) |_| try writer.writeUint(256);
    writer.finishList(distances);
    writer.finishList(outer);
    const encoded_length = writer.bytes().len + 1;
    var scratch: message.DecodeScratch = .{};
    const decoded = try message.Message.decode(encoded[0..encoded_length], &scratch);
    try std.testing.expectEqualSlices(u16, &.{256}, decoded.find_node.distances);

    const outbound = message.Message{ .find_node = .{
        .request_id = try message.RequestId.init(&.{0x01}),
        .distances = &(@as([types.distance_count + 1]u16, @splat(0))),
    } };
    try std.testing.expectError(error.InvalidMessage, outbound.encode(&encoded));
}

test "messages encode to and decode from reference bytes" {
    const one = try message.RequestId.init(&.{1});
    const sigp_id = try message.RequestId.init(hexBytes("71ecff421fbfdd56"));
    const sigp_payload = hexBytes("0100a028839e1549000003ef001000007619dde7");
    // Vectors from nim-eth test_discoveryv5_encoding.nim, @chainsafe/discv5 codec.test.ts and sigp/discv5 rpc.rs.
    const cases = [_]struct { message: message.Message, bytes: []const u8 }{
        .{ .message = .{ .ping = .{ .request_id = one, .enr_sequence = 1 } }, .bytes = hexBytes("01c20101") },
        .{ .message = .{ .pong = .{
            .request_id = one,
            .enr_sequence = 1,
            .recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } },
            .recipient_port = 5_000,
        } }, .bytes = hexBytes("02ca0101847f000001821388") },
        .{ .message = .{ .pong = .{
            .request_id = one,
            .enr_sequence = 1,
            .recipient_ip = .{ .ip4 = .{ 127, 0, 0, 1 } },
            .recipient_port = 255,
        } }, .bytes = hexBytes("02c90101847f00000181ff") },
        .{ .message = .{ .pong = .{
            .request_id = one,
            .enr_sequence = 1,
            .recipient_ip = .{ .ip6 = @splat(0xaa) },
            .recipient_port = 5_000,
        } }, .bytes = hexBytes("02d6010190aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa821388") },
        .{ .message = .{ .find_node = .{ .request_id = one, .distances = &.{250} } }, .bytes = hexBytes("03c401c281fa") },
        .{ .message = .{ .find_node = .{ .request_id = one, .distances = &.{256} } }, .bytes = hexBytes("03c501c3820100") },
        .{ .message = .{ .find_node = .{ .request_id = one, .distances = &.{ 256, 255 } } }, .bytes = hexBytes("03c701c582010081ff") },
        .{ .message = .{ .nodes = .{ .request_id = one, .total = 1, .enrs = &.{} } }, .bytes = hexBytes("04c30101c0") },
        .{ .message = .{ .talk_request = .{
            .request_id = one,
            .protocol = "echo",
            .request = "hi",
        } }, .bytes = hexBytes("05c901846563686f826869") },
        .{ .message = .{ .talk_request = .{
            .request_id = sigp_id,
            .protocol = hexBytes("757470"),
            .request = sigp_payload,
        } }, .bytes = hexBytes("05e28871ecff421fbfdd5683757470940100a028839e1549000003ef001000007619dde7") },
        .{ .message = .{ .talk_response = .{ .request_id = one, .response = "hi" } }, .bytes = hexBytes("06c401826869") },
        .{ .message = .{ .talk_response = .{
            .request_id = sigp_id,
            .response = sigp_payload,
        } }, .bytes = hexBytes("06de8871ecff421fbfdd56940100a028839e1549000003ef001000007619dde7") },
    };

    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var scratch: message.DecodeScratch = .{};
    for (&cases, 0..) |*case, index| {
        errdefer std.debug.print("reference message case {d}\n", .{index});
        try std.testing.expectEqualSlices(u8, case.bytes, try case.message.encode(&encoded));
        const decoded = try message.Message.decode(case.bytes, &scratch);
        try expectMessageEqual(&case.message, &decoded);
    }
}

test "NODES carries two reference ENRs byte for byte" {
    const first = try Record.initText("enr:-HW4QBzimRxkmT18hMKaAL3IcZF1UcfTMPyi3Q1pxwZZbcZVRI8DC5infUAB_UauARLOJtYTxaagKoGmIjzQxO2qUygBgmlkgnY0iXNlY3AyNTZrMaEDymNMrg1JrLQB2KTGtv6MVbcNEVv0AHacwUAPMljNMTg");
    const second = try Record.initText("enr:-HW4QNfxw543Ypf4HXKXdYxkyzfcxcO-6p9X986WldfVpnVTQX1xlTnWrktEWUbeTZnmgOuAY_KUhbVV1Ft98WoYUBMBgmlkgnY0iXNlY3AyNTZrMaEDDiy3QkHAxPyOgWbxp5oF1bDdlYE6dLCUUp8xfVw50jU");
    const enrs = [_][]const u8{ first.slice(), second.slice() };
    const nodes = message.Message{ .nodes = .{
        .request_id = try message.RequestId.init(&.{1}),
        .total = 1,
        .enrs = &enrs,
    } };
    // Vector from nim-eth test_discoveryv5_encoding.nim, also in @chainsafe/discv5 and Consensys/discovery.
    const expected = hexBytes("04f8f20101f8eef875b8401ce2991c64993d7c84c29a00bdc871917551c7d330fca2dd0d69c706596dc655448f030b98a77d4001fd46ae0112ce26d613c5a6a02a81a6223cd0c4edaa53280182696482763489736563703235366b31a103ca634cae0d49acb401d8a4c6b6fe8c55b70d115bf400769cc1400f3258cd3138f875b840d7f1c39e376297f81d7297758c64cb37dcc5c3beea9f57f7ce9695d7d5a67553417d719539d6ae4b445946de4d99e680eb8063f29485b555d45b7df16a1850130182696482763489736563703235366b31a1030e2cb74241c0c4fc8e8166f1a79a05d5b0dd95813a74b094529f317d5c39d235");
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    try std.testing.expectEqualSlices(u8, expected, try nodes.encode(&encoded));

    var scratch: message.DecodeScratch = .{};
    const decoded = try message.Message.decode(expected, &scratch);
    try expectMessageEqual(&nodes, &decoded);
    try std.testing.expectEqual(@as(usize, 2), decoded.nodes.enrs.len);
    const expected_ids = [_][32]u8{
        hexBytes("a448f24c6d18e575453db13171562b71999873db5b286df957af199ec94617f7").*,
        hexBytes("885bba8dfeddd49855459df852ad5b63d13a3fae593f3f9fa7e317fd43651409").*,
    };
    for (decoded.nodes.enrs, expected_ids) |raw, expected_id| {
        const record = try Record.init(raw);
        try std.testing.expectEqual(@as(u64, 1), record.sequence);
        try std.testing.expectEqual(expected_id, record.node_id);
    }
}

test "NODES decodes a 286-byte Lighthouse ENR" {
    // Vector from sigp/discv5 rpc.rs test_large_enr_hex_data.
    const data = hexBytes("04f9012b88000000000000000001f9011ef9011bb840f986dbbaaf794e76c2dcd945e01686a6566409b4cf6ab2690fcdd347e958d35c2846bf61a001486623b6c805525e73a534212d313021c29b02bd0d85e799b8b9820162876174746e657473880080010000000000836367630986636c69656e74d18a4c69676874686f75736585372e312e30846574683290ce852d7070202361ffffffffffffffff8269648276348269708492be185a83697036902a03b0c0000200f000000000ca96f001836e666484ce852d70847175696382232985717569633682232989736563703235366b31a102463c7e28da88f61941e66ae44dd6d38a27f107ca2106158746b7d7f47eb765278873796e636e6574730f837463708223288474637036822328837564708223288475647036822328");
    var scratch: message.DecodeScratch = .{};
    const decoded = try message.Message.decode(data, &scratch);
    try std.testing.expectEqualSlices(u8, &(@as([8]u8, @splat(0))), decoded.nodes.request_id.slice());
    try std.testing.expectEqual(@as(u64, 1), decoded.nodes.total);
    try std.testing.expectEqual(@as(usize, 1), decoded.nodes.enrs.len);
    try std.testing.expectEqual(@as(usize, 286), decoded.nodes.enrs[0].len);
    const record = try Record.init(decoded.nodes.enrs[0]);
    try std.testing.expectEqual(@as(u64, 354), record.sequence);
}

test "message decoder rejects extra data around TALKRESP fields" {
    var scratch: message.DecodeScratch = .{};
    // Vectors from sigp/discv5 rpc.rs reject_extra_data.
    const valid = [_]u8{ 6, 194, 0, 75 };
    const decoded = try message.Message.decode(&valid, &scratch);
    try std.testing.expectEqualSlices(u8, &.{0}, decoded.talk_response.request_id.slice());
    try std.testing.expectEqualSlices(u8, &.{75}, decoded.talk_response.response);
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    try std.testing.expectEqualSlices(u8, &valid, try decoded.encode(&encoded));

    for ([_][]const u8{
        &.{ 6, 193, 0, 75, 252 },
        &.{ 6, 194, 0, 75, 252 },
        &.{ 6, 193, 0, 63 },
        &.{ 6, 193, 128, 75 },
        &.{ 6, 193, 128, 128 },
    }, 0..) |bytes, index| {
        errdefer std.debug.print("extra data case {d}\n", .{index});
        try std.testing.expectError(error.InvalidEncoding, message.Message.decode(bytes, &scratch));
    }
}

test "TALK messages fill the ordinary plaintext limit and no further" {
    const request_id = try message.RequestId.init(&.{ 1, 2, 3, 4, 5, 6, 7, 8 });
    const payload = @as([1_178]u8, @splat(5));
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    var scratch: message.DecodeScratch = .{};

    const response = message.Message{ .talk_response = .{ .request_id = request_id, .response = payload[0..1_177] } };
    const response_bytes = try response.encode(&encoded);
    try std.testing.expectEqual(constants.ordinary_plaintext_size_max, response_bytes.len);
    const decoded = try message.Message.decode(response_bytes, &scratch);
    try std.testing.expectEqual(@as(usize, 1_177), decoded.talk_response.response.len);

    const fitting = message.Message{ .talk_request = .{ .request_id = request_id, .protocol = "echo", .request = payload[0..1_172] } };
    try std.testing.expectEqual(constants.ordinary_plaintext_size_max, (try fitting.encode(&encoded)).len);
    const oversized = message.Message{ .talk_request = .{ .request_id = request_id, .protocol = "echo", .request = payload[0..1_173] } };
    try std.testing.expectError(error.BufferTooSmall, oversized.encode(&encoded));
}

test "message decoder rejects unknown codes and list-typed request IDs" {
    var scratch: message.DecodeScratch = .{};
    // Vectors from Consensys/discovery OrdinaryMessagePacketTest.
    try std.testing.expectError(error.UnsupportedMessage, message.Message.decode(hexBytes("6fc20101"), &scratch));
    try std.testing.expectError(error.UnexpectedType, message.Message.decode(hexBytes("01c2c001"), &scratch));
}

fn expectMessageEqual(expected: *const message.Message, actual: *const message.Message) !void {
    try std.testing.expectEqual(std.meta.activeTag(expected.*), std.meta.activeTag(actual.*));
    switch (expected.*) {
        .ping => |value| try std.testing.expectEqualDeep(value, actual.ping),
        .pong => |value| try std.testing.expectEqualDeep(value, actual.pong),
        .find_node => |value| {
            try expectRequestIdEqual(value.request_id, actual.find_node.request_id);
            try std.testing.expectEqualSlices(u16, value.distances, actual.find_node.distances);
        },
        .nodes => |value| {
            try expectRequestIdEqual(value.request_id, actual.nodes.request_id);
            try std.testing.expectEqual(value.total, actual.nodes.total);
            for (value.enrs, actual.nodes.enrs) |expected_enr, actual_enr| {
                try std.testing.expectEqualSlices(u8, expected_enr, actual_enr);
            }
        },
        .talk_request => |value| {
            try expectRequestIdEqual(value.request_id, actual.talk_request.request_id);
            try std.testing.expectEqualSlices(u8, value.protocol, actual.talk_request.protocol);
            try std.testing.expectEqualSlices(u8, value.request, actual.talk_request.request);
        },
        .talk_response => |value| {
            try expectRequestIdEqual(value.request_id, actual.talk_response.request_id);
            try std.testing.expectEqualSlices(u8, value.response, actual.talk_response.response);
        },
    }
}

fn expectRequestIdEqual(expected: message.RequestId, actual: message.RequestId) !void {
    try std.testing.expectEqualSlices(u8, expected.slice(), actual.slice());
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
