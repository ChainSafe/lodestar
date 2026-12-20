//! Tests for `epoch_shuffling.zig`.

const std = @import("std");
const preset = @import("preset").preset;
const EpochShuffling = @import("epoch_shuffling.zig").EpochShuffling;
const computeEpochShuffling = @import("epoch_shuffling.zig").computeEpochShuffling;
const CommitteeCount = @import("epoch_shuffling.zig").CommitteeCount;
const committeeCountOf = @import("epoch_shuffling.zig").committeeCountOf;
const decisionSlot = @import("epoch_shuffling.zig").decisionSlot;
const minimal_chain_config = @import("config").minimal.chain_config;
const Node = @import("persistent_merkle_tree").Node;
const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;
const innerShuffleList = @import("swap_or_not_shuffle").innerShuffleList;
const pairs_per_task = @import("swap_or_not_shuffle").pairs_per_task;

test "memory_safety: computeEpochShuffling retains caller ownership on allocation failure" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 500_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const input = try allocator.dupe(u32, &.{ 1, 7, 42 });
    defer allocator.free(input);

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 0 });
    try std.testing.expectError(
        error.OutOfMemory,
        computeEpochShuffling(failing.allocator(), std.testing.io, &test_state.cached_state.config.chain, test_state.cached_state.state, input, test_state.cached_state.epoch_cache.epoch),
    );
    try std.testing.expect(failing.has_induced_failure);
    try std.testing.expectEqualSlices(u32, &.{ 1, 7, 42 }, input);
}

test "EpochShuffling matches u64 shuffling near the u32 index limit" {
    const allocator = std.testing.allocator;
    for ([_]usize{ 0, 1, 2, 3, 31, 255, 256, 257, 4097 }) |count| {
        for ([_]u8{ 0, 1, 255 }) |seed_byte| {
            const input = try allocator.alloc(u32, count);
            defer allocator.free(input);
            for (input, 0..) |*index, i| index.* = std.math.maxInt(u32) - @as(u32, @intCast(i * 17));
            const seed = @as([32]u8, @splat(seed_byte));

            const expected = try allocator.alloc(u64, input.len);
            defer allocator.free(expected);
            for (input, expected) |index, *dest| dest.* = index;
            try innerShuffleList(u64, expected, &seed, preset.SHUFFLE_ROUND_COUNT, false);

            const actual = blk: {
                const active_indices = try allocator.dupe(u32, input);
                errdefer allocator.free(active_indices);
                break :blk try EpochShuffling.init(allocator, std.testing.io, seed, 42, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT });
            };
            defer actual.deinit();

            try std.testing.expectEqualSlices(u32, input, actual.active_indices);
            for (expected, actual.shuffling) |want, actual_index| try std.testing.expectEqual(want, actual_index);
            var offset: usize = 0;
            for (actual.committees) |committees| {
                for (committees) |committee| {
                    for (expected[offset..][0..committee.len], committee) |want, actual_index| try std.testing.expectEqual(want, actual_index);
                    offset += committee.len;
                }
            }
            try std.testing.expectEqual(count, offset);
        }
    }
}

test "EpochShuffling committees match spec compute_committee and share one committee buffer" {
    const allocator = std.testing.allocator;
    for ([_]usize{ 0, 1, 31, 256, 4097 }) |count| {
        const active_indices = try allocator.alloc(u32, count);
        for (active_indices, 0..) |*index, i| index.* = @intCast(i);
        const shuffling = EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(3)), 0, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT }) catch |err| {
            allocator.free(active_indices);
            return err;
        };
        defer shuffling.deinit();

        const committees_per_slot = shuffling.committees_per_slot;
        const committee_count = committees_per_slot * preset.SLOTS_PER_EPOCH;
        try std.testing.expectEqual(committee_count, shuffling.all_committees.len);
        for (shuffling.committees, 0..) |slot_committees, slot| {
            try std.testing.expectEqual(committees_per_slot, slot_committees.len);
            try std.testing.expectEqual(shuffling.all_committees[slot * committees_per_slot ..].ptr, slot_committees.ptr);
            for (slot_committees, 0..) |committee, committee_index| {
                const index = slot * committees_per_slot + committee_index;
                const start = count * index / committee_count;
                const end = count * (index + 1) / committee_count;
                try std.testing.expectEqual(shuffling.shuffling[start..].ptr, committee.ptr);
                try std.testing.expectEqual(end - start, committee.len);
            }
        }
    }
}

test "EpochShuffling slices multiple committees per slot up to MAX_COMMITTEES_PER_SLOT" {
    const allocator = std.testing.allocator;
    const per_committee = preset.SLOTS_PER_EPOCH * preset.TARGET_COMMITTEE_SIZE;
    const counts = [_]usize{
        2 * per_committee + 7,
        3 * per_committee - 1,
        preset.MAX_COMMITTEES_PER_SLOT * per_committee + 13,
    };
    const expected_committees_per_slot = [_]usize{ 2, 2, preset.MAX_COMMITTEES_PER_SLOT };
    for (counts, expected_committees_per_slot) |count, expected_per_slot| {
        const active_indices = try allocator.alloc(u32, count);
        for (active_indices, 0..) |*index, i| index.* = @intCast(i);
        const shuffling = EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(9)), 0, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT }) catch |err| {
            allocator.free(active_indices);
            return err;
        };
        defer shuffling.deinit();

        try std.testing.expectEqual(expected_per_slot, shuffling.committees_per_slot);
        const committee_count: u64 = expected_per_slot * preset.SLOTS_PER_EPOCH;
        var expected_start: usize = 0;
        for (shuffling.committees, 0..) |slot_committees, slot| {
            try std.testing.expectEqual(expected_per_slot, slot_committees.len);
            for (slot_committees, 0..) |committee, committee_index| {
                const index: u64 = slot * expected_per_slot + committee_index;
                const start: usize = @intCast(@as(u64, count) * index / committee_count);
                const end: usize = @intCast(@as(u64, count) * (index + 1) / committee_count);
                try std.testing.expectEqual(expected_start, start);
                try std.testing.expectEqualSlices(u32, shuffling.shuffling[start..end], committee);
                expected_start = end;
            }
        }
        try std.testing.expectEqual(count, expected_start);
    }
}

test "memory_safety: EpochShuffling.init frees output when committee allocation fails" {
    const allocator = std.testing.allocator;
    const active_indices = try allocator.dupe(u32, &.{ 1, 7, std.math.maxInt(u32) });
    defer allocator.free(active_indices);

    var failing = std.testing.FailingAllocator.init(allocator, .{ .fail_index = 1 });
    try std.testing.expectError(
        error.OutOfMemory,
        EpochShuffling.init(failing.allocator(), std.testing.io, @as([32]u8, @splat(0)), 0, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT }),
    );
    try std.testing.expect(failing.has_induced_failure);
    try std.testing.expectEqual(failing.allocated_bytes, failing.freed_bytes);
    try std.testing.expectEqualSlices(u32, &.{ 1, 7, std.math.maxInt(u32) }, active_indices);
}

test "memory_safety: EpochShuffling.init should free partial allocations on OOM" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(allocator: std.mem.Allocator) !void {
            const active_indices = try allocator.alloc(u32, 256);
            errdefer allocator.free(active_indices);
            for (active_indices, 0..) |*index, i| index.* = @intCast(i);

            const shuffling = try EpochShuffling.init(allocator, std.testing.io, @as([32]u8, @splat(0)), 0, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT });
            defer shuffling.deinit();
        }
    }.run, .{});
}

// Waits for the cancel request and re-arms it, so the first round still waiting on its tasks
// returns error.Canceled.
fn initAfterCancelRequest(allocator: std.mem.Allocator, io: std.Io, active_indices: []const u32) !*EpochShuffling {
    while (true) io.checkCancel() catch break;
    io.recancel();
    return EpochShuffling.init(allocator, io, @as([32]u8, @splat(0)), 0, active_indices, .{ .at_most = preset.MAX_COMMITTEES_PER_SLOT });
}

test "memory_safety: EpochShuffling.init frees the shuffle output when canceled" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;
    // Long enough that every round splits into tasks. Awaiting them is the only cancelation point.
    const active_indices = try allocator.alloc(u32, 8 * pairs_per_task);
    for (active_indices, 0..) |*index, i| index.* = @intCast(i);

    var future = io.concurrent(initAfterCancelRequest, .{ allocator, io, active_indices }) catch {
        allocator.free(active_indices);
        return error.SkipZigTest;
    };
    const shuffling = future.cancel(io) catch |err| {
        allocator.free(active_indices);
        return try std.testing.expectEqual(error.Canceled, err);
    };
    // No round was still waiting on its tasks, so nothing observed the cancel.
    shuffling.deinit();
    return error.SkipZigTest;
}

test "committeeCountOf holds each committee count of a rotating pq devnet for eight epochs" {
    const rotating = minimal_chain_config.merge(.{
        .IZAR_FORK_EPOCH = 0,
        .X_MAX_COMMITTEE_COUNT_PER_SLOT = 4,
        .X_COMMITTEE_COUNTS = &.{ 4, 2, 1 },
    });
    for ([_]struct { u64, usize }{
        .{ 0, 4 },  .{ 7, 4 },
        .{ 8, 2 },  .{ 15, 2 },
        .{ 16, 1 }, .{ 23, 1 },
        .{ 24, 4 }, .{ 47, 1 },
        .{ 48, 4 },
    }) |case| {
        try std.testing.expectEqual(CommitteeCount{ .exactly = case[1] }, committeeCountOf(&rotating, .izar, case[0]));
    }

    const static = rotating.merge(.{ .X_COMMITTEE_COUNTS = &.{} });
    try std.testing.expectEqual(CommitteeCount{ .at_most = 4 }, committeeCountOf(&static, .izar, 8));
    try std.testing.expectEqual(CommitteeCount{ .at_most = preset.MAX_COMMITTEES_PER_SLOT }, committeeCountOf(&rotating, .gloas, 8));
}

test "EpochShuffling.init splits the validators of a slot into exactly the committees asked for" {
    const allocator = std.testing.allocator;
    const validator_count = 3 * preset.SLOTS_PER_EPOCH + 5;
    var shufflings: [2]*EpochShuffling = undefined;
    for ([_]usize{ 1, 2 }, &shufflings) |committees_per_slot, *out| {
        const active_indices = try allocator.alloc(u32, validator_count);
        errdefer allocator.free(active_indices);
        for (active_indices, 0..) |*index, i| index.* = @intCast(i);
        out.* = try EpochShuffling.init(allocator, std.testing.io, @splat(3), 8, active_indices, .{ .exactly = committees_per_slot });
        errdefer comptime unreachable;
    }
    defer for (shufflings) |shuffling| shuffling.deinit();
    const whole, const halved = shufflings;

    try std.testing.expectEqual(1, whole.committees_per_slot);
    try std.testing.expectEqual(2, halved.committees_per_slot);
    for (whole.committees, halved.committees) |whole_slot, halved_slot| {
        try std.testing.expectEqual(1, whole_slot.len);
        try std.testing.expectEqual(2, halved_slot.len);
        try std.testing.expectEqualSlices(u32, whole_slot[0][0..halved_slot[0].len], halved_slot[0]);
        try std.testing.expectEqualSlices(u32, whole_slot[0][halved_slot[0].len..], halved_slot[1]);
    }
}

test "decisionSlot: the last block before the Izar upgrade epoch decides it" {
    var chain = minimal_chain_config;
    chain.IZAR_FORK_EPOCH = 5;
    const slots: u64 = preset.SLOTS_PER_EPOCH;
    // One epoch ahead, as every epoch before
    try std.testing.expectEqual(3 * slots - 1, decisionSlot(&chain, 4));
    // The upgrade epoch: the last slot of the epoch before it
    try std.testing.expectEqual(5 * slots - 1, decisionSlot(&chain, 5));
    // The next epoch has the same decision slot, as usual one epoch ahead
    try std.testing.expectEqual(5 * slots - 1, decisionSlot(&chain, 6));

    // Izar from genesis has nothing to upgrade
    chain.IZAR_FORK_EPOCH = 0;
    try std.testing.expectEqual(0, decisionSlot(&chain, 0));
}
