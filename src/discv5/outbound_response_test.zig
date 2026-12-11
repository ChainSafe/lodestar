const std = @import("std");
const enr = @import("identity/enr.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const test_support = @import("test_support.zig");

const fakeEndpoint = test_support.fakeEndpoint;

test "an unprepared response is complete and yields nothing" {
    const response = OutboundResponse{};
    var raw: OutboundResponse.RawRecords = undefined;
    try std.testing.expect(response.complete());
    try std.testing.expect(response.next(&raw) == null);
}

test "empty NODES response is one packet" {
    var response: OutboundResponse = .{};
    response.prepareNodes(
        fakeEndpoint(0x11, 9_001),
        try message.RequestId.init(&.{0x01}),
        0,
    );
    var raw: OutboundResponse.RawRecords = undefined;
    const next = response.next(&raw).?;
    try std.testing.expectEqual(@as(u64, 1), next.nodes.total);
    try std.testing.expectEqual(@as(usize, 0), next.nodes.enrs.len);
    response.advance();
    try std.testing.expect(response.complete());
    try std.testing.expect(response.next(&raw) == null);
}

test "maximum ENRs are fragmented by encoded size" {
    var response: OutboundResponse = .{};
    for (&response.records) |*record| record.* = maximumRecord();
    response.prepareNodes(
        fakeEndpoint(0x11, 9_001),
        try message.RequestId.init(&.{0x01}),
        response.records.len,
    );

    var packet_count: usize = 0;
    var record_count: usize = 0;
    var raw: OutboundResponse.RawRecords = undefined;
    var retry_raw: OutboundResponse.RawRecords = undefined;
    while (response.next(&raw)) |next| {
        const retry = response.next(&retry_raw).?;
        try std.testing.expectEqual(next.nodes.enrs.len, retry.nodes.enrs.len);
        var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
        _ = try next.encode(&encoded);
        try std.testing.expect(next.nodes.total > 1);
        try std.testing.expect(next.nodes.enrs.len > 0);
        packet_count += 1;
        record_count += next.nodes.enrs.len;
        response.advance();
    }
    try std.testing.expect(response.complete());
    try std.testing.expectEqual(response.records.len, record_count);
    try std.testing.expectEqual(@as(usize, 6), packet_count);
}

test "NODES packets are cut where one more record stops fitting" {
    const sizes = [_]u16{ 100, 150, 187, 240, 257, 259, 286, 300 };
    const request_ids = [_][]const u8{ &.{}, &.{0x01}, &.{0x80}, &.{ 1, 2, 3, 4, 5, 6, 7, 8 } };
    for (request_ids) |id_bytes| {
        const request_id = try message.RequestId.init(id_bytes);
        for (0..sizes.len) |offset| {
            var response: OutboundResponse = .{};
            for (&response.records, 0..) |*record, index| {
                record.* = recordOfSize(sizes[(index * 3 + offset) % sizes.len]);
            }
            response.prepareNodes(fakeEndpoint(0x11, 9_001), request_id, response.records.len);

            var raw: OutboundResponse.RawRecords = undefined;
            var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
            var record_count: usize = 0;
            while (response.next(&raw)) |next| {
                _ = try next.encode(&encoded);
                record_count += next.nodes.enrs.len;
                if (record_count < response.records.len) {
                    var widened: [types.findnode_result_max][]const u8 = undefined;
                    const fitted = next.nodes.enrs.len;
                    @memcpy(widened[0..fitted], next.nodes.enrs);
                    widened[fitted] = response.records[record_count].slice();
                    var overfull = next;
                    overfull.nodes.enrs = widened[0 .. fitted + 1];
                    try std.testing.expectError(error.InvalidMessage, overfull.encode(&encoded));
                }
                response.advance();
            }
            try std.testing.expectEqual(response.records.len, record_count);
        }
    }
}

test "small records share one NODES packet" {
    var response: OutboundResponse = .{};
    for (&response.records) |*record| record.* = recordOfSize(12);
    response.prepareNodes(
        fakeEndpoint(0x11, 9_001),
        try message.RequestId.init(&.{0x01}),
        response.records.len,
    );
    var raw: OutboundResponse.RawRecords = undefined;
    const next = response.next(&raw).?;
    try std.testing.expectEqual(@as(u64, 1), next.nodes.total);
    try std.testing.expectEqual(response.records.len, next.nodes.enrs.len);
    var encoded: [constants.ordinary_plaintext_size_max]u8 = undefined;
    _ = try next.encode(&encoded);
}

test "PONG reports the authenticated source address" {
    var response: OutboundResponse = .{};
    const peer = types.Endpoint{
        .node_id = @as([32]u8, @splat(0x11)),
        .address = .{ .ip6 = .{
            .octets = @as([16]u8, @splat(0x22)),
            .port = 9_001,
        } },
    };
    response.preparePong(
        peer,
        try message.RequestId.init(&.{0x01}),
        7,
    );
    var raw: OutboundResponse.RawRecords = undefined;
    const next = response.next(&raw).?;
    try std.testing.expectEqual(@as(u64, 7), next.pong.enr_sequence);
    try std.testing.expectEqual(@as(u16, 9_001), next.pong.recipient_port);
    try std.testing.expectEqual(@as([16]u8, @splat(0x22)), next.pong.recipient_ip.ip6);
    response.advance();
    try std.testing.expect(response.complete());
}

test "TALKRESP is one empty packet" {
    var response: OutboundResponse = .{};
    const request_id = try message.RequestId.init(&.{0x01});
    response.prepareTalkResponse(fakeEndpoint(1, 9_000), request_id);
    var raw: OutboundResponse.RawRecords = undefined;
    const next = response.next(&raw).?;
    try std.testing.expectEqualSlices(u8, request_id.slice(), next.talk_response.request_id.slice());
    try std.testing.expectEqual(@as(usize, 0), next.talk_response.response.len);
    response.advance();
    try std.testing.expect(response.complete());
    try std.testing.expect(response.next(&raw) == null);
}

fn maximumRecord() enr.Record {
    return recordOfSize(constants.enr_size_max);
}

/// A fake ENR for size tests. One zero-filled RLP list of `size` bytes in total.
fn recordOfSize(size: u16) enr.Record {
    std.debug.assert(size >= 1 and size <= constants.enr_size_max);
    // `size` cannot be 57 or 258. When the contents grow past 55 or 255 bytes the prefix
    // grows by a byte too, so the total skips from 56 to 58 and from 257 to 259.
    std.debug.assert(size != 57 and size != 258);
    var record: enr.Record = undefined;
    @memset(&record.bytes, 0);
    record.length = size;
    if (size <= 56) {
        record.bytes[0] = 0xc0 + @as(u8, @intCast(size - 1));
    } else if (size <= 257) {
        record.bytes[0] = 0xf8;
        record.bytes[1] = @intCast(size - 2);
    } else {
        record.bytes[0] = 0xf9;
        std.mem.writeInt(u16, record.bytes[1..3], size - 3, .big);
    }
    return record;
}
