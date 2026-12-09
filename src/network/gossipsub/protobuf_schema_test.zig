const std = @import("std");
const schema = @import("protobuf_schema.zig");
const pb = @import("protobuf.zig");
const wire = @import("../wire/protobuf.zig");
const constants = @import("constants.zig");
const receive = @import("receive_pool.zig");
const topic = @import("topic.zig");

test "gossip protobuf schema rejects ambiguous and malformed fields" {
    const Case = struct { shape: schema.Shape, bytes: []const u8, err: schema.Error };
    const cases = [_]Case{
        .{ .shape = .rpc, .bytes = &.{ 0, 0 }, .err = error.InvalidField },
        .{ .shape = .rpc, .bytes = &.{ 0x0b, 0x0c }, .err = error.BadWireType },
        .{ .shape = .rpc, .bytes = &.{ 0x08, 0 }, .err = error.BadWireType },
        .{ .shape = .rpc, .bytes = &.{ 0x1a, 0, 0x1a, 0 }, .err = error.DuplicateField },
        .{ .shape = .rpc, .bytes = &.{ 0x9a, 0, 0 }, .err = error.NonCanonical },
        .{ .shape = .rpc, .bytes = &.{ 0x1a, 0x80, 0 }, .err = error.NonCanonical },
        .{ .shape = .subscription, .bytes = &.{ 8, 2, 18, 1, 't' }, .err = error.InvalidBoolean },
        .{ .shape = .subscription, .bytes = &.{ 8, 1, 8, 0, 18, 1, 't' }, .err = error.DuplicateField },
        .{ .shape = .subscription, .bytes = &.{ 18, 1, 't', 18, 1, 'u' }, .err = error.DuplicateField },
        .{ .shape = .subscription, .bytes = &.{ 18, 1, 0xff }, .err = error.InvalidUtf8 },
        .{ .shape = .subscription, .bytes = &.{ 18, 0 }, .err = error.LengthLimit },
        .{ .shape = .subscription, .bytes = &.{8}, .err = error.Truncated },
        .{ .shape = .subscription, .bytes = &.{ 8, 1 }, .err = error.MissingField },
        .{ .shape = .message, .bytes = &.{ 18, 0, 34, 1, 't', 18, 0 }, .err = error.DuplicateField },
        .{ .shape = .message, .bytes = &.{ 34, 1, 't' }, .err = error.MissingField },
        .{ .shape = .ihave, .bytes = &.{ 10, 1, 't', 18, 0 }, .err = error.LengthLimit },
        .{ .shape = .iwant, .bytes = &.{ 10, 21 }, .err = error.LengthLimit },
        .{ .shape = .idontwant, .bytes = &.{ 8, 1 }, .err = error.BadWireType },
        .{ .shape = .graft, .bytes = &.{ 10, 1, 't', 8, 1 }, .err = error.BadWireType },
        .{ .shape = .prune, .bytes = &.{ 10, 1, 't', 24, 1, 24, 2 }, .err = error.DuplicateField },
    };
    for (cases) |case| {
        try std.testing.expectError(case.err, schema.validate(case.shape, case.bytes));
        try paged(case.shape, case.bytes, case.err);
    }
}

test "gossip protobuf schema preserves field order optional defaults and unsigned backoff" {
    try schema.validate(.rpc, &.{});
    try schema.validate(.rpc, &.{ 0x1a, 0 });
    try schema.validate(.subscription, &.{ 18, 1, 't' });
    try schema.validate(.subscription, &.{ 18, 1, 't', 8, 0 });
    try schema.validate(.message, &.{ 34, 1, 't', 18, 0 });
    var bytes: [32]u8 = undefined;
    var writer = wire.Writer.init(&bytes);
    writer.varintField(3, std.math.maxInt(u64));
    writer.bytesField(1, "t");
    try paged(.prune, writer.written(), null);
}

test "gossip protobuf schema bounds declarations before copying or reading their bodies" {
    var bytes: [16]u8 = undefined;
    var writer = wire.Writer.init(&bytes);
    writer.tag(2, wire.wire_len);
    writer.varint(constants.maxCompressedLen(constants.MAX_PAYLOAD_SIZE) + 1);
    try std.testing.expectError(error.LengthLimit, schema.validate(.message, writer.written()));
    writer = wire.Writer.init(&bytes);
    writer.tag(2, wire.wire_len);
    writer.varint(topic.topic_max_len + 1);
    try std.testing.expectError(error.LengthLimit, schema.validate(.subscription, writer.written()));
    writer = wire.Writer.init(&bytes);
    writer.tag(2, wire.wire_len);
    writer.varint(10);
    try std.testing.expectError(error.Truncated, schema.validate(.message, writer.written()));
}

test "gossip protobuf schema enforces complete RPC cardinality before exposing items" {
    inline for (.{ .subscription, .message, .graft }) |kind| {
        const count = switch (kind) {
            .subscription => constants.max_subscriptions_per_rpc,
            .message => constants.max_publish_per_rpc,
            .graft => constants.max_control_per_rpc,
            else => unreachable,
        };
        var item: [256]u8 = undefined;
        var writer = pb.Writer.init(&item);
        switch (kind) {
            .subscription => pb.writeSubscription(&writer, true, "t"),
            .message => pb.writeMessage(&writer, "d", "t"),
            .graft => {
                writer.tag(3, wire.wire_len);
                writer.varint(3);
                writer.bytesField(1, "t");
            },
            else => unreachable,
        }
        const bytes = try std.testing.allocator.alloc(u8, (count + 1) * writer.len + 8);
        defer std.testing.allocator.free(bytes);
        for ([_]usize{ count, count + 1 }) |n| {
            var rpc_writer = pb.Writer.init(bytes);
            if (kind == .graft) {
                rpc_writer.tag(3, wire.wire_len);
                rpc_writer.varint(n * writer.len);
            }
            for (0..n) |_| rpc_writer.bytes(writer.written());
            var rpc = pb.RpcReader.init(rpc_writer.written());
            if (n == count) {
                try schema.validate(.rpc, rpc_writer.written());
                try std.testing.expect((try rpc.next()) != null);
            } else {
                try std.testing.expectError(error.OccurrenceLimit, rpc.next());
                try std.testing.expectEqual(@as(usize, 0), rpc.top.cursor.pos);
            }
        }
    }
}

test "gossip protobuf schema bounds individual and aggregate ID lists" {
    const count = constants.max_iwant_ids_per_rpc;
    const list = try std.testing.allocator.alloc(u8, (count + 1) * wire.bytesFieldSize(1, constants.message_id_length));
    defer std.testing.allocator.free(list);
    var writer = pb.Writer.init(list);
    for (0..count) |_| writer.bytesField(1, &(@as([constants.message_id_length]u8, @splat(7))));
    try schema.validate(.iwant, writer.written());
    try paged(.iwant, writer.written(), null);
    writer.bytesField(1, &(@as([constants.message_id_length]u8, @splat(7))));
    try std.testing.expectError(error.OccurrenceLimit, schema.validate(.iwant, writer.written()));
    const list_bytes = list[0 .. list.len - 22];
    const rpc = try std.testing.allocator.alloc(u8, list_bytes.len * 4 + 64);
    defer std.testing.allocator.free(rpc);
    for ([_]usize{ 3, 4 }) |lists| {
        writer = pb.Writer.init(rpc);
        writer.tag(3, wire.wire_len);
        writer.varint(lists * wire.bytesFieldSize(2, list_bytes.len));
        for (0..lists) |_| writer.bytesField(2, list_bytes);
        if (lists == 3) try schema.validate(.rpc, writer.written()) else try std.testing.expectError(error.OccurrenceLimit, schema.validate(.rpc, writer.written()));
    }
}

test "gossip protobuf prevalidation resumes without exposing a valid prefix of an invalid frame" {
    var bytes: [256]u8 = undefined;
    var writer = pb.Writer.init(&bytes);
    pb.writeSubscription(&writer, true, "topic");
    writer.bytes(&.{ 0x1a, 0, 0x1a, 0 });
    var rpc = pb.RpcReader.init(writer.written());
    var budget: usize = 1;
    try std.testing.expectEqual(pb.RpcReader.Step.deferred, try rpc.step(&budget));
    try std.testing.expectEqual(@as(usize, 0), rpc.top.cursor.pos);
    budget = 1000;
    try std.testing.expectError(error.DuplicateField, rpc.step(&budget));
    try std.testing.expectEqual(@as(usize, 0), rpc.top.cursor.pos);
    try paged(.rpc, writer.written(), error.DuplicateField);
}

fn paged(shape: schema.Shape, bytes: []const u8, expected: ?schema.Error) !void {
    var pool = try receive.ReceivePool.init(std.testing.allocator, std.mem.alignForward(usize, @max(bytes.len, 1), receive.page_bytes));
    defer pool.deinit(std.testing.allocator);
    for ([_]usize{ 0, 1, 2, 3, 4095 }) |split| {
        const prefix = @min(bytes.len, split);
        var chain: receive.Chain = .{};
        defer pool.release(&chain);
        var copied = prefix;
        for (0..pool.next.len) |_| {
            if (copied == bytes.len) break;
            const target = pool.writable(&chain).?;
            const count = @min(target.len, bytes.len - copied);
            @memcpy(target[0..count], bytes[copied..][0..count]);
            copied += count;
            chain.len += count;
        }
        var view: receive.View = .{ .prefix = bytes[0..prefix], .pool = &pool, .first = chain.first, .len = bytes.len };
        var validator = schema.Validator.init(shape, &view);
        var terminal = false;
        for (0..schema.fields_per_rpc + 1) |_| {
            var budget: usize = 128;
            const complete = validator.advance(&view, &budget) catch |err| {
                try std.testing.expectEqual(expected.?, err);
                terminal = true;
                break;
            };
            if (complete) {
                try std.testing.expect(expected == null);
                terminal = true;
                break;
            }
        }
        try std.testing.expect(terminal);
    }
}

test "gossip protobuf extensions preserve known fields at every nesting level" {
    inline for (std.meta.tags(schema.Shape)) |shape| {
        var bytes: [256]u8 = undefined;
        var writer = pb.Writer.init(&bytes);
        switch (shape) {
            .subscription => writer.bytesField(2, "t"),
            .message => {
                writer.bytesField(2, "data");
                writer.bytesField(4, "t");
            },
            .ihave, .graft, .prune => writer.bytesField(1, "t"),
            else => {},
        }
        writer.varintField(31, 128);
        writer.bytesField(32, &.{ 0xff, 0x0b, 0x80 });
        writer.tag(33, pb.wire_i32);
        writer.bytes(&(@as([4]u8, @splat(0xff))));
        writer.tag(34, pb.wire_i64);
        writer.bytes(&(@as([8]u8, @splat(0xff))));
        try paged(shape, writer.written(), null);
    }
    const subscription = try pb.SubOpts.decode(&.{ 8, 1, 18, 1, 't', 24, 1 });
    try std.testing.expect(subscription.subscribe);
    try std.testing.expectEqualStrings("t", subscription.topic);
    const prune = try pb.Prune.decode(&.{ 10, 1, 't', 18, 2, 0xff, 0xff, 24, 9 });
    try std.testing.expectEqual(@as(u64, 9), prune.backoff);
}

test "gossip protobuf signed publication does not hide later unsigned publications" {
    inline for (.{ 1, 3, 5, 6 }) |field| {
        var body: [32]u8 = undefined;
        var message = pb.Writer.init(&body);
        message.bytesField(2, "bad");
        message.bytesField(4, "t");
        message.bytesField(field, "");
        var bytes: [128]u8 = undefined;
        var writer = pb.Writer.init(&bytes);
        writer.varintField(20, 1);
        writer.bytesField(2, message.written());
        writer.bytesField(21, &.{0xff});
        pb.writeMessage(&writer, "good", "t");
        var rpc = pb.RpcReader.init(writer.written());
        try std.testing.expect((try rpc.next()).?.message.signed);
        const good = (try rpc.next()).?.message;
        try std.testing.expect(!good.signed);
        try std.testing.expectEqualStrings("good", good.data);
        try std.testing.expect((try rpc.next()) == null);
        try paged(.rpc, writer.written(), null);
    }
}

test "gossip protobuf extensions retain per-item field and aggregate metadata limits" {
    const bytes = try std.testing.allocator.alloc(u8, schema.metadata_max + 32);
    defer std.testing.allocator.free(bytes);
    var writer = pb.Writer.init(bytes);
    writer.bytesField(4, "t");
    writer.bytesField(2, "");
    for (0..wire.Reader.field_limit - 2) |_| writer.varintField(7, 0);
    _ = try pb.Message.decode(writer.written());
    writer.varintField(7, 0);
    try std.testing.expectError(error.FieldLimit, pb.Message.decode(writer.written()));
    try paged(.message, writer.written(), error.FieldLimit);
    writer = pb.Writer.init(bytes);
    writer.tag(20, pb.wire_len);
    writer.varint(schema.metadata_max);
    @memset(bytes[writer.len..][0..schema.metadata_max], 0);
    writer.len += schema.metadata_max;
    try std.testing.expectError(error.MetadataLimit, schema.validate(.rpc, writer.written()));
}

fn validateIds(shape: schema.Shape, bytes: []const u8, seacast_ids: bool) schema.Error!void {
    var view = receive.View.contiguous(bytes);
    var validator = schema.Validator.init(shape, &view);
    validator.seacast_ids = seacast_ids;
    var budget: usize = std.math.maxInt(usize);
    std.debug.assert(try validator.advance(&view, &budget));
}

test "gossip protobuf schema takes control IDs of one byte to the longest another implementation writes only when SEACAST is enabled" {
    const seacast_control = @import("seacast/control.zig");
    var id: [seacast_control.id_max + 1]u8 = @splat(7);
    var bytes: [seacast_control.id_max + 16]u8 = undefined;
    inline for (.{ schema.Shape.ihave, schema.Shape.iwant, schema.Shape.idontwant }) |shape| {
        for (0..id.len + 1) |len| {
            var writer = wire.Writer.init(&bytes);
            if (shape == .ihave) writer.bytesField(1, "t");
            writer.bytesField(if (shape == .ihave) 2 else 1, id[0..len]);
            const stock = len == constants.message_id_length;
            const string = len >= 1 and len <= seacast_control.id_max;
            if (stock) try schema.validate(shape, writer.written()) else try std.testing.expectError(error.LengthLimit, schema.validate(shape, writer.written()));
            if (stock) try validateIds(shape, writer.written(), false) else try std.testing.expectError(error.LengthLimit, validateIds(shape, writer.written(), false));
            if (stock or string) try validateIds(shape, writer.written(), true) else try std.testing.expectError(error.LengthLimit, validateIds(shape, writer.written(), true));
        }
    }
    try std.testing.expectEqual(@as(usize, 37), seacast_control.string_min);
    try std.testing.expectEqual(@as(usize, 166), seacast_control.string_max);
    try std.testing.expectEqual(@as(usize, 38 + 1024), seacast_control.id_max);
}

test "gossip protobuf RPC carries HAVE and WANT strings beside stock IDs when enabled" {
    const seacast = @import("seacast");
    const seacast_control = @import("seacast/control.zig");
    const group = seacast.eth.payload.topicGroup(@splat(9));
    var offer_bytes: [seacast_control.string_max]u8 = undefined;
    const offer_have: seacast.Have = .initOffer(group, .fromIndices(&.{ 1, 700 }));
    const offer = seacast_control.writeOffer(&offer_have, &offer_bytes);
    var holding_bytes: [seacast_control.string_max]u8 = undefined;
    const holding_have: seacast.Have = .initHolding(group, .fromIndices(&.{ 0, seacast.max_bitmap_bits - 1 }), true, false);
    const holding = seacast_control.writeHolding(&holding_have, &holding_bytes);
    const want_ask: seacast.Want = .initDirect(group, .empty);
    const want = seacast_control.writeWant(&want_ask, 5);
    const stock: [constants.message_id_length]u8 = @splat(3);
    const chunk_id: [seacast_control.chunk_id_bytes]u8 = @splat(4);

    var bytes: [1024]u8 = undefined;
    var writer = wire.Writer.init(&bytes);
    const ihave = wire.bytesFieldSize(1, 1) + wire.bytesFieldSize(2, offer.len) + wire.bytesFieldSize(2, stock.len);
    const iwant = wire.bytesFieldSize(1, want.len) + wire.bytesFieldSize(1, chunk_id.len);
    const idontwant = wire.bytesFieldSize(1, holding.len) + wire.bytesFieldSize(1, stock.len);
    writer.tag(3, wire.wire_len);
    writer.varint(wire.bytesFieldSize(1, ihave) + wire.bytesFieldSize(2, iwant) + wire.bytesFieldSize(5, idontwant));
    writer.tag(1, wire.wire_len);
    writer.varint(ihave);
    writer.bytesField(1, "t");
    writer.bytesField(2, offer);
    writer.bytesField(2, &stock);
    writer.tag(2, wire.wire_len);
    writer.varint(iwant);
    writer.bytesField(1, &want);
    writer.bytesField(1, &chunk_id);
    writer.tag(5, wire.wire_len);
    writer.varint(idontwant);
    writer.bytesField(1, holding);
    writer.bytesField(1, &stock);

    try std.testing.expectError(error.LengthLimit, schema.validate(.rpc, writer.written()));
    var refused = pb.RpcReader.init(writer.written());
    try std.testing.expectError(error.LengthLimit, refused.next());
    try std.testing.expectEqual(@as(usize, 0), refused.top.cursor.pos);

    try validateIds(.rpc, writer.written(), true);
    var rpc = pb.RpcReader.init(writer.written());
    rpc.validator.seacast_ids = true;
    var ids = (try rpc.next()).?.ihave.ids();
    try std.testing.expect(seacast_control.readOffer((try ids.next()).?).?.bits.has(700));
    try std.testing.expectEqualSlices(u8, &stock, (try ids.next()).?);
    try std.testing.expect((try ids.next()) == null);
    ids = (try rpc.next()).?.iwant.ids();
    try std.testing.expect(seacast_control.readWant((try ids.next()).?, 0).?.bits.has(5));
    try std.testing.expectEqualSlices(u8, &chunk_id, (try ids.next()).?);
    try std.testing.expect((try ids.next()) == null);
    ids = (try rpc.next()).?.idontwant.ids();
    try std.testing.expect(seacast_control.readHolding((try ids.next()).?).?.claim_all);
    try std.testing.expectEqualSlices(u8, &stock, (try ids.next()).?);
    try std.testing.expect((try ids.next()) == null);
    try std.testing.expect((try rpc.next()) == null);
}

test "gossip protobuf metadata bound covers every ID at the longest SEACAST string and no more" {
    const seacast_control = @import("seacast/control.zig");
    const id: [seacast_control.string_max]u8 = @splat(7);
    const per_list = constants.max_iwant_ids_per_rpc;
    const list_len = per_list * wire.bytesFieldSize(1, id.len);
    const rpc = try std.testing.allocator.alloc(u8, 3 * wire.bytesFieldSize(2, list_len) + 64 + wire.bytesFieldSize(1, schema.metadata_max));
    defer std.testing.allocator.free(rpc);
    var writer = pb.Writer.init(rpc);
    writer.tag(3, wire.wire_len);
    writer.varint(3 * wire.bytesFieldSize(2, list_len));
    for (0..3) |_| {
        writer.tag(2, wire.wire_len);
        writer.varint(list_len);
        for (0..per_list) |_| writer.bytesField(1, &id);
    }
    try std.testing.expect(writer.written().len > schema.metadata_max);
    try std.testing.expect(writer.written().len <= schema.seacast_metadata_max);
    try validateIds(.rpc, writer.written(), true);
    try std.testing.expectError(error.LengthLimit, validateIds(.rpc, writer.written(), false));
    try std.testing.expectEqual(schema.metadata_max + schema.ids_per_rpc * (seacast_control.string_max + 1 - constants.message_id_length), schema.seacast_metadata_max);

    const padded = schema.seacast_metadata_max - 3 * list_len + 16;
    writer = pb.Writer.init(rpc);
    writer.tag(3, wire.wire_len);
    writer.varint(3 * wire.bytesFieldSize(2, list_len) + wire.bytesFieldSize(9, padded));
    for (0..3) |_| {
        writer.tag(2, wire.wire_len);
        writer.varint(list_len);
        for (0..per_list) |_| writer.bytesField(1, &id);
    }
    writer.tag(9, wire.wire_len);
    writer.varint(padded);
    @memset(rpc[writer.len..][0..padded], 0);
    const total = writer.len + padded;
    const refused = validateIds(.rpc, rpc[0..total], true);
    try std.testing.expect(refused == error.MetadataLimit or refused == error.LengthLimit);
}

test "gossip protobuf metadata bound is not raised by longer control IDs: an RPC's IDs together stay within it" {
    const seacast_control = @import("seacast/control.zig");
    const id: [seacast_control.id_max]u8 = @splat(7);
    const each = wire.bytesFieldSize(1, id.len);
    const fit = (schema.seacast_metadata_max - 64) / each;
    try std.testing.expect(fit < constants.max_iwant_ids_per_rpc);
    const rpc = try std.testing.allocator.alloc(u8, (fit + 1) * each + 64);
    defer std.testing.allocator.free(rpc);
    for ([_]usize{ fit, fit + 1 }) |count| {
        var writer = pb.Writer.init(rpc);
        const list_len = count * each;
        writer.tag(3, wire.wire_len);
        writer.varint(wire.bytesFieldSize(5, list_len));
        writer.tag(5, wire.wire_len);
        writer.varint(list_len);
        for (0..count) |_| writer.bytesField(1, &id);
        if (count == fit) {
            try validateIds(.rpc, writer.written(), true);
        } else {
            const refused = validateIds(.rpc, writer.written(), true);
            try std.testing.expect(refused == error.MetadataLimit or refused == error.LengthLimit);
        }
    }
}
