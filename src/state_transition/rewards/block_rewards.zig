const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const Allocator = std.mem.Allocator;

const types = @import("consensus_types");
const preset = @import("preset").preset;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const fork_types = @import("fork_types");
const ForkTypes = fork_types.ForkTypes;
const BeaconState = fork_types.BeaconState;
const BeaconBlock = fork_types.BeaconBlock;
const BlockType = fork_types.BlockType;
const AnyBeaconBlock = fork_types.AnyBeaconBlock;

const state_cache = @import("../cache/state_cache.zig");
const CachedBeaconState = state_cache.CachedBeaconState;
const ProposerRewards = state_cache.ProposerRewards;
const processAttestationsAltair = @import("../block/process_attestation_altair.zig").processAttestationsAltair;
const processParentExecutionPayload = @import("../block/process_parent_execution_payload.zig").processParentExecutionPayload;
const findAttesterSlashableIndices = @import("../utils/attestation.zig").findAttesterSlashableIndices;
const findAttesterSlashableIndicesFromSlices = @import("../utils/attestation.zig").findAttesterSlashableIndicesFromSlices;
const isSlashableValidator = @import("../utils/validator.zig").isSlashableValidator;

const ValidatorIndex = types.primitive.ValidatorIndex.Type;

pub const BlockRewards = struct {
    proposer_index: ValidatorIndex,
    total: u64,
    attestations: u64,
    sync_aggregate: u64,
    proposer_slashings: u64,
    attester_slashings: u64,
};

fn whistleblowerRewardQuotient(comptime fork: ForkSeq) u64 {
    return if (comptime fork.gte(.electra))
        preset.WHISTLEBLOWER_REWARD_QUOTIENT_ELECTRA
    else
        preset.WHISTLEBLOWER_REWARD_QUOTIENT;
}

fn effectiveBalance(
    comptime fork: ForkSeq,
    allocator: Allocator,
    state: *BeaconState(fork),
    index: ValidatorIndex,
) !u64 {
    var validators = try state.validators();
    var validator: ForkTypes(fork).Validator.Type = undefined;
    try validators.getValue(allocator, index, &validator);
    return validator.effective_balance;
}

pub fn computeBlockRewards(
    comptime fork: ForkSeq,
    comptime block_type: BlockType,
    allocator: Allocator,
    io: std.Io,
    pre_state: *CachedBeaconState,
    block: *const BeaconBlock(block_type, fork),
    cached: ?ProposerRewards,
    diag: ?*Diagnostics,
) !BlockRewards {
    const body = block.body();
    const fork_state = pre_state.state.castToFork(fork);
    const quotient = comptime whistleblowerRewardQuotient(fork);

    const cached_rewards = cached orelse ProposerRewards{};

    const attestations = if (cached_rewards.attestations != 0)
        cached_rewards.attestations
    else
        try computeAttestationsReward(fork, block_type, allocator, io, pre_state, block, diag);

    const sync_aggregate = if (cached_rewards.sync_aggregate != 0)
        cached_rewards.sync_aggregate
    else
        try computeSyncAggregateReward(fork, block_type, pre_state, body);

    // Validators that an earlier slashing of this block slashes are not slashable again
    var slashed_indices: std.AutoHashMapUnmanaged(ValidatorIndex, void) = .empty;
    defer slashed_indices.deinit(allocator);

    var proposer_slashings: u64 = 0;
    for (body.inner.proposer_slashings.items) |*slashing| {
        const offender = slashing.signed_header_1.message.proposer_index;
        proposer_slashings += @divFloor(try effectiveBalance(fork, allocator, fork_state, offender), quotient);
        try slashed_indices.put(allocator, offender, {});
    }

    const current_epoch = pre_state.epoch_cache.epoch;
    var validators = try fork_state.validators();
    var attester_slashings: u64 = 0;
    for (body.inner.attester_slashings.items) |*slashing| {
        var indices: std.ArrayList(ValidatorIndex) = .empty;
        defer indices.deinit(allocator);
        try findAttesterSlashableIndicesFromSlices(allocator, slashing.attestation_1.attesting_indices.items, slashing.attestation_2.attesting_indices.items, &indices);
        for (indices.items) |offender| {
            var validator: ForkTypes(fork).Validator.Type = undefined;
            try validators.getValue(allocator, offender, &validator);
            // Only validators that `process_attester_slashing` slashes earn the proposer a reward
            if (slashed_indices.contains(offender) or !isSlashableValidator(&validator, current_epoch)) continue;
            try slashed_indices.put(allocator, offender, {});
            attester_slashings += @divFloor(validator.effective_balance, quotient);
        }
    }

    return .{
        .proposer_index = block.inner.proposer_index,
        .total = attestations + sync_aggregate + proposer_slashings + attester_slashings,
        .attestations = attestations,
        .sync_aggregate = sync_aggregate,
        .proposer_slashings = proposer_slashings,
        .attester_slashings = attester_slashings,
    };
}

fn computeAttestationsReward(
    comptime fork: ForkSeq,
    comptime block_type: BlockType,
    allocator: Allocator,
    io: std.Io,
    pre_state: *CachedBeaconState,
    block: *const BeaconBlock(block_type, fork),
    diag: ?*Diagnostics,
) !u64 {
    if (comptime !fork.gte(.altair)) try Diagnostics.fail(
        diag,
        error.BlockAttestationRewardUnsupportedFork,
        "fork={s} first_supported=altair",
        .{@tagName(fork)},
    );

    var scratch = try pre_state.clone(allocator, .{ .transfer_cache = false });
    defer {
        scratch.deinit();
        allocator.destroy(scratch);
    }

    // The block applies the parent payload before its attestations, the head flag of an attestation that
    // is not same-slot depends on the payload availability of the parent slot
    if (comptime fork.gte(.gloas)) {
        if (comptime block_type != .full) try Diagnostics.fail(
            diag,
            error.InvalidBlockTypeForFork,
            "fork={s} block_type={s}",
            .{ @tagName(fork), @tagName(block_type) },
        );
        try processParentExecutionPayload(
            fork,
            allocator,
            io,
            scratch.config,
            scratch.epoch_cache,
            scratch.state.castToFork(fork),
            &scratch.pq_registration_positions,
            block,
            diag,
        );
    }

    const body = block.body();
    try processAttestationsAltair(
        fork,
        allocator,
        io,
        scratch.config,
        scratch.epoch_cache,
        scratch.state.castToFork(fork),
        &scratch.proposer_rewards,
        &scratch.slashings_cache,
        body.inner.attestations.items,
        null,
        false,
        diag,
    );

    return scratch.proposer_rewards.attestations;
}

fn computeSyncAggregateReward(
    comptime fork: ForkSeq,
    comptime block_type: BlockType,
    pre_state: *CachedBeaconState,
    body: *const fork_types.BeaconBlockBody(block_type, fork),
) !u64 {
    if (comptime !fork.gte(.altair) or fork.gte(.izar)) return 0;

    const bits = body.syncAggregate().sync_committee_bits;
    var participants: u64 = 0;
    for (0..preset.SYNC_COMMITTEE_SIZE) |i| {
        if (try bits.get(i)) participants += 1;
    }
    return participants * pre_state.epoch_cache.sync_proposer_reward;
}

pub fn computeBlockRewardsAny(
    allocator: Allocator,
    io: std.Io,
    pre_state: *CachedBeaconState,
    block: AnyBeaconBlock,
    cached: ?ProposerRewards,
    diag: ?*Diagnostics,
) !BlockRewards {
    if (diag) |d| d.* = .{};
    errdefer Diagnostics.fallback(diag, "operation=compute_block_rewards fork={s} block_slot={d}", .{ @tagName(block.forkSeq()), block.slot() });
    return switch (block.forkSeq()) {
        inline else => |f| switch (block.blockType()) {
            inline else => |bt| if (comptime (bt == .blinded and f.lt(.bellatrix)) or (bt == .blinded and f.gte(.gloas)))
                try Diagnostics.fail(diag, error.InvalidBlockTypeForFork, "fork={s} block_type={s}", .{ @tagName(f), @tagName(bt) })
            else
                try computeBlockRewards(f, bt, allocator, io, pre_state, block.castToFork(bt, f), cached, diag),
        },
    };
}

test {
    _ = @import("block_rewards_test.zig");
}
