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
    return getBlockRootAtSlot(fork, state, computeStartSlotAtEpoch(epoch), diag);
}

// TODO: getTemporaryBlockHeader

// TODO: signedBlockToSignedHeader
