const std = @import("std");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ValidatorIndex = @import("consensus_types").primitive.ValidatorIndex.Type;

/// Targets of the pending consolidations of one state, built in one pass on first use.
/// Valid only within one block while no pending consolidation is added or removed
pub const PendingConsolidationTargets = struct {
    allocator: Allocator,
    targets: ?std.DynamicBitSetUnmanaged = null,

    pub fn deinit(self: *PendingConsolidationTargets) void {
        if (self.targets) |*targets| targets.deinit(self.allocator);
        self.* = undefined;
    }

    pub fn contains(
        self: *PendingConsolidationTargets,
        comptime fork: ForkSeq,
        state: *BeaconState(fork),
        validator_index: ValidatorIndex,
    ) !bool {
        if (self.targets == null) {
            var targets = try std.DynamicBitSetUnmanaged.initEmpty(self.allocator, try state.validatorsCount());
            errdefer targets.deinit(self.allocator);
            var pending_consolidations = try state.pendingConsolidations();
            try pending_consolidations.commit();
            const len = try pending_consolidations.length();
            var it = pending_consolidations.iteratorReadonly(0);
            for (0..len) |_| {
                const pending_consolidation = try it.nextValue();
                if (pending_consolidation.target_index < targets.bit_length) {
                    targets.set(@intCast(pending_consolidation.target_index));
                }
            }
            self.targets = targets;
        }
        const targets = &self.targets.?;
        return validator_index < targets.bit_length and targets.isSet(@intCast(validator_index));
    }
};
