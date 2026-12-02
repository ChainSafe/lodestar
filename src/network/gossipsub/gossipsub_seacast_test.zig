const std = @import("std");
const Gossipsub = @import("Gossipsub.zig");
const constants = @import("constants.zig");
const test_support = @import("test_support.zig");
const topic_fixture = @import("topic_fixture.zig");
const topic_mod = @import("topic.zig");
const seacast_config = @import("seacast/config.zig");
const seacast_control = @import("seacast/control.zig");
const Now = @import("../types.zig").Now;
const wire = @import("../wire/protobuf.zig");

const testing = std.testing;
const digest = [4]u8{ 1, 2, 3, 4 };
const segment_topic = "/eth2/01020304/execution_payload_segment/ssz_snappy";
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";

pub const enabled: seacast_config.Config = .{
    .uplink_bps = 50_000_000,
    .clock = .{ .genesis_time_sec = 1_000, .slot_duration_ms = 6_000, .slots_per_epoch = 8 },
    .deferred_chunks = 8,
    .unverified_chunks = 4,
    .body_slots = 2,
};

const segment_policy = [_]@import("topic_policy.zig").Boundary{topic_fixture.segments(digest)};

pub fn enabledOptions() Gossipsub.Options {
    return .{ .random_seed = 1, .connected_capacity = 4, .topic_policy = &segment_policy, .seacast = enabled };
}

fn nowAt(ms: u64) Now {
    return Now.fromMilliseconds(.{ .mono_ms = ms, .unix_s = 1 });
}

fn idontwantRpc(out: []u8, id: []const u8) []const u8 {
    var writer = wire.Writer.init(out);
    const list = wire.bytesFieldSize(1, id.len);
    writer.tag(3, wire.wire_len);
    writer.varint(wire.bytesFieldSize(5, list));
    writer.tag(5, wire.wire_len);
    writer.varint(list);
    writer.bytesField(1, id);
    return writer.written();
}

test "the segment topic exists only with the SEACAST option and the option only with the topic" {
    try testing.expect(topic_mod.Name.parse("execution_payload_segment").?.kind == .execution_payload_segment);
    try testing.expect(topic_mod.Name.parse("execution_payload").?.kind == .execution_payload);
    try testing.expect(topic_mod.Name.parse("execution_payload_segment_0") == null);
    try testing.expect(topic_mod.parseCanonical(segment_topic).?.name.kind == .execution_payload_segment);

    var off = try test_support.init(testing.allocator, .{ .random_seed = 1 });
    defer off.deinit();
    try testing.expect(off.overlay.namespace.lookup(segment_topic) == null);
    try testing.expect(off.overlay.namespace.lookup(payload_topic) != null);
    try testing.expectError(error.InvalidTopic, test_support.subscribe(&off, segment_topic));
    const peer = test_support.addPeer(&off, .{ .index = 0, .generation = 1 }, .v1_2).?;
    try testing.expect(off.overlay.peerSubscription(&off.overlayContext(0), peer.index, segment_topic, true) == null);
    for (off.overlay.rows) |*row| try testing.expect(row.kind != .execution_payload_segment);

    try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, .{ .random_seed = 1, .topic_policy = &.{topic_fixture.segments(digest)} }));
    try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, .{ .random_seed = 1, .topic_policy = &.{topic_fixture.bytes(digest)}, .seacast = enabled }));
    for ([_]u64{ 0, seacast_config.uplink_bps_min - 1, seacast_config.uplink_bps_max + 1 }) |uplink_bps| {
        var options = enabledOptions();
        options.seacast.?.uplink_bps = uplink_bps;
        try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, options));
    }

    var on = try Gossipsub.init(testing.allocator, enabledOptions());
    defer on.deinit();
    try testing.expectEqual(off.overlay.rows.len + 1, on.overlay.rows.len);
    try testing.expect(on.overlay.namespace.lookup(segment_topic).?.kind == .execution_payload_segment);
    try test_support.subscribe(&on, segment_topic);
    try testing.expect(on.overlay.subscribed(on.overlay.findTopic(segment_topic).?));
}

test "a segment message never enters stock validation, history or the sink" {
    var g = try Gossipsub.init(testing.allocator, enabledOptions());
    defer g.deinit();
    var inbox: test_support.Inbox = .{};
    defer inbox.deinit();
    inbox.attach(&g);
    try test_support.subscribe(&g, segment_topic);
    try test_support.subscribe(&g, payload_topic);
    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
    const before = g.resourceSnapshot();
    var frame: [200]u8 = @splat(0xab);
    var compressed: [512]u8 = undefined;
    const n = try @import("snappy").raw.compress(&frame, &compressed);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer.index, .{ .data = compressed[0..n], .topic = segment_topic }, nowAt(10)));
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer.index, .{ .data = "not snappy", .topic = segment_topic }, nowAt(10)));
    try testing.expectEqual(@as(u64, 2), g.counters.seacast_chunks_unhandled);
    try testing.expectEqual(@as(usize, 0), inbox.count);
    try testing.expectEqual(before.store_entries, g.resourceSnapshot().store_entries);
    try testing.expectEqual(before.pending_validations, g.resourceSnapshot().pending_validations);
    try testing.expectEqual(@as(f64, 0), test_support.invalidDeliveries(&g));
    try testing.expectError(error.UnknownTopic, g.publish(segment_topic, &frame, nowAt(11)));
    try testing.expectEqual(before.store_entries, g.resourceSnapshot().store_entries);

    frame[0] = 1;
    const m = try @import("snappy").raw.compress(&frame, &compressed);
    try testing.expectEqual(@as(?usize, 1), test_support.receiveMessage(&g, peer.index, .{ .data = compressed[0..m], .topic = payload_topic }, nowAt(12)));
    try testing.expectEqual(@as(u64, 2), g.counters.seacast_chunks_unhandled);
}

test "a control string is a schema error unless SEACAST is enabled" {
    var holding: [seacast_control.string_max]u8 = @splat(0);
    holding[0..5].* = "HAVE\x04".*;
    var bytes: [256]u8 = undefined;
    const rpc = idontwantRpc(&bytes, &holding);
    const stock: [constants.message_id_length]u8 = @splat(1);
    var stock_bytes: [64]u8 = undefined;
    const stock_rpc = idontwantRpc(&stock_bytes, &stock);

    inline for (.{ false, true }) |on| {
        var g = if (on) try Gossipsub.init(testing.allocator, enabledOptions()) else try test_support.init(testing.allocator, .{ .random_seed = 1 });
        defer g.deinit();
        const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
        const io = &g.sessions.rows[peer.index].io;
        try testing.expectEqual(on, io.seacast_ids);
        var count: usize = 0;
        var items: usize = 16;
        io.startRpc(stock_rpc);
        try testing.expect(try test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        io.rpc = null;
        io.startRpc(rpc);
        if (on) {
            try testing.expect(try test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        } else {
            try testing.expectError(error.LengthLimit, test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        }
        io.rpc = null;
        io.startSession();
        try testing.expectEqual(on, io.seacast_ids);
    }
}
