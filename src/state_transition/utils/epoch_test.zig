//! Tests for `epoch.zig`.

const std = @import("std");
const preset = @import("preset").preset;
const types = @import("consensus_types");
const Epoch = types.primitive.Epoch.Type;
const Slot = types.primitive.Slot.Type;
const epoch_utils = @import("epoch.zig");

test "computeStartSlotAtEpoch handles boundaries and overflows" {
    const max_valid_epoch: Epoch = std.math.maxInt(Slot) / preset.SLOTS_PER_EPOCH;

    try std.testing.expectEqual(@as(Slot, 0), try epoch_utils.computeStartSlotAtEpoch(0));
    try std.testing.expectEqual(@as(Slot, preset.SLOTS_PER_EPOCH), try epoch_utils.computeStartSlotAtEpoch(1));
    try std.testing.expectEqual(max_valid_epoch * preset.SLOTS_PER_EPOCH, try epoch_utils.computeStartSlotAtEpoch(max_valid_epoch));

    try std.testing.expectError(error.Overflow, epoch_utils.computeStartSlotAtEpoch(max_valid_epoch + 1));
    try std.testing.expectError(error.Overflow, epoch_utils.computeStartSlotAtEpoch(std.math.maxInt(Epoch)));
}

test "computeEndSlotAtEpoch handles boundaries and overflows" {
    const max_valid_epoch: Epoch = std.math.maxInt(Slot) / preset.SLOTS_PER_EPOCH;

    try std.testing.expectEqual(@as(Slot, preset.SLOTS_PER_EPOCH - 1), try epoch_utils.computeEndSlotAtEpoch(0));
    try std.testing.expectEqual(@as(Slot, 2 * preset.SLOTS_PER_EPOCH - 1), try epoch_utils.computeEndSlotAtEpoch(1));
    try std.testing.expectEqual(std.math.maxInt(Slot), try epoch_utils.computeEndSlotAtEpoch(max_valid_epoch));

    try std.testing.expectError(error.Overflow, epoch_utils.computeEndSlotAtEpoch(max_valid_epoch + 1));
    try std.testing.expectError(error.Overflow, epoch_utils.computeEndSlotAtEpoch(std.math.maxInt(Epoch)));
}

test "computeSlotsSinceEpochStart handles boundary slots" {
    try std.testing.expectEqual(@as(Slot, 0), epoch_utils.computeSlotsSinceEpochStart(0));
    try std.testing.expectEqual(@as(Slot, preset.SLOTS_PER_EPOCH - 1), epoch_utils.computeSlotsSinceEpochStart(preset.SLOTS_PER_EPOCH - 1));
    try std.testing.expectEqual(@as(Slot, 0), epoch_utils.computeSlotsSinceEpochStart(preset.SLOTS_PER_EPOCH));
    try std.testing.expectEqual(std.math.maxInt(Slot) % preset.SLOTS_PER_EPOCH, epoch_utils.computeSlotsSinceEpochStart(std.math.maxInt(Slot)));
}
