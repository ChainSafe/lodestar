const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const Slot = types.primitive.Slot.Type;
const Epoch = types.primitive.Epoch.Type;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const SLOTS_PER_HISTORICAL_ROOT = preset.SLOTS_PER_HISTORICAL_ROOT;
const computeStartSlotAtEpoch = @import("./epoch.zig").computeStartSlotAtEpoch;

pub fn getBlockRootAtSlot(comptime fork: ForkSeq, state: *BeaconState(fork), slot: Slot, diag: ?*Diagnostics) !*const [32]u8 {
    const state_slot = try state.slot();
    if (slot >= state_slot) {
        try Diagnostics.fail(diag, error.SlotTooBig, "requested_slot={d} state_slot={d}", .{ slot, state_slot });
    }

    const oldestStoredSlot = if (state_slot > SLOTS_PER_HISTORICAL_ROOT) state_slot - SLOTS_PER_HISTORICAL_ROOT else 0;

    if (slot < oldestStoredSlot) {
        try Diagnostics.fail(diag, error.SlotTooSmall, "requested_slot={d} oldest_stored_slot={d} state_slot={d}", .{ slot, oldestStoredSlot, state_slot });
    }

    var block_roots = try state.blockRootsReadonly();
    return try block_roots.getFieldRoot(slot % SLOTS_PER_HISTORICAL_ROOT);
}

pub fn getBlockRoot(comptime fork: ForkSeq, state: *BeaconState(fork), epoch: Epoch, diag: ?*Diagnostics) !*const [32]u8 {
    const slot = computeStartSlotAtEpoch(epoch) catch try Diagnostics.fail(diag, error.SlotTooBig, "requested_epoch={d} max_epoch={d}", .{ epoch, std.math.maxInt(Slot) / preset.SLOTS_PER_EPOCH });
    return getBlockRootAtSlot(fork, state, slot, diag);
}

test "getBlockRoot returns SlotTooBig on overflowing epoch" {
    const allocator = std.testing.allocator;
    const Node = @import("persistent_merkle_tree").Node;
    const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 180_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const state = test_state.cached_state.state;
    var diagnostics: Diagnostics = .{};
    const result = switch (state.forkSeq()) {
        inline else => |f| getBlockRoot(f, state.castToFork(f), std.math.maxInt(Epoch), &diagnostics),
    };
    try std.testing.expectError(error.SlotTooBig, result);
    var buf: [Diagnostics.max_message_len]u8 = undefined;
    var expected_buf: [Diagnostics.max_message_len]u8 = undefined;
    try std.testing.expectEqualStrings(
        try std.fmt.bufPrint(&expected_buf, "SlotTooBig requested_epoch={d} max_epoch={d}", .{ std.math.maxInt(Epoch), std.math.maxInt(Slot) / preset.SLOTS_PER_EPOCH }),
        try std.fmt.bufPrint(&buf, "{f}", .{&diagnostics.detail.?}),
    );
}

// TODO: getTemporaryBlockHeader

// TODO: signedBlockToSignedHeader
