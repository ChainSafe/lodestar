//! Tests for `slot_math.zig`.

const std = @import("std");
const config = @import("config.zig");
const ClockConfig = config.ClockConfig;
const DurationTransitions = config.DurationTransitions;
const forkTransitions = config.forkTransitions;
const testing = std.testing;
const slot_math = @import("slot_math.zig");
const Epoch = slot_math.Epoch;
const Slot = slot_math.Slot;
const epochAtSlot = slot_math.epochAtSlot;
const isCurrentSlotGivenGossipDisparity = slot_math.isCurrentSlotGivenGossipDisparity;
const msFromSlot = slot_math.msFromSlot;
const msUntilNextSlot = slot_math.msUntilNextSlot;
const secFromSlot = slot_math.secFromSlot;
const slotAtMs = slot_math.slotAtMs;
const slotAtSec = slot_math.slotAtSec;
const slotDurationMsAt = slot_math.slotDurationMsAt;
const slotStartMs = slot_math.slotStartMs;
const slotStartSec = slot_math.slotStartSec;
const slotWithFutureToleranceMs = slot_math.slotWithFutureToleranceMs;
const slotWithGossipDisparity = slot_math.slotWithGossipDisparity;
const slotWithPastToleranceMs = slot_math.slotWithPastToleranceMs;

const mainnet: ClockConfig = .{
    .genesis_time_sec = 1_606_824_023,
    .slot_duration_ms = 12_000,
    .slots_per_epoch = 32,
};

const eip7782: ClockConfig = .{
    .genesis_time_sec = 1_000_000,
    .slot_duration_ms = 12_000,
    .duration_transitions = forkTransitions(&.{.{ .from_slot = 1024, .new_duration_ms = 6_000 }}),
    .slots_per_epoch = 32,
};

const two_fork: ClockConfig = .{
    .genesis_time_sec = 1_000_000,
    .slot_duration_ms = 12_000,
    .duration_transitions = forkTransitions(&.{
        .{ .from_slot = 1024, .new_duration_ms = 6_000 },
        .{ .from_slot = 8192, .new_duration_ms = 4_000 },
    }),
    .slots_per_epoch = 32,
};

const test_cfg: ClockConfig = .{
    .genesis_time_sec = 100,
    .slot_duration_ms = 12_000,
    .slots_per_epoch = 32,
    .maximum_gossip_clock_disparity_ms = 500,
};

const test_genesis_ms: u64 = test_cfg.genesis_time_sec * 1000;
const test_disparity_ms: u64 = test_cfg.maximum_gossip_clock_disparity_ms;
const test_slot_1_start_ms: u64 = test_genesis_ms + test_cfg.slot_duration_ms;

test "basic slot math, flooring, pre-genesis, and msUntilNextSlot" {
    const genesis_sec = mainnet.genesis_time_sec;
    const genesis_ms = genesis_sec * 1000;
    const slot_ms: u64 = 12_000;

    for ([_]struct { sec: u64, expected: ?Slot }{
        .{ .sec = 0, .expected = null },
        .{ .sec = genesis_sec - 1, .expected = null },
        .{ .sec = genesis_sec + 0, .expected = 0 },
        .{ .sec = genesis_sec + 6, .expected = 0 },
        .{ .sec = genesis_sec + 11, .expected = 0 },
        .{ .sec = genesis_sec + 12, .expected = 1 },
        .{ .sec = genesis_sec + 24, .expected = 2 },
    }) |tc| {
        try testing.expectEqual(tc.expected, slotAtSec(mainnet, tc.sec));
    }

    for ([_]struct { ms: u64, expected: ?Slot }{
        .{ .ms = 0, .expected = null },
        .{ .ms = genesis_ms, .expected = 0 },
        .{ .ms = genesis_ms + 1, .expected = 0 },
        .{ .ms = genesis_ms + 6_000, .expected = 0 },
        .{ .ms = genesis_ms + 11_999, .expected = 0 },
        .{ .ms = genesis_ms + 12_000, .expected = 1 },
        .{ .ms = genesis_ms + 18_000, .expected = 1 },
        .{ .ms = genesis_ms + 23_999, .expected = 1 },
        .{ .ms = genesis_ms + 24_000, .expected = 2 },
    }) |tc| {
        try testing.expectEqual(tc.expected, slotAtMs(mainnet, tc.ms));
    }

    for ([_]struct { slot: Slot, epoch: Epoch }{
        .{ .slot = 0, .epoch = 0 },
        .{ .slot = 31, .epoch = 0 },
        .{ .slot = 32, .epoch = 1 },
        .{ .slot = 63, .epoch = 1 },
        .{ .slot = 64, .epoch = 2 },
    }) |tc| {
        try testing.expectEqual(tc.epoch, epochAtSlot(mainnet, tc.slot));
    }

    try testing.expectEqual(genesis_sec, slotStartSec(mainnet, 0));
    try testing.expectEqual(genesis_sec + 12, slotStartSec(mainnet, 1));
    try testing.expectEqual(genesis_sec + 24, slotStartSec(mainnet, 2));
    try testing.expectEqual(genesis_ms, slotStartMs(mainnet, 0));
    try testing.expectEqual((genesis_sec + 12) * 1000, slotStartMs(mainnet, 1));
    try testing.expectEqual(slot_ms, slotDurationMsAt(mainnet, 0));
    try testing.expectEqual(slot_ms, slotDurationMsAt(mainnet, 1_000_000));

    for ([_]struct { ms: u64, remaining: u64 }{
        .{ .ms = 0, .remaining = genesis_ms },
        .{ .ms = genesis_ms - 1_000, .remaining = 1_000 },
        .{ .ms = genesis_ms, .remaining = slot_ms },
        .{ .ms = genesis_ms + 1, .remaining = slot_ms - 1 },
        .{ .ms = genesis_ms + 6_000, .remaining = slot_ms - 6_000 },
        .{ .ms = genesis_ms + slot_ms - 1, .remaining = 1 },
        .{ .ms = genesis_ms + slot_ms, .remaining = slot_ms },
    }) |tc| {
        try testing.expectEqual(tc.remaining, msUntilNextSlot(mainnet, tc.ms));
    }
}

test "config validate" {
    try mainnet.validate();
    try testing.expectEqual(@as(u64, 500), mainnet.maximum_gossip_clock_disparity_ms);

    var bad_zero: DurationTransitions = .{};
    bad_zero.push(.{ .from_slot = 0, .new_duration_ms = 6_000 });

    const invalid_configs = [_]ClockConfig{
        .{ .genesis_time_sec = 0, .slot_duration_ms = 0, .slots_per_epoch = 32 },
        .{ .genesis_time_sec = 0, .slot_duration_ms = 12_000, .slots_per_epoch = 0 },
        .{ .genesis_time_sec = std.math.maxInt(u64), .slot_duration_ms = 12_000, .slots_per_epoch = 32 },
        .{
            .genesis_time_sec = 0,
            .slot_duration_ms = 12_000,
            .duration_transitions = forkTransitions(&.{.{ .from_slot = 1024, .new_duration_ms = 0 }}),
            .slots_per_epoch = 32,
        },
        .{
            .genesis_time_sec = 0,
            .slot_duration_ms = 12_000,
            .duration_transitions = forkTransitions(&.{
                .{ .from_slot = 2048, .new_duration_ms = 6_000 },
                .{ .from_slot = 1024, .new_duration_ms = 4_000 },
            }),
            .slots_per_epoch = 32,
        },
        .{
            .genesis_time_sec = 0,
            .slot_duration_ms = 12_000,
            .duration_transitions = bad_zero,
            .slots_per_epoch = 32,
        },
    };
    for (invalid_configs) |cfg| {
        try testing.expectError(error.InvalidConfig, cfg.validate());
    }
}

test "fork-aware slot math across single and multiple transitions" {
    const genesis_ms = eip7782.genesis_time_sec * 1000;
    const fork_ms = genesis_ms + 1024 * 12_000;

    try testing.expectEqual(@as(u64, 12_000), slotDurationMsAt(eip7782, 0));
    try testing.expectEqual(@as(u64, 12_000), slotDurationMsAt(eip7782, 1023));
    try testing.expectEqual(@as(u64, 6_000), slotDurationMsAt(eip7782, 1024));
    try testing.expectEqual(@as(u64, 6_000), slotDurationMsAt(eip7782, 2048));

    try testing.expectEqual(genesis_ms, slotStartMs(eip7782, 0));
    try testing.expectEqual(genesis_ms + 12_000, slotStartMs(eip7782, 1));
    try testing.expectEqual(fork_ms, slotStartMs(eip7782, 1024));
    try testing.expectEqual(fork_ms + 6_000, slotStartMs(eip7782, 1025));
    try testing.expectEqual(fork_ms + 6_000 * 100, slotStartMs(eip7782, 1124));

    try testing.expectEqual(@as(?Slot, 1023), slotAtMs(eip7782, fork_ms - 12_000));
    try testing.expectEqual(@as(?Slot, 1023), slotAtMs(eip7782, fork_ms - 1));
    try testing.expectEqual(@as(?Slot, 1024), slotAtMs(eip7782, fork_ms));
    try testing.expectEqual(@as(?Slot, 1024), slotAtMs(eip7782, fork_ms + 5_999));
    try testing.expectEqual(@as(?Slot, 1025), slotAtMs(eip7782, fork_ms + 6_000));
    try testing.expectEqual(@as(?Slot, 1026), slotAtMs(eip7782, fork_ms + 12_000));

    try testing.expectEqual(@as(u64, 1), msUntilNextSlot(eip7782, fork_ms - 1));
    try testing.expectEqual(@as(u64, 6_000), msUntilNextSlot(eip7782, fork_ms));
    try testing.expectEqual(@as(u64, 3_000), msUntilNextSlot(eip7782, fork_ms + 3_000));

    const f1_ms = two_fork.genesis_time_sec * 1000 + 1024 * 12_000;
    const f2_ms = f1_ms + (8192 - 1024) * 6_000;
    try testing.expectEqual(@as(u64, 12_000), slotDurationMsAt(two_fork, 0));
    try testing.expectEqual(@as(u64, 6_000), slotDurationMsAt(two_fork, 1024));
    try testing.expectEqual(@as(u64, 4_000), slotDurationMsAt(two_fork, 8192));
    try testing.expectEqual(f1_ms, slotStartMs(two_fork, 1024));
    try testing.expectEqual(f2_ms, slotStartMs(two_fork, 8192));
    try testing.expectEqual(f2_ms + 4_000, slotStartMs(two_fork, 8193));
    try testing.expectEqual(@as(?Slot, 1024), slotAtMs(two_fork, f1_ms));
    try testing.expectEqual(@as(?Slot, 8191), slotAtMs(two_fork, f2_ms - 1));
    try testing.expectEqual(@as(?Slot, 8192), slotAtMs(two_fork, f2_ms));
    try testing.expectEqual(@as(?Slot, 8193), slotAtMs(two_fork, f2_ms + 4_000));
}

test "gossip disparity, tolerance helpers, and signed offsets" {
    const mid = test_genesis_ms + 3_000;
    try testing.expectEqual(@as(?Slot, 0), slotWithGossipDisparity(test_cfg, mid));
    try testing.expect(isCurrentSlotGivenGossipDisparity(test_cfg, 0, mid));
    try testing.expect(!isCurrentSlotGivenGossipDisparity(test_cfg, 1, mid));

    try testing.expect(isCurrentSlotGivenGossipDisparity(test_cfg, 0, test_slot_1_start_ms + 300));

    const inside = test_slot_1_start_ms - 400;
    try testing.expectEqual(@as(?Slot, 1), slotWithGossipDisparity(test_cfg, inside));
    try testing.expect(isCurrentSlotGivenGossipDisparity(test_cfg, 1, inside));

    const fwd_edge = test_slot_1_start_ms - test_disparity_ms;
    try testing.expectEqual(@as(?Slot, 1), slotWithGossipDisparity(test_cfg, fwd_edge));
    try testing.expect(isCurrentSlotGivenGossipDisparity(test_cfg, 1, fwd_edge));
    try testing.expectEqual(@as(?Slot, 0), slotWithGossipDisparity(test_cfg, fwd_edge - 1));
    try testing.expect(!isCurrentSlotGivenGossipDisparity(test_cfg, 1, fwd_edge - 1));

    const pre_cases = [_]struct { now: u64, slot: ?Slot, slot0_ok: bool, slot1_ok: bool }{
        .{ .now = test_genesis_ms - 1_000, .slot = null, .slot0_ok = false, .slot1_ok = false },
        .{ .now = test_genesis_ms - 300, .slot = 0, .slot0_ok = true, .slot1_ok = false },
        .{ .now = test_genesis_ms - test_disparity_ms, .slot = 0, .slot0_ok = true, .slot1_ok = false },
        .{ .now = test_genesis_ms - test_disparity_ms - 1, .slot = null, .slot0_ok = false, .slot1_ok = false },
    };
    for (pre_cases) |tc| {
        try testing.expectEqual(tc.slot, slotWithGossipDisparity(test_cfg, tc.now));
        try testing.expectEqual(tc.slot0_ok, isCurrentSlotGivenGossipDisparity(test_cfg, 0, tc.now));
        try testing.expectEqual(tc.slot1_ok, isCurrentSlotGivenGossipDisparity(test_cfg, 1, tc.now));
    }

    const one_slot = test_cfg.slot_duration_ms;
    try testing.expectEqual(@as(?Slot, 2), slotWithFutureToleranceMs(test_cfg, test_slot_1_start_ms, one_slot));
    try testing.expectEqual(@as(Slot, 0), slotWithPastToleranceMs(test_cfg, test_slot_1_start_ms, one_slot));
    try testing.expectEqual(@as(Slot, 3), slotWithPastToleranceMs(test_cfg, test_genesis_ms + 4 * one_slot, one_slot));

    const slot_1_start_sec = test_slot_1_start_ms / 1000;
    try testing.expectEqual(@as(i64, 6), secFromSlot(test_cfg, 1, slot_1_start_sec + 6));
    try testing.expectEqual(@as(i64, 6000), msFromSlot(test_cfg, 1, test_slot_1_start_ms + 6_000));
    try testing.expectEqual(@as(i64, 0), secFromSlot(test_cfg, 1, slot_1_start_sec));
    try testing.expectEqual(@as(i64, -12), secFromSlot(test_cfg, 1, test_cfg.genesis_time_sec));
    try testing.expectEqual(@as(i64, -12000), msFromSlot(test_cfg, 1, test_genesis_ms));
}
