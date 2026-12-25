const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const BoundedArray = @import("bounded_array").BoundedArray;
const types = @import("consensus_types");
const preset = @import("preset").preset;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;

pub const SyncCommitteeReward = struct {
    validator_index: types.primitive.ValidatorIndex.Type,
    reward: i64,
};

/// Returns caller-owned participant rewards; proposer rewards are excluded.
pub fn computeSyncCommitteeRewards(
    allocator: std.mem.Allocator,
    pre_state: *const CachedBeaconState,
    sync_aggregate: *const types.altair.SyncAggregate.Type,
    diag: ?*Diagnostics,
) ![]SyncCommitteeReward {
    if (diag) |d| d.* = .{};
    errdefer Diagnostics.fallback(diag, "operation=compute_sync_committee_rewards epoch={d}", .{pre_state.epoch_cache.epoch});
    if (pre_state.state.forkSeq() == .phase0) try Diagnostics.fail(
        diag,
        error.SyncCommitteeRewardsUnsupportedFork,
        "fork={s} first_supported=altair",
        .{@tagName(pre_state.state.forkSeq())},
    );

    const committee = pre_state.epoch_cache.current_sync_committee_indexed.get();
    const indices = try committee.getValidatorIndices();
    const positions_by_validator = try committee.getValidatorIndexMap();
    const participant_reward: i64 = @intCast(pre_state.epoch_cache.sync_participant_reward);
    var rewards: BoundedArray(SyncCommitteeReward, preset.SYNC_COMMITTEE_SIZE) = .{};

    for (indices, 0..) |validator_index, i| {
        const positions = positions_by_validator.get(validator_index).?.items;
        if (positions[0] != i) continue;

        // A validator may occupy multiple positions, each with its own participation bit.
        var reward: i64 = 0;
        for (positions) |position| {
            reward += if (try sync_aggregate.sync_committee_bits.get(position))
                participant_reward
            else
                -participant_reward;
        }
        rewards.appendAssumeCapacity(.{ .validator_index = validator_index, .reward = reward });
    }

    return allocator.dupe(SyncCommitteeReward, rewards.constSlice());
}

test {
    _ = @import("sync_committee_rewards_test.zig");
}
