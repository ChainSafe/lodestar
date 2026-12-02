const std = @import("std");
const seacast = @import("seacast");
const chain_mirror = @import("chain_mirror.zig");
const time = @import("../../time.zig");
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const ChainMirror = chain_mirror.ChainMirror;
const payload = seacast.eth.payload;
const ns_per_ms = std.time.ns_per_ms;

const genesis_ms: u64 = 1_000_000;
const slot_ms: u64 = 6_000;

pub const config: chain_mirror.Config = .{
    .clock = .{ .genesis_time_sec = genesis_ms / 1000, .slot_duration_ms = slot_ms, .slots_per_epoch = 8 },
    .peers = 4,
    .blocks = 4,
    .groups = 16,
};

pub fn nowAt(mono_ms: u64, unix_ms: u64) time.Now {
    return .{ .monotonic = time.milliseconds(mono_ms), .wall = .{ .clock = .real, .raw = .fromNanoseconds(@as(i96, unix_ms) * ns_per_ms) } };
}

/// The sample `ms` into `slot`, on a monotonic clock that read 50 000 ms at genesis.
pub fn inSlot(slot: u64, ms: u64) time.Now {
    return nowAt(50_000 + slot * slot_ms + ms, genesis_ms + slot * slot_ms + ms);
}

fn monoStart(slot: u64) u64 {
    return (50_000 + slot * slot_ms) * ns_per_ms;
}

test "the tables are allocated once and the chain interface answers from them" {
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    var mirror = try ChainMirror.init(counting.allocator(), config);
    defer mirror.deinit(counting.allocator());
    try testing.expectEqual(ChainMirror.allocatedBytes(&config), counting.bytes);
    counting.byte_limit = counting.bytes;

    const root: [32]u8 = @splat(1);
    const group_id: [32]u8 = @splat(2);
    try testing.expectEqual(payload.Commitment.unknown, mirror.commitment(&root));
    mirror.installBlock(root, 9, null);
    try testing.expectEqual(payload.Commitment.none, mirror.commitment(&root));
    try testing.expectEqual(@as(?u64, 9), mirror.blockSlot(&root));
    mirror.installBlock(root, 9, group_id);
    const committed = mirror.commitment(&root).committed;
    try testing.expectEqual(@as(u64, 9), committed.slot);
    try testing.expectEqualSlices(u8, &group_id, &committed.group_id);
    const key = payload.groupKey(&group_id, 9);
    try testing.expect(mirror.commits(&key));
    try testing.expect(!mirror.commits(&payload.groupKey(&group_id, 10)));
    try testing.expect(!mirror.commits(&group_id));

    for (2..6) |i| mirror.installBlock(@splat(@intCast(i)), 10 + i, null);
    try testing.expectEqual(payload.Commitment.unknown, mirror.commitment(&root));
    try testing.expect(!mirror.commits(&key));
    const kept: [32]u8 = @splat(5);
    try testing.expectEqual(payload.Commitment.none, mirror.commitment(&kept));
    mirror.removeBlock(&kept);
    try testing.expectEqual(payload.Commitment.unknown, mirror.commitment(&kept));
    mirror.removeBlock(&kept);
    const zero: [32]u8 = @splat(0);
    try testing.expectEqual(payload.Commitment.unknown, mirror.commitment(&zero));
    try testing.expect(!mirror.commits(&zero));

    const id: [32]u8 = @splat(9);
    mirror.setNodeId(3, id);
    try testing.expectEqualSlices(u8, &id, &mirror.nodeId(3));
    try testing.expectEqualSlices(u8, &zero, &mirror.nodeId(2));
    try testing.expectEqualSlices(u8, &zero, &mirror.nodeId(4));
    try testing.expectEqualSlices(u8, &zero, &mirror.nodeId(std.math.maxInt(u64)));
}

test "a slot's deadline is the end of its live window and any other slot has none" {
    var mirror = try ChainMirror.init(testing.allocator, config);
    defer mirror.deinit(testing.allocator);
    try testing.expect(mirror.deadline(0) == null);
    mirror.setNow(nowAt(1, genesis_ms - 1));
    try testing.expect(mirror.deadline(0) == null);

    mirror.setNow(inSlot(10, 100));
    try testing.expectEqual(@as(?u64, monoStart(12)), mirror.deadline(10));
    try testing.expectEqual(@as(?u64, monoStart(11)), mirror.deadline(9));
    try testing.expectEqual(@as(?u64, monoStart(13)), mirror.deadline(11));
    try testing.expect(mirror.deadline(8) == null);
    try testing.expect(mirror.deadline(12) == null);
    try testing.expect(mirror.deadline(0) == null);
    for ([_]u64{ std.math.maxInt(u64), std.math.maxInt(u64) - 1, std.math.maxInt(u64) / slot_ms, 1 << 63, 1 << 40 }) |slot| {
        try testing.expect(mirror.deadline(slot) == null);
    }

    mirror.setNow(inSlot(10, 5_999));
    try testing.expectEqual(@as(?u64, monoStart(12)), mirror.deadline(10));
    mirror.setNow(inSlot(11, 0));
    try testing.expectEqual(@as(?u64, monoStart(12)), mirror.deadline(10));
    try testing.expect(mirror.deadline(9) == null);
    mirror.setNow(inSlot(12, 0));
    try testing.expect(mirror.deadline(10) == null);
    try testing.expectEqual(@as(u64, 1), mirror.resyncs);
}

test "the monotonic time of a slot moves only when the clocks part" {
    var mirror = try ChainMirror.init(testing.allocator, config);
    defer mirror.deinit(testing.allocator);
    mirror.setNow(inSlot(3, 0));
    const before = mirror.deadline(3).?;
    mirror.setNow(nowAt(50_000 + 3 * slot_ms + 1_000, genesis_ms + 3 * slot_ms + 1_400));
    try testing.expectEqual(before, mirror.deadline(3).?);
    try testing.expectEqual(@as(u64, 0), mirror.resyncs);
    mirror.setNow(nowAt(50_000 + 3 * slot_ms + 2_000, genesis_ms + 3 * slot_ms + 3_000));
    try testing.expectEqual(@as(u64, 1), mirror.resyncs);
    try testing.expectEqual(before - 1_000 * ns_per_ms, mirror.deadline(3).?);
    mirror.setNow(nowAt(50_000 + 3 * slot_ms + 2_100, genesis_ms + 2 * slot_ms));
    try testing.expectEqual(@as(u64, 2), mirror.resyncs);
    try testing.expectEqual(@as(?u64, 3), mirror.wall_slot);
    var bad = nowAt(1, 1);
    bad.wall.raw = .fromNanoseconds(-1);
    mirror.setNow(bad);
    try testing.expectEqual(@as(u64, 2), mirror.resyncs);
}

test "first seen admission is bounded a slot and outlives no ring lap of live groups" {
    var first_seen = config;
    first_seen.mode = .devnet_first_seen;
    var mirror = try ChainMirror.init(testing.allocator, first_seen);
    defer mirror.deinit(testing.allocator);
    const a: [32]u8 = @splat(0xa);
    const b: [32]u8 = @splat(0xb);
    const c: [32]u8 = @splat(0xc);
    try testing.expect(!mirror.commits(&a));
    try testing.expectEqual(chain_mirror.Admission.admitted, mirror.admit(a, 5, null));
    try testing.expectEqual(chain_mirror.Admission.known, mirror.admit(a, 5, null));
    try testing.expectEqual(chain_mirror.Admission.admitted, mirror.admit(b, 5, null));
    try testing.expectEqual(chain_mirror.Admission.full, mirror.admit(c, 5, null));
    try testing.expectEqual(chain_mirror.Admission.admitted, mirror.admit(c, 6, null));
    try testing.expect(mirror.commits(&a) and mirror.commits(&b) and mirror.commits(&c));
    mirror.installBlock(a, 5, b);
    try testing.expectEqual(payload.Commitment.unknown, mirror.commitment(&a));
    for (7..14) |slot| for (0..2) |i| {
        var key: [32]u8 = @splat(@intCast(slot));
        key[1] = @intCast(i);
        try testing.expectEqual(chain_mirror.Admission.admitted, mirror.admit(key, slot, null));
    };
    try testing.expect(!mirror.commits(&a) and mirror.commits(&c));

    for ([_]chain_mirror.Config{
        .{ .clock = config.clock, .peers = 0 },
        .{ .clock = config.clock, .peers = 1, .blocks = 0 },
        .{ .clock = config.clock, .peers = 1, .live_slots = 0 },
        .{ .clock = config.clock, .peers = 1, .groups_per_slot = 0 },
        .{ .clock = config.clock, .peers = 1, .groups = 11 },
        .{ .clock = .{ .genesis_time_sec = 0, .slot_duration_ms = 0, .slots_per_epoch = 8 }, .peers = 1 },
    }) |invalid| try testing.expectError(error.InvalidLimits, ChainMirror.init(testing.failing_allocator, invalid));
    for (0..3) |fail_index| {
        var failing = std.testing.FailingAllocator.init(testing.allocator, .{ .fail_index = fail_index });
        try testing.expectError(error.OutOfMemory, ChainMirror.init(failing.allocator(), config));
    }
}

test "one node has one unproven first-seen group of a slot and never the slot's last place beside its own" {
    const full = chain_mirror.Admission.full;
    const admitted = chain_mirror.Admission.admitted;
    const one: [32]u8 = @splat(1);
    const two: [32]u8 = @splat(2);
    const keys = [_][32]u8{ @splat(0xa), @splat(0xb), @splat(0xc), @splat(0xd), @splat(0xe) };

    var first_seen = config;
    first_seen.mode = .devnet_first_seen;
    var mirror = try ChainMirror.init(testing.allocator, first_seen);
    defer mirror.deinit(testing.allocator);
    try testing.expectEqual(admitted, mirror.admit(keys[0], 5, one));
    // Proven or not, its group leaves the other place to another node, in each slot.
    try testing.expectEqual(full, mirror.admit(keys[1], 5, one));
    mirror.markProven(&keys[0]);
    try testing.expectEqual(full, mirror.admit(keys[1], 5, one));
    try testing.expectEqual(admitted, mirror.admit(keys[2], 6, one));
    try testing.expectEqual(full, mirror.admit(keys[3], 6, one));
    try testing.expectEqual(chain_mirror.Admission.known, mirror.admit(keys[0], 5, two));
    try testing.expectEqual(admitted, mirror.admit(keys[1], 5, two));
    try testing.expectEqual(full, mirror.admit(keys[4], 5, two));
    try testing.expectEqual(admitted, mirror.admit(keys[3], 6, two));
    // A group this node publishes is no peer's, and takes no place from one.
    var own = try ChainMirror.init(testing.allocator, first_seen);
    defer own.deinit(testing.allocator);
    own.admitOwn(keys[0], 5);
    try testing.expectEqual(admitted, own.admit(keys[1], 5, one));

    // With more places a node goes on to the next once its group has a proven chunk.
    var wide_config = first_seen;
    wide_config.groups_per_slot = 3;
    wide_config.groups = 64;
    var wide = try ChainMirror.init(testing.allocator, wide_config);
    defer wide.deinit(testing.allocator);
    try testing.expectEqual(admitted, wide.admit(keys[0], 5, one));
    try testing.expectEqual(full, wide.admit(keys[1], 5, one));
    wide.markProven(&keys[0]);
    try testing.expectEqual(admitted, wide.admit(keys[1], 5, one));
    wide.markProven(&keys[1]);
    try testing.expectEqual(full, wide.admit(keys[2], 5, one));
    try testing.expectEqual(admitted, wide.admit(keys[2], 5, two));
}
