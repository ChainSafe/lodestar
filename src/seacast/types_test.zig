const std = @import("std");
const testing = std.testing;

const collections = @import("collections.zig");
const types = @import("types.zig");
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const NodeConfig = types.NodeConfig;
const TimerEvent = types.TimerEvent;

test "group id of a chunk id" {
    var id: types.ChunkId = @splat(0);
    id[0] = 7;
    for (id[1..33], 0..) |*b, i| b.* = @intCast(i + 1);
    id[33] = 0x34;
    id[34] = 0x12;
    id[35] = 0xff;
    const group = GroupId.ofChunkId(&id);
    try testing.expectEqual(@as(types.TypeId, 7), group.type_id);
    try testing.expectEqual(@as(u8, 1), group.key[0]);
    try testing.expectEqual(@as(u8, 32), group.key[31]);
    try testing.expectEqual(@as(u16, 0x1234), group.index);
    try testing.expect(group.eql(&GroupId.init(7, group.key, 0x1234)));
}

test "group id and ask order by type, key, index" {
    const key_low: types.Bytes32 = @splat(1);
    var key_high = key_low;
    key_high[31] = 2;
    const a = GroupId.init(0, key_high, 9);
    const b = GroupId.init(1, key_low, 0);
    const c = GroupId.init(1, key_high, 0);
    const d = GroupId.init(1, key_high, 1);
    try testing.expectEqual(std.math.Order.lt, a.order(&b));
    try testing.expectEqual(std.math.Order.lt, b.order(&c));
    try testing.expectEqual(std.math.Order.lt, c.order(&d));
    try testing.expectEqual(std.math.Order.gt, d.order(&a));
    try testing.expectEqual(std.math.Order.eq, d.order(&d));

    const ask_low = types.Ask.init(d, 3);
    const ask_high = types.Ask.init(d, 4);
    try testing.expectEqual(std.math.Order.lt, ask_low.order(&ask_high));
    try testing.expectEqual(std.math.Order.gt, ask_low.order(&types.Ask.init(c, 900)));
}

test "generation peer id packs both halves" {
    const id = GenerationPeerId.init(5, 3);
    try testing.expectEqual(@as(types.PeerId, 5), id.peerId());
    try testing.expectEqual(@as(u32, 3), id.generation());
    const wide = GenerationPeerId.init(0x1_0000_0007, std.math.maxInt(u32));
    try testing.expectEqual(@as(types.PeerId, 7), wide.peerId());
    try testing.expectEqual(@as(u32, std.math.maxInt(u32)), wide.generation());
}

test "direction" {
    try testing.expect(types.Direction.out.includesOut());
    try testing.expect(!types.Direction.out.includesIn());
    try testing.expect(types.Direction.in.includesIn());
    try testing.expect(!types.Direction.in.includesOut());
    try testing.expect(types.Direction.both.includesIn() and types.Direction.both.includesOut());
}

test "share rounds up and saturates" {
    try testing.expectEqual(@as(u32, 0), types.share(0, 50));
    try testing.expectEqual(@as(u32, 5), types.share(9, 50));
    try testing.expectEqual(@as(u32, 9), types.share(9, 100));
    try testing.expectEqual(@as(u32, 1), types.share(1, 1));
    try testing.expectEqual(@as(u32, std.math.maxInt(u32)), types.share(std.math.maxInt(u32), 255));
}

test "durations" {
    try testing.expectEqual(@as(types.Duration, 400_000_000), types.millis(400));
    try testing.expectEqual(@as(types.Duration, 12_000_000_000), types.seconds(12));
    try testing.expectEqual(@as(types.Duration, std.math.maxInt(u64)), types.seconds(std.math.maxInt(u64)));
}

test "default node config" {
    const config: NodeConfig = .{ .hash_seed = 1, .instance = 1 };
    try testing.expectEqual(@as(usize, 2), config.rNode());
    try testing.expectEqual(types.UplinkClass.home, config.uplinkClass());
    try testing.expectEqual(types.millis(200), config.scaledIwantWindow());
    // 50 Mbit/s over 132 ms is 825 000 bytes: 68.75 chunks of 12 000.
    try testing.expectEqual(@as(usize, 69), config.windowSlots());
    try testing.expectEqual(@as(usize, 69 * 12_000), config.windowBytes());
}

test "fast uplink class needs its card" {
    var config: NodeConfig = .{ .hash_seed = 1, .instance = 1, .uplink_bps = 500_000_000 };
    try testing.expectEqual(@as(usize, 6), config.rNode());
    try testing.expectEqual(types.UplinkClass.fast, config.uplinkClass());
    config.card17_enabled = false;
    try testing.expectEqual(@as(usize, 2), config.rNode());
    try testing.expectEqual(types.UplinkClass.home, config.uplinkClass());
}

test "ask window stretches only below the ask uplink" {
    var config: NodeConfig = .{ .hash_seed = 1, .instance = 1, .uplink_bps = 20_000_000 };
    try testing.expectEqual(types.millis(500), config.scaledIwantWindow());
    config.uplink_bps = 900_000_000;
    try testing.expectEqual(types.millis(200), config.scaledIwantWindow());
    config.uplink_bps = 0;
    try testing.expectEqual(@as(types.Duration, std.math.maxInt(u64)), config.scaledIwantWindow());
}

test "window edge configurations" {
    var config: NodeConfig = .{ .hash_seed = 1, .instance = 1, .window_enabled = false };
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), config.windowSlots());
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), config.windowBytes());

    config = .{ .hash_seed = 1, .instance = 1, .uplink_bps = 0 };
    try testing.expectEqual(@as(usize, 1), config.windowSlots());
    config = .{ .hash_seed = 1, .instance = 1, .chunk_bytes = 0 };
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), config.windowSlots());
    try testing.expectEqual(@as(usize, 0), config.windowBytes());
    config = .{
        .hash_seed = 1,
        .instance = 1,
        .uplink_bps = std.math.maxInt(u64),
        .window_scale_percent = std.math.maxInt(u32),
        .rtt_ref = std.math.maxInt(u64),
        .target_delay = std.math.maxInt(u64),
    };
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), config.windowSlots());
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), config.windowBytes());
    config = .{ .hash_seed = 1, .instance = 1, .window_scale_percent = 200 };
    try testing.expectEqual(@as(usize, 138), config.windowSlots());
}

test "capacities sized for the joined types" {
    const narrow: types.TypeParams = .{ .max_indices = 64, .max_groups_per_slot = 2 };
    const wide: types.TypeParams = .{ .max_indices = 128, .max_groups_per_slot = 1 };
    var capacities: types.CapacityConfig = .{};
    capacities.sizeFor(&.{
        .{ .params = &narrow, .count = 3 },
        .{ .params = &wide, .count = 4 },
    }, 2);
    try testing.expectEqual(@as(usize, 7), capacities.max_types);
    try testing.expectEqual(@as(usize, 20), capacities.max_groups);
    try testing.expectEqual(@as(usize, 8), capacities.max_wide_groups);
    try testing.expectEqual(@as(usize, 12 * 64 + 8 * 128), capacities.max_stored_chunks);
    try testing.expectEqual(@as(usize, 64), capacities.max_peers);

    const huge: types.TypeParams = .{ .max_groups_per_slot = std.math.maxInt(u32) };
    capacities.sizeFor(&.{.{ .params = &huge, .count = std.math.maxInt(usize) }}, 9);
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), capacities.max_stored_chunks);
}

test "have and push entries" {
    var have: types.HaveEntry = .{};
    try testing.expect(!have.has(3));
    have.bits.set(3);
    try testing.expect(have.has(3));

    var push: types.PushEntry = .{};
    try testing.expect(push.isEmpty());
    push.set(4);
    push.set(70);
    try testing.expect(push.has(70));
    try testing.expectEqual(@as(u32, 2), push.popcount());
    push.clear(4);
    push.clear(70);
    try testing.expect(push.isEmpty());
    try testing.expectEqual(@as(?types.Timestamp, null), push.first_push);
}

test "timer events are keys: equal by value, hashed by value" {
    const group = GroupId.init(1, @splat(9), 2);
    const peer = GenerationPeerId.init(4, 1);
    const a: TimerEvent = .{ .promise_due = .{ .ask = .init(group, 3), .peer = peer, .due = 0 } };
    const same: TimerEvent = .{ .promise_due = .{ .ask = .init(group, 3), .peer = peer, .due = 0 } };
    const later: TimerEvent = .{ .promise_due = .{ .ask = .init(group, 4), .peer = peer, .due = 0 } };
    const other: TimerEvent = .{ .resample = .{ .group = group, .index = 3, .peer = null, .first = true } };

    try testing.expect(collections.deepEql(a, same));
    try testing.expect(!collections.deepEql(a, later));
    try testing.expect(!collections.deepEql(a, other));
    try testing.expect(!collections.deepEql(@as(TimerEvent, .heartbeat), @as(TimerEvent, .pace_tick)));
    try testing.expectEqual(collections.hash(7, a), collections.hash(7, same));
    try testing.expect(collections.hash(7, a) != collections.hash(7, later));
    try testing.expect(collections.hash(7, a) != collections.hash(8, a));
}
