const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const protobuf = @import("../protobuf.zig");
const control = @import("control.zig");
const fixture = @import("fixture.zig");
const frame_pool = @import("frame_pool.zig");
const wire = @import("wire.zig");

const testing = std.testing;
const payload = seacast.eth.payload;
const topic = "/eth2/00000000/execution_payload_segment/ssz_snappy";

fn pool(frames: u32) !frame_pool.FramePool {
    return frame_pool.FramePool.init(testing.allocator, .{ .frame_slots = frames - 1, .large_slots = 1, .body_slots = 1, .body_bytes = 64 });
}

/// `varint(value)`, written apart from the code under test.
fn varint(out: *std.ArrayList(u8), value: usize) !void {
    var rest = value;
    while (rest >= 0x80) : (rest >>= 7) try out.append(testing.allocator, @intCast(rest & 0x7f | 0x80));
    try out.append(testing.allocator, @intCast(rest));
}

fn field(out: *std.ArrayList(u8), number: u8, bytes: []const u8) !void {
    try out.append(testing.allocator, number << 3 | 2);
    try varint(out, bytes.len);
    try out.appendSlice(testing.allocator, bytes);
}

test "a segment message is decompressed into a slot only once its declared length is a frame's" {
    var frames = try pool(2);
    defer frames.deinit(testing.allocator);
    var plain: fixture.Frame = undefined;
    fixture.fill(1, &plain);
    var data: fixture.Data = undefined;

    for ([_]usize{ payload.chunk_fixed, 17_000, payload.max_frame_bytes }) |len| {
        const result = wire.decompress(&frames, fixture.compress(plain[0..len], &data));
        try testing.expectEqualSlices(u8, plain[0..len], result.frame.bytes());
        try testing.expectEqual(@as(u32, 1), frames.accounting().frames_free);
        try testing.expectEqual(@as(u32, @intFromBool(len > frame_pool.standard_frame_bytes)), frames.accounting().large_held);
        frames.release(result.frame);
    }

    try testing.expect(wire.decompress(&frames, fixture.compress(plain[0 .. payload.chunk_fixed - 1], &data)) == .size);
    var long: [payload.max_frame_bytes + 1]u8 = @splat(0);
    var long_data: [wire.chunk_data_max + 64]u8 = undefined;
    const long_len = try snappy.raw.compress(&long, &long_data);
    try testing.expect(wire.decompress(&frames, long_data[0..long_len]) == .size);
    // A length of a gibibyte declared by five bytes, and the longest a varint says.
    try testing.expect(wire.decompress(&frames, &.{ 0x80, 0x80, 0x80, 0x80, 0x04, 0x00 }) == .size);
    try testing.expect(wire.decompress(&frames, &.{ 0xff, 0xff, 0xff, 0xff, 0x0f, 0x00 }) == .size);
    try testing.expect(wire.decompress(&frames, &.{}) == .size);
    @memset(&long_data, 0xaa);
    try testing.expect(wire.decompress(&frames, &long_data) == .size);
    try testing.expect(wire.decompress(&frames, &.{ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff }) == .malformed);

    const whole = fixture.compress(plain[0..17_000], &data);
    for ([_]usize{ 3, whole.len / 2, whole.len - 1 }) |cut| {
        try testing.expect(wire.decompress(&frames, whole[0..cut]) == .malformed);
    }
    // A block that is whole and has more behind it than any frame's compression is long.
    var padded: [wire.chunk_data_max + 1]u8 = @splat(0);
    @memcpy(padded[0..whole.len], whole);
    try testing.expect(wire.decompress(&frames, &padded) == .size);
    try testing.expect(wire.decompress(&frames, padded[0..wire.chunk_data_max]) == .malformed);
    var corrupt = data;
    corrupt[0] += 1;
    try testing.expect(wire.decompress(&frames, corrupt[0..whole.len]) == .malformed);
    try testing.expectEqual(@as(u32, 2), frames.accounting().frames_free);

    // A frame of the unit's size takes the large slot when its own class has none; a
    // longer one takes no other.
    const unit = fixture.compress(plain[0..16_000], &data);
    const first = wire.decompress(&frames, unit).frame;
    try testing.expectEqual(@as(u32, 0), frames.accounting().large_held);
    const second = wire.decompress(&frames, unit).frame;
    try testing.expectEqual(@as(u32, 1), frames.accounting().large_held);
    try testing.expect(wire.decompress(&frames, unit) == .exhausted);
    var longest_data: fixture.Data = undefined;
    const longest = fixture.compress(plain[0..payload.max_frame_bytes], &longest_data);
    try testing.expect(wire.decompress(&frames, longest) == .exhausted);
    frames.release(first);
    try testing.expect(wire.decompress(&frames, longest) == .exhausted);
    frames.release(second);
    _ = frames.accounting();
}

test "a chunk's RPC is the stock message of its compressed frame and never passes its bytes" {
    var plain: fixture.Frame = undefined;
    fixture.fill(2, &plain);
    var out: [wire.chunk_rpc_max]u8 = undefined;
    for ([_]usize{ payload.chunk_fixed, 17_000, payload.max_frame_bytes }) |len| {
        var guarded: [wire.chunk_rpc_max + 64]u8 = @splat(0x5a);
        const written = wire.writeChunk(guarded[0..wire.chunk_rpc_max], topic, plain[0..len]).?;
        try testing.expect(std.mem.allEqual(u8, guarded[wire.chunk_rpc_max..], 0x5a));

        var data: fixture.Data = undefined;
        const compressed = fixture.compress(plain[0..len], &data);
        var expected: [wire.chunk_rpc_max]u8 = undefined;
        var writer = protobuf.Writer.init(&expected);
        writer.varint(protobuf.messageSize(compressed, topic));
        protobuf.writeMessage(&writer, compressed, topic);
        try testing.expectEqualSlices(u8, writer.written(), written);

        var body = protobuf.Reader.init(written);
        const rpc_len = try body.varint();
        try testing.expectEqual(written.len, body.pos + rpc_len);
        var rpc = protobuf.RpcReader.init(written[body.pos..]);
        const message = (try rpc.next()).?.message;
        try testing.expectEqualStrings(topic, message.topic);
        try testing.expect(!message.signed);
        var back: fixture.Frame = undefined;
        try testing.expectEqual(len, try snappy.raw.uncompress(message.data, &back));
        try testing.expectEqualSlices(u8, plain[0..len], back[0..len]);
        try testing.expect(try rpc.next() == null);
    }
    try testing.expect(wire.writeChunk(out[0 .. wire.chunk_rpc_max - 1], topic, plain[0..payload.max_frame_bytes]) == null);
    try testing.expect(wire.writeChunk(out[0..64], topic, plain[0..200]) == null);
}

test "control RPCs have pq-silver's layout byte for byte and parse with the stock decoder" {
    const ids = [_][]const u8{ &(@as([43]u8, @splat(1))), &(@as([56]u8, @splat(2))), &(@as([control.string_max]u8, @splat(3))) };
    inline for (.{ .{ wire.field_ihave, @as(?[]const u8, topic) }, .{ wire.field_iwant, null }, .{ wire.field_idontwant, null } }) |case| {
        var out: [1024]u8 = undefined;
        var frame = wire.ControlFrame.begin(&out, case[0], case[1]).?;
        for (ids) |id| try testing.expect(frame.add(id));
        const written = frame.finish().?;

        var entry: std.ArrayList(u8) = .empty;
        defer entry.deinit(testing.allocator);
        if (case[1]) |name| try field(&entry, 1, name);
        for (ids) |id| try field(&entry, if (case[1] != null) 2 else 1, id);
        var body: std.ArrayList(u8) = .empty;
        defer body.deinit(testing.allocator);
        try field(&body, case[0], entry.items);
        var rpc_bytes: std.ArrayList(u8) = .empty;
        defer rpc_bytes.deinit(testing.allocator);
        try field(&rpc_bytes, 3, body.items);
        var expected: std.ArrayList(u8) = .empty;
        defer expected.deinit(testing.allocator);
        try varint(&expected, rpc_bytes.items.len);
        try expected.appendSlice(testing.allocator, rpc_bytes.items);
        try testing.expectEqualSlices(u8, expected.items, written);

        var rpc = protobuf.RpcReader.init(rpc_bytes.items);
        rpc.validator.seacast_ids = true;
        const item = (try rpc.next()).?;
        var listed = switch (item) {
            .ihave => |have| blk: {
                try testing.expectEqualStrings(topic, have.topic);
                break :blk have.ids();
            },
            .iwant, .idontwant => |list| list.ids(),
            else => return error.TestUnexpectedItem,
        };
        try testing.expectEqual(@as(u32, case[0]), @as(u32, switch (item) {
            .ihave => wire.field_ihave,
            .iwant => wire.field_iwant,
            .idontwant => wire.field_idontwant,
            else => 0,
        }));
        for (ids) |id| try testing.expectEqualSlices(u8, id, (try listed.next()).?);
        try testing.expect(try listed.next() == null);
        try testing.expect(try rpc.next() == null);
    }
}

test "a control RPC takes IDs only while they fit its bytes and its list" {
    var guarded: [600]u8 = @splat(0x5a);
    const out = guarded[0..512];
    try testing.expect(wire.ControlFrame.begin(out[0..100], wire.field_iwant, null) == null);
    var frame = wire.ControlFrame.begin(out, wire.field_iwant, null).?;
    try testing.expect(frame.finish() == null);
    const id: [43]u8 = @splat(9);
    var taken: usize = 0;
    for (0..64) |_| {
        if (!frame.add(&id)) break;
        taken += 1;
    }
    try testing.expectEqual(@as(usize, (512 - 17) / 45), taken);
    try testing.expect(!frame.add(&id));
    const written = frame.finish().?;
    try testing.expect(written.len <= out.len and written.ptr == out.ptr);
    try testing.expect(std.mem.allEqual(u8, guarded[512..], 0x5a));

    var large: [wire.ids_per_rpc * 45 + 4096]u8 = undefined;
    var full = wire.ControlFrame.begin(&large, wire.field_idontwant, null).?;
    for (0..wire.ids_per_rpc) |_| try testing.expect(full.add(&id));
    try testing.expect(!full.add(&id));
    const frame_bytes = full.finish().?;
    var body = protobuf.Reader.init(frame_bytes);
    _ = try body.varint();
    var rpc = protobuf.RpcReader.init(frame_bytes[body.pos..]);
    rpc.validator.seacast_ids = true;
    var listed = (try rpc.next()).?.idontwant.ids();
    var count: usize = 0;
    while (try listed.next()) |_| count += 1;
    try testing.expectEqual(wire.ids_per_rpc, count);
}
