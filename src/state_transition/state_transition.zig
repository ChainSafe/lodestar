const std = @import("std");
const Diagnostics = @import("diagnostics.zig").Diagnostics;
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const metrics = @import("metrics.zig");
const observeEpochTransitionStep = metrics.observeEpochTransitionStep;
const observeEpochTransition = metrics.observeEpochTransition;
const time = @import("time");

const types = @import("consensus_types");
const preset = @import("preset").preset;

const Slot = types.primitive.Slot.Type;
const CachedBeaconState = @import("cache/state_cache.zig").CachedBeaconState;
const BeaconConfig = @import("config").BeaconConfig;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const AnySignedBeaconBlock = @import("fork_types").AnySignedBeaconBlock;
const EpochCache = @import("./cache/epoch_cache.zig").EpochCache;
const verifyProposerSignature = @import("./signature_sets/proposer.zig").verifyProposerSignature;
pub const processBlock = @import("./block/process_block.zig").processBlock;
const AttestationSignatureStats = @import("./block/process_attestation_altair.zig").AttestationSignatureStats;
const EpochTransitionCache = @import("cache/epoch_transition_cache.zig").EpochTransitionCache;
const processEpoch = @import("epoch/process_epoch.zig").processEpoch;
const computeEpochAtSlot = @import("utils/epoch.zig").computeEpochAtSlot;
const processSlot = @import("slot/process_slot.zig").processSlot;
const ValidatorMonitor = @import("ValidatorMonitor.zig");
pub const deinitReusedEpochTransitionCache = @import("cache/epoch_transition_cache.zig").deinitReusedEpochTransitionCache;
const upgradeStateToAltair = @import("slot/upgrade_state_to_altair.zig").upgradeStateToAltair;
const upgradeStateToBellatrix = @import("slot/upgrade_state_to_bellatrix.zig").upgradeStateToBellatrix;
const upgradeStateToCapella = @import("slot/upgrade_state_to_capella.zig").upgradeStateToCapella;
const upgradeStateToDeneb = @import("slot/upgrade_state_to_deneb.zig").upgradeStateToDeneb;
const upgradeStateToElectra = @import("slot/upgrade_state_to_electra.zig").upgradeStateToElectra;
const upgradeStateToFulu = @import("slot/upgrade_state_to_fulu.zig").upgradeStateToFulu;
const upgradeStateToGloas = @import("slot/upgrade_state_to_gloas.zig").upgradeStateToGloas;
const upgradeStateToHeze = @import("slot/upgrade_state_to_heze.zig").upgradeStateToHeze;
const upgradeStateToIzar = @import("slot/upgrade_state_to_izar.zig").upgradeStateToIzar;

pub const ExecutionPayloadStatus = enum(u8) {
    invalid,
    valid,
    pre_merge,
};

pub const DataAvailabilityStatus = enum(u8) {
    pre_data,
    out_of_range,
    available,
    not_required,
};

pub const ProcessBlockSource = metrics.ProcessBlockSource;

pub const BlockExternalData = struct {
    execution_payload_status: ExecutionPayloadStatus = .valid,
    data_availability_status: DataAvailabilityStatus = .available,
};

pub fn processSlots(
    allocator: std.mem.Allocator,
    io: std.Io,
    cached_state: *CachedBeaconState,
    slot: Slot,
    validator_monitor: ?*ValidatorMonitor,
    diag: ?*Diagnostics,
) !void {
    if (diag) |d| d.* = .{};
    const config = cached_state.config;
    const epoch_cache = cached_state.epoch_cache;
    const state = cached_state.state;

    var step: []const u8 = "readStateSlot";
    errdefer Diagnostics.fallback(diag, "operation={s} fork={s} target_slot={d}", .{ step, @tagName(state.forkSeq()), slot });
    const state_slot = try state.slot();
    if (state_slot > slot) try Diagnostics.fail(diag, error.outdatedSlot, "state_slot={d} target_slot={d}", .{ state_slot, slot });

    var current_slot = state_slot;
    while (current_slot < slot) {
        errdefer Diagnostics.fallback(
            diag,
            "operation={s} fork={s} state_slot={d} target_slot={d}",
            .{ step, @tagName(state.forkSeq()), current_slot, slot },
        );
        step = "processSlot";
        try processSlot(io, cached_state.state);

        const next_slot = current_slot + 1;
        if (next_slot % preset.SLOTS_PER_EPOCH == 0) {
            const epoch_transition_timer = time.start(io);

            var timer = time.start(io);
            step = "buildEpochTransitionCache";
            var epoch_transition_cache = try EpochTransitionCache.initWithDiagnostics(
                allocator,
                io,
                config,
                epoch_cache,
                state,
                diag,
            );
            defer epoch_transition_cache.deinit();
            try observeEpochTransitionStep(.{ .step = .before_process_epoch }, @as(u64, @intCast(time.since(io, timer).nanoseconds)));

            step = "processEpoch";
            switch (state.forkSeq()) {
                inline else => |f| {
                    try processEpoch(
                        f,
                        allocator,
                        io,
                        config,
                        epoch_cache,
                        state.castToFork(f),
                        &cached_state.pq_registration_positions,
                        &epoch_transition_cache,
                        diag,
                    );
                },
            }
            if (validator_monitor) |monitor| {
                monitor.registerValidatorStatuses(
                    epoch_transition_cache.current_epoch,
                    epoch_transition_cache.flags,
                    if (epoch_transition_cache.izar != null) epoch_transition_cache.is_active_prev_epoch else null,
                    if (epoch_transition_cache.balances) |balances| balances.items else null,
                );
            }

            step = "advanceSlot";
            try state.setSlot(next_slot);

            timer = time.start(io);
            step = "afterProcessEpoch";
            try epoch_cache.afterProcessEpoch(io, state, &epoch_transition_cache);
            try observeEpochTransitionStep(.{ .step = .after_process_epoch }, @as(u64, @intCast(time.since(io, timer).nanoseconds)));
            // state.commit

            const state_epoch = computeEpochAtSlot(next_slot);
            const pre_upgrade_fork = state.forkSeq();
            const upgrade_timer = time.start(io);

            if (state_epoch == config.chain.ALTAIR_FORK_EPOCH) {
                step = "upgradeStateToAltair";
                const phase0_state = try state.tryCastToFork(.phase0);
                const upgraded = try upgradeStateToAltair(allocator, io, config, epoch_cache, phase0_state, diag);
                state.* = .{ .altair = upgraded.inner };
            }
            if (state_epoch == config.chain.BELLATRIX_FORK_EPOCH) {
                step = "upgradeStateToBellatrix";
                const altair_state = try state.tryCastToFork(.altair);
                const upgraded = try upgradeStateToBellatrix(config, epoch_cache, altair_state);
                state.* = .{ .bellatrix = upgraded.inner };
            }
            if (state_epoch == config.chain.CAPELLA_FORK_EPOCH) {
                step = "upgradeStateToCapella";
                const bellatrix_state = try state.tryCastToFork(.bellatrix);
                const upgraded = try upgradeStateToCapella(allocator, config, epoch_cache, bellatrix_state);
                state.* = .{ .capella = upgraded.inner };
            }
            if (state_epoch == config.chain.DENEB_FORK_EPOCH) {
                step = "upgradeStateToDeneb";
                const capella_state = try state.tryCastToFork(.capella);
                const upgraded = try upgradeStateToDeneb(allocator, config, epoch_cache, capella_state);
                state.* = .{ .deneb = upgraded.inner };
            }
            if (state_epoch == config.chain.ELECTRA_FORK_EPOCH) {
                step = "upgradeStateToElectra";
                const deneb_state = try state.tryCastToFork(.deneb);
                const upgraded = try upgradeStateToElectra(allocator, config, epoch_cache, deneb_state);
                state.* = .{ .electra = upgraded.inner };
            }
            if (state_epoch == config.chain.FULU_FORK_EPOCH) {
                step = "upgradeStateToFulu";
                const electra_state = try state.tryCastToFork(.electra);
                const upgraded = try upgradeStateToFulu(io, config, epoch_cache, electra_state, diag);
                state.* = .{ .fulu = upgraded.inner };
            }

            if (state_epoch == config.chain.GLOAS_FORK_EPOCH) {
                step = "upgradeStateToGloas";
                const fulu_state = try state.tryCastToFork(.fulu);
                const upgraded = try upgradeStateToGloas(allocator, io, config, epoch_cache, fulu_state, diag);
                state.* = .{ .gloas = upgraded.inner };
            }

            if (state_epoch == config.chain.HEZE_FORK_EPOCH) {
                step = "upgradeStateToHeze";
                const gloas_state = try state.tryCastToFork(.gloas);
                const upgraded = try upgradeStateToHeze(config, gloas_state);
                state.* = .{ .heze = upgraded.inner };
            }

            if (state_epoch == config.chain.IZAR_FORK_EPOCH) {
                step = "upgradeStateToIzar";
                const heze_state = try state.tryCastToFork(.heze);
                const upgraded = try upgradeStateToIzar(allocator, io, config, epoch_cache, &cached_state.pq_registration_positions, heze_state, diag);
                state.* = .{ .izar = upgraded.inner };
            }
            if (state.forkSeq() != pre_upgrade_fork) {
                metrics.state_transition.fork_upgrade.observe(.{ .fork = state.forkSeq() }, time.durationSeconds(time.since(io, upgrade_timer))) catch {};
            }

            step = "finalProcessEpoch";
            try epoch_cache.finalProcessEpoch(io, state, diag);

            step = "commitEpochState";
            const commit_timer = time.start(io);
            try state.commit();
            metrics.state_transition.epoch_transition_commit.observe(time.durationSeconds(time.since(io, commit_timer)));
            metrics.state_transition.epoch_transition.observe(time.durationSeconds(time.since(io, epoch_transition_timer)));
        } else {
            step = "advanceSlot";
            try state.setSlot(next_slot);
        }
        step = "readStateSlot";
        current_slot = try state.slot();
    }

    step = "commitState";
    try state.commit();
}

pub const TransitionOpts = struct {
    diagnostics: ?*Diagnostics = null,
    attestation_signature_stats: ?*AttestationSignatureStats = null,
    verify_state_root: bool = true,
    verify_proposer: bool = true,
    /// NOTE: verifying BLS signatures is expensive - make sure to turn this off for tests.
    verify_signatures: bool = true,
    transfer_cache: bool = true,
    block_external_data: BlockExternalData = .{},
    source: ProcessBlockSource = .block,
};

pub const StateTransitionResult = struct {
    state: AnyBeaconState,
    epoch_cache: *EpochCache,

    pub fn deinit(self: *StateTransitionResult) void {
        self.state.deinit();
        self.epoch_cache.deinit();
    }
};

pub fn stateTransition(
    allocator: std.mem.Allocator,
    io: std.Io,
    cached_state: *CachedBeaconState,
    signed_block: AnySignedBeaconBlock,
    opts: TransitionOpts,
    validator_monitor: ?*ValidatorMonitor,
) !*CachedBeaconState {
    const diag = opts.diagnostics;
    if (diag) |d| d.* = .{};
    if (opts.attestation_signature_stats) |s| s.* = .{};

    const block = signed_block.beaconBlock();
    const block_slot = block.slot();
    var step: []const u8 = "cloneState";
    errdefer Diagnostics.fallback(diag, "operation={s} fork={s} block_slot={d}", .{ step, @tagName(block.forkSeq()), block_slot });

    var post_cached_state = try cached_state.clone(
        allocator,
        .{ .transfer_cache = opts.transfer_cache },
    );
    errdefer {
        post_cached_state.deinit();
        allocator.destroy(post_cached_state);
    }

    metrics.state_transition.pre_state_cloned_count.observe(cached_state.cloned_count);

    step = "processSlots";
    try processSlots(
        allocator,
        io,
        post_cached_state,
        block_slot,
        validator_monitor,
        diag,
    );

    const config = post_cached_state.config;
    const post_epoch_cache = post_cached_state.epoch_cache;
    const post_state = post_cached_state.state;

    // Verify proposer signature only
    step = "verifyProposerSignature";
    if (opts.verify_proposer and !try verifyProposerSignature(
        io,
        config,
        post_epoch_cache,
        signed_block,
        diag,
    )) {
        try Diagnostics.fail(diag, error.InvalidBlockSignature, "slot={d} proposer_index={d}", .{ block_slot, block.proposerIndex() });
    }

    if (block.forkSeq() != post_state.forkSeq()) {
        try Diagnostics.fail(
            diag,
            error.InvalidBlockForkForState,
            "slot={d} expected={s} actual={s}",
            .{ block_slot, @tagName(post_state.forkSeq()), @tagName(block.forkSeq()) },
        );
    }
    // Note: time only on success
    step = "processBlock";
    const process_block_timer = time.start(io);
    switch (post_state.forkSeq()) {
        inline else => |f| {
            switch (block.blockType()) {
                inline else => |bt| {
                    if (comptime (bt == .blinded and f.lt(.bellatrix)) or (bt == .blinded and f.gte(.gloas))) {
                        try Diagnostics.fail(
                            diag,
                            error.InvalidBlockTypeForFork,
                            "fork={s} block_type={s} slot={d}",
                            .{ @tagName(f), @tagName(bt), block_slot },
                        );
                    } else {
                        try processBlock(
                            f,
                            allocator,
                            io,
                            config,
                            post_epoch_cache,
                            post_state.castToFork(f),
                            &post_cached_state.proposer_rewards,
                            &post_cached_state.slashings_cache,
                            &post_cached_state.pq_registration_positions,
                            bt,
                            block.castToFork(bt, f),
                            opts.block_external_data,
                            .{
                                .verify_signature = opts.verify_signatures,
                                .diagnostics = opts.diagnostics,
                                .attestation_signature_stats = opts.attestation_signature_stats,
                            },
                        );
                    }
                },
            }
        },
    }
    step = "commitBlockState";
    const commit_timer = time.start(io);
    try post_state.commit();
    step = "recordBlockMetrics";
    metrics.state_transition.process_block_commit.observe(time.durationSeconds(time.since(io, commit_timer)));
    try metrics.state_transition.process_block.observe(
        .{ .source = opts.source },
        time.durationSeconds(time.since(io, process_block_timer)),
    );

    const proposer_rewards = post_cached_state.proposer_rewards;
    try metrics.state_transition.proposer_rewards.set(.{ .type = .attestation }, proposer_rewards.attestations);
    try metrics.state_transition.proposer_rewards.set(.{ .type = .sync_aggregate }, proposer_rewards.sync_aggregate);
    try metrics.state_transition.proposer_rewards.set(.{ .type = .slashing }, proposer_rewards.slashing);

    // Verify state root
    if (opts.verify_state_root) {
        step = "verifyStateRoot";
        const timer = time.start(io);
        const post_state_root = try post_state.hashTreeRootParallel(io);
        try metrics.state_transition.state_hash_tree_root.observe(.{ .source = .state_transition }, time.durationSeconds(time.since(io, timer)));

        const block_state_root = block.stateRoot();
        if (!std.mem.eql(u8, post_state_root, block_state_root)) {
            try Diagnostics.fail(diag, error.InvalidStateRoot, "slot={d} expected=0x{x} actual=0x{x}", .{ block_slot, post_state_root, block_state_root });
        }
    }

    return post_cached_state;
}

test {
    _ = @import("state_transition_test.zig");
}
