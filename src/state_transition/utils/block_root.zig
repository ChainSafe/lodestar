const types = @import("consensus_types");
const preset = @import("preset").preset;
const Slot = types.primitive.Slot.Type;
const Epoch = types.primitive.Epoch.Type;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const SLOTS_PER_HISTORICAL_ROOT = preset.SLOTS_PER_HISTORICAL_ROOT;
const computeStartSlotAtEpoch = @import("./epoch.zig").computeStartSlotAtEpoch;

pub fn getBlockRootAtSlot(comptime fork: ForkSeq, state: *BeaconState(fork), slot: Slot) !*const [32]u8 {
    const state_slot = try state.slot();
    if (slot >= state_slot) {
        return error.SlotTooBig;
    }

    const oldestStoredSlot = if (state_slot > SLOTS_PER_HISTORICAL_ROOT) state_slot - SLOTS_PER_HISTORICAL_ROOT else 0;

    if (slot < oldestStoredSlot) {
        return error.SlotTooSmall;
    }

    var block_roots = try state.blockRoots();
    return try block_roots.getFieldRoot(slot % SLOTS_PER_HISTORICAL_ROOT);
}

pub fn getBlockRoot(comptime fork: ForkSeq, state: *BeaconState(fork), epoch: Epoch) !*const [32]u8 {
    const slot = computeStartSlotAtEpoch(epoch) catch return error.SlotTooBig;
    return getBlockRootAtSlot(fork, state, slot);
}

test "getBlockRoot returns SlotTooBig on overflowing epoch" {
    const std = @import("std");
    const allocator = std.testing.allocator;
    const Node = @import("persistent_merkle_tree").Node;
    const TestCachedBeaconState = @import("../test_utils/root.zig").TestCachedBeaconState;

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 180_000 });
    defer pool.deinit();

    var test_state = try TestCachedBeaconState.init(allocator, &pool, 256);
    defer test_state.deinit();

    const state = test_state.cached_state.state;
    const result = switch (state.forkSeq()) {
        inline else => |f| getBlockRoot(f, state.castToFork(f), std.math.maxInt(Epoch)),
    };
    try std.testing.expectError(error.SlotTooBig, result);
}

// TODO: getTemporaryBlockHeader

// TODO: signedBlockToSignedHeader
