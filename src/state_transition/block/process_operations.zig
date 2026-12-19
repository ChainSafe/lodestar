const std = @import("std");
const preset = @import("preset").preset;
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const metrics = @import("../metrics.zig");
const time = @import("time");
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const PqRegistrationPositionsCache = @import("../cache/pq_registration_cache.zig").PqRegistrationPositionsCache;
const ProposerRewards = @import("../cache/state_cache.zig").ProposerRewards;
const BeaconState = @import("fork_types").BeaconState;
const BlockType = @import("fork_types").BlockType;
const BeaconBlockBody = @import("fork_types").BeaconBlockBody;
const ForkTypes = @import("fork_types").ForkTypes;
const SlashingsCache = @import("../cache/slashings_cache.zig").SlashingsCache;
const processAttestations = @import("process_attestations.zig").processAttestations;
const processStark = @import("process_stark.zig").processStark;
const processPayloadAttestation = @import("process_payload_attestation.zig").processPayloadAttestation;

const getEth1DepositCount = @import("../utils/deposit.zig").getEth1DepositCount;
const processAttesterSlashing = @import("./process_attester_slashing.zig").processAttesterSlashing;
const processBlsToExecutionChange = @import("./process_bls_to_execution_change.zig").processBlsToExecutionChange;
const processConsolidationRequest = @import("./process_consolidation_request.zig").processConsolidationRequest;
const processDeposit = @import("./process_deposit.zig").processDeposit;
const processDepositRequest = @import("./process_deposit_request.zig").processDepositRequest;
const processProposerSlashing = @import("./process_proposer_slashing.zig").processProposerSlashing;
const processVoluntaryExit = @import("./process_voluntary_exit.zig").processVoluntaryExit;
const processWithdrawalRequest = @import("./process_withdrawal_request.zig").processWithdrawalRequest;
const ProcessBlockOpts = @import("./process_block.zig").ProcessBlockOpts;

pub fn processOperations(
    comptime fork: ForkSeq,
    allocator: std.mem.Allocator,
    io: std.Io,
    config: *const BeaconConfig,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    proposer_rewards: *ProposerRewards,
    slashings_cache: *SlashingsCache,
    pq_registration_positions: *PqRegistrationPositionsCache,
    comptime block_type: BlockType,
    body: *const BeaconBlockBody(block_type, fork),
    opts: ProcessBlockOpts,
) !void {
    errdefer Diagnostics.fallback(opts.diagnostics, "operation=processOperations fork={s} epoch={d}", .{ @tagName(fork), epoch_cache.epoch });
    if (comptime fork.gte(.gloas)) {
        // A PQ block has no voluntary exits, BLS to execution changes or payload attestations.
        const limits = if (comptime fork.gte(.izar)) .{
            .{ "proposer_slashings", preset.MAX_PROPOSER_SLASHINGS },
            .{ "attester_slashings", preset.MAX_ATTESTER_SLASHINGS_ELECTRA },
            .{ "attestations", preset.MAX_ATTESTATIONS_PQ },
        } else .{
            .{ "proposer_slashings", preset.MAX_PROPOSER_SLASHINGS },
            .{ "attester_slashings", preset.MAX_ATTESTER_SLASHINGS_ELECTRA },
            .{ "attestations", preset.MAX_ATTESTATIONS_ELECTRA },
            .{ "voluntary_exits", preset.MAX_VOLUNTARY_EXITS },
            .{ "bls_to_execution_changes", preset.MAX_BLS_TO_EXECUTION_CHANGES },
            .{ "payload_attestations", preset.MAX_PAYLOAD_ATTESTATIONS },
        };
        inline for (limits) |limit| {
            const count = @field(body.inner, limit[0]).items.len;
            if (count > limit[1]) try Diagnostics.fail(
                opts.diagnostics,
                error.TooManyBlockOperations,
                "operation={s} max={d} actual={d}",
                .{ limit[0], limit[1], count },
            );
        }
    }

    if (comptime fork.lt(.heze)) {
        const max_deposits: u64 = if (comptime fork.gte(.fulu)) 0 else try getEth1DepositCount(fork, state, null);
        if (body.inner.deposits.items.len != max_deposits) try Diagnostics.fail(
            opts.diagnostics,
            error.InvalidDepositCount,
            "expected={d} actual={d}",
            .{ max_deposits, body.inner.deposits.items.len },
        );
    }

    const current_epoch = epoch_cache.epoch;

    {
        const timer = time.start(io);
        for (body.inner.proposer_slashings.items, 0..) |*proposer_slashing, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=proposer_slashings index={d}", .{i});
            try processProposerSlashing(fork, allocator, io, config, epoch_cache, state, proposer_rewards, slashings_cache, pq_registration_positions, proposer_slashing, opts.verify_signature, opts.diagnostics);
        }
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processProposerSlashing },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    {
        const timer = time.start(io);
        for (body.inner.attester_slashings.items, 0..) |*attester_slashing, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=attester_slashings index={d}", .{i});
            try processAttesterSlashing(
                fork,
                allocator,
                io,
                config,
                epoch_cache,
                state,
                proposer_rewards,
                slashings_cache,
                pq_registration_positions,
                current_epoch,
                attester_slashing,
                opts.verify_signature,
                opts.diagnostics,
            );
        }
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processAttesterSlashing },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    {
        const timer = time.start(io);
        try processAttestations(fork, allocator, io, config, epoch_cache, state, proposer_rewards, slashings_cache, body.inner.attestations.items, opts.parent_slot, opts.verify_signature, opts.diagnostics);
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processAttestations },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    if (comptime fork.gte(.izar)) {
        if (opts.verify_signature) try processStark(fork, allocator, io, config, epoch_cache, body.inner.attestations.items, body.inner.proof.items);
    }

    if (comptime fork.lt(.heze) and fork.lt(.izar)) {
        const timer = time.start(io);
        for (body.inner.deposits.items, 0..) |*deposit, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=deposits index={d}", .{i});
            try processDeposit(fork, io, config, epoch_cache, state, deposit, opts.diagnostics);
        }
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processDeposit },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    // [Modified in PQ:EIP8531] Izar takes voluntary exits as execution layer requests
    if (comptime fork.lt(.izar)) {
        const timer = time.start(io);
        for (body.inner.voluntary_exits.items, 0..) |*voluntary_exit, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=voluntary_exits index={d}", .{i});
            try processVoluntaryExit(fork, io, config, epoch_cache, state, pq_registration_positions, voluntary_exit, opts.verify_signature, opts.diagnostics);
        }
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processVoluntaryExit },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    // [Modified in PQ:EIP8530] Izar removes BLS to execution changes
    if (comptime fork.gte(.capella) and fork.lt(.izar)) {
        const timer = time.start(io);
        for (body.inner.bls_to_execution_changes.items, 0..) |*bls_to_execution_change, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=bls_to_execution_changes index={d}", .{i});
            try processBlsToExecutionChange(fork, config, state, bls_to_execution_change, opts.verify_signature, opts.diagnostics);
        }
        try metrics.state_transition.process_operations_step.observe(
            .{ .step = .processBlsToExecutionChange },
            time.durationSeconds(time.since(io, timer)),
        );
    }

    // [Modified in PQ:EIP8530] Izar blocks carry no payload attestations
    if (comptime fork.gte(.gloas) and fork.lt(.izar)) {
        for (body.inner.payload_attestations.items, 0..) |*attestation, i| {
            errdefer Diagnostics.fallback(opts.diagnostics, "operation=payload_attestations index={d}", .{i});
            try processPayloadAttestation(fork, io, config, epoch_cache, state, attestation, opts.verify_signature, opts.diagnostics);
        }
    }

    // Gloas (ePBS): execution_requests moved to ExecutionPayloadEnvelope
    if (comptime fork.gte(.electra) and fork.lt(.gloas)) {
        const execution_requests = &body.inner.execution_requests;
        {
            const timer = time.start(io);
            for (execution_requests.deposits.items, 0..) |*deposit_request, i| {
                errdefer Diagnostics.fallback(opts.diagnostics, "operation=deposits index={d}", .{i});
                try processDepositRequest(fork, state, deposit_request);
            }
            try metrics.state_transition.process_operations_step.observe(
                .{ .step = .processDepositRequest },
                time.durationSeconds(time.since(io, timer)),
            );
        }

        {
            const timer = time.start(io);
            for (execution_requests.withdrawals.items, 0..) |*withdrawal_request, i| {
                errdefer Diagnostics.fallback(opts.diagnostics, "operation=withdrawals index={d}", .{i});
                try processWithdrawalRequest(fork, io, config, epoch_cache, state, pq_registration_positions, withdrawal_request, opts.diagnostics);
            }
            try metrics.state_transition.process_operations_step.observe(
                .{ .step = .processWithdrawalRequest },
                time.durationSeconds(time.since(io, timer)),
            );
        }

        {
            const timer = time.start(io);
            for (execution_requests.consolidations.items, 0..) |*consolidation_request, i| {
                errdefer Diagnostics.fallback(opts.diagnostics, "operation=consolidations index={d}", .{i});
                try processConsolidationRequest(fork, io, config, epoch_cache, state, pq_registration_positions, consolidation_request);
            }
            try metrics.state_transition.process_operations_step.observe(
                .{ .step = .processConsolidationRequest },
                time.durationSeconds(time.since(io, timer)),
            );
        }
    }
}
