const std = @import("std");
const Allocator = std.mem.Allocator;
const m = @import("metrics");
const ForkSeq = @import("config").ForkSeq;

/// Defaults to noop metrics, making this safe to use whether or not `metrics.init` is called.
pub threadlocal var state_transition = m.initializeNoop(Metrics);

/// Validator monitor metrics.
///
/// Defaults to noop metrics, making this safe to use whether or not `metrics.init` is called.
pub threadlocal var validator_monitor = m.initializeNoop(ValidatorMonitorMetrics);

pub const StateHashTreeRootSource = enum {
    state_transition,
    block_transition,
    prepare_next_slot,
    prepare_next_epoch,
    regen_state,
    compute_new_state_root,
};

/// Consumer-facing source of a block-processing transition.
pub const ProcessBlockSource = enum {
    block,
    regen,
    get_historical_state,
};

pub const EpochTransitionStepKind = enum {
    before_process_epoch,
    after_process_epoch,
    final_process_epoch,
    process_justification_and_finalization,
    process_inactivity_updates,
    process_registry_updates,
    process_slashings,
    process_rewards_and_penalties,
    process_effective_balance_updates,
    process_participation_flag_updates,
    process_sync_committee_updates,
    process_pending_deposits,
    process_pending_consolidations,
    process_proposer_lookahead,
    process_builder_pending_payments,
    process_attesting_set_update,
    process_ptc_window,
};

pub const ProcessBlockStepKind = enum {
    processBlockHeader,
    processWithdrawals,
    processExecutionPayload,
    processRandao,
    processEth1Data,
    processOperations,
    processSyncAggregate,
    processBlobKzgCommitments,
};

pub const ProcessOperationsStepKind = enum {
    processProposerSlashing,
    processAttesterSlashing,
    processAttestations,
    processDeposit,
    processVoluntaryExit,
    processBlsToExecutionChange,
    processDepositRequest,
    processWithdrawalRequest,
    processConsolidationRequest,
};

/// The steps of the Izar upgrade, in order.
pub const IzarUpgradeStepKind = enum {
    validators,
    builders,
    pending_deposits,
    pubkeys,
    epoch_cache,
    proposer_lookahead,
    ptc_window,
    free_pre_state,
};

pub const ProposerRewardKind = enum {
    attestation,
    sync_aggregate,
    slashing,
};

const HashTreeRootLabel = struct { source: StateHashTreeRootSource };
const ProcessBlockLabel = struct { source: ProcessBlockSource };
const EpochTransitionStepLabel = struct { step: EpochTransitionStepKind };
const ProcessBlockStepLabel = struct { step: ProcessBlockStepKind };
const ProcessOperationsStepLabel = struct { step: ProcessOperationsStepKind };
const ProposerRewardLabel = struct { type: ProposerRewardKind };
const ForkUpgradeLabel = struct { fork: ForkSeq };
const IzarUpgradeStepLabel = struct { step: IzarUpgradeStepKind };
const ProgressiveBalancesMismatchLabel = struct { target: ProgressiveBalancesTarget };

const ProgressiveBalancesTarget = enum { current, previous };
const BuilderDepositOutcome = enum { onboarded, topup, kept, dropped };
const BuilderSignatureSource = enum { cache, verified };

const Metrics = struct {
    epoch_transition: EpochTransition,
    epoch_transition_commit: EpochTransitionCommit,
    epoch_transition_step: EpochTransitionStep,
    epoch_shuffling_job: EpochShufflingJob,
    process_block: ProcessBlock,
    process_block_step: ProcessBlockStep,
    process_operations_step: ProcessOperationsStep,
    process_block_commit: ProcessBlockCommit,
    state_hash_tree_root: StateHashTreeRoot,
    num_effective_balance_updates: CountGauge,
    validators_in_activation_queue: CountGauge,
    validators_in_exit_queue: CountGauge,
    pre_state_cloned_count: PreStateClonedCount,
    post_state_balances_nodes_populated_hit: CountGauge,
    post_state_balances_nodes_populated_miss: CountGauge,
    post_state_validators_nodes_populated_hit: CountGauge,
    post_state_validators_nodes_populated_miss: CountGauge,
    new_seen_attesters_per_block: CountGauge,
    new_seen_attesters_effective_balance_per_block: CountGauge,
    attestations_per_block: CountGauge,
    proposer_rewards: ProposerRewardsGauge,
    progressive_balances_mismatches: ProgressiveBalancesMismatches,
    onboard_builders: OnboardBuilders,
    onboard_builders_deposits: BuilderDeposits,
    onboard_builders_signature_checks: BuilderSignatureChecks,
    fork_upgrade: ForkUpgrade,
    izar_upgrade_step: IzarUpgradeStep,

    const EpochTransition = m.Histogram(f64, &.{ 0.01, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 1, 3 });
    const EpochTransitionCommit = m.Histogram(f64, &.{ 0.01, 0.05, 0.1, 0.2, 0.5, 0.75, 1 });
    const EpochTransitionStep = m.HistogramVec(f64, EpochTransitionStepLabel, &.{ 0.01, 0.05, 0.1, 0.2, 0.5, 0.75, 1 });
    const EpochShufflingJob = m.Histogram(f64, &.{ 0.01, 0.05, 0.1, 0.2, 0.5, 0.75, 1 });
    const ProcessBlock = m.HistogramVec(f64, ProcessBlockLabel, &.{ 0.005, 0.01, 0.02, 0.05, 0.1, 1 });
    const ProcessBlockStep = m.HistogramVec(f64, ProcessBlockStepLabel, &.{ 0.001, 0.005, 0.01, 0.025, 0.05, 0.1 });
    const ProcessOperationsStep = m.HistogramVec(f64, ProcessOperationsStepLabel, &.{ 0.001, 0.005, 0.01, 0.025, 0.05, 0.1 });
    const ProcessBlockCommit = m.Histogram(f64, &.{ 0.005, 0.01, 0.02, 0.05, 0.1, 1 });
    const StateHashTreeRoot = m.HistogramVec(f64, HashTreeRootLabel, &.{ 0.05, 0.1, 0.2, 0.5, 1, 1.5 });
    const CountGauge = m.Gauge(u64);
    const PreStateClonedCount = m.Histogram(u32, &.{ 1, 2, 5, 10, 50, 250 });
    const ProposerRewardsGauge = m.GaugeVec(u64, ProposerRewardLabel);
    const ProgressiveBalancesMismatches = m.CounterVec(u64, ProgressiveBalancesMismatchLabel);
    const OnboardBuilders = m.Histogram(f64, &.{ 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30 });
    const BuilderDeposits = m.GaugeVec(u64, struct { outcome: BuilderDepositOutcome });
    const BuilderSignatureChecks = m.GaugeVec(u64, struct { source: BuilderSignatureSource });
    const ForkUpgrade = m.HistogramVec(f64, ForkUpgradeLabel, &.{ 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30 });
    const IzarUpgradeStep = m.HistogramVec(f64, IzarUpgradeStepLabel, &.{ 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 4 });

    /// Deinitializes all `HistogramVec` and `GaugeVec` metrics for state transition.
    pub fn deinit(self: *Metrics) void {
        self.epoch_transition_step.deinit();
        self.process_block.deinit();
        self.process_block_step.deinit();
        self.process_operations_step.deinit();
        self.state_hash_tree_root.deinit();
        self.proposer_rewards.deinit();
        self.progressive_balances_mismatches.deinit();
        self.onboard_builders_deposits.deinit();
        self.onboard_builders_signature_checks.deinit();
        self.fork_upgrade.deinit();
        self.izar_upgrade_step.deinit();
        self.* = m.initializeNoop(Metrics);
    }
};

/// Metrics recorded once per epoch transition for validators monitored by the `ValidatorMonitor`.
const ValidatorMonitorMetrics = struct {
    prev_epoch_on_chain_balance: CountGauge,
    prev_epoch_on_chain_source_attester_hit: CountGauge,
    prev_epoch_on_chain_source_attester_miss: CountGauge,
    prev_epoch_on_chain_head_attester_hit: CountGauge,
    prev_epoch_on_chain_head_attester_miss: CountGauge,
    prev_epoch_on_chain_target_attester_hit: CountGauge,
    prev_epoch_on_chain_target_attester_miss: CountGauge,

    const CountGauge = m.Gauge(u64);
};

/// Initializes all metrics for state transition. Requires an allocator for `GaugeVec` and `HistogramVec` metrics.
///
/// Meant to be called once on application startup.
pub fn init(allocator: Allocator, io: std.Io, comptime opts: m.RegistryOpts) !void {
    const metric_opts = comptime m.RegistryOpts{
        .prefix = if (opts.prefix.len == 0) "lodestar_" else opts.prefix,
        .exclude = opts.exclude,
    };

    var process_block = try Metrics.ProcessBlock.init(
        allocator,
        io,
        "stfn_process_block_seconds",
        .{ .help = "Time to process a single block in seconds" },
        metric_opts,
    );
    errdefer process_block.deinit();
    var epoch_transition_step = try Metrics.EpochTransitionStep.init(
        allocator,
        io,
        "stfn_epoch_transition_step_seconds",
        .{ .help = "Time to call each step of epoch transition in seconds" },
        metric_opts,
    );
    errdefer epoch_transition_step.deinit();
    var process_block_step = try Metrics.ProcessBlockStep.init(
        allocator,
        io,
        "stfn_process_block_step_seconds",
        .{ .help = "Time to call each step of process block in seconds" },
        metric_opts,
    );
    errdefer process_block_step.deinit();
    var process_operations_step = try Metrics.ProcessOperationsStep.init(
        allocator,
        io,
        "stfn_process_operations_step_seconds",
        .{ .help = "Time to call each step of process operations in seconds" },
        metric_opts,
    );
    errdefer process_operations_step.deinit();
    var state_hash_tree_root = try Metrics.StateHashTreeRoot.init(
        allocator,
        io,
        "stfn_hash_tree_root_seconds",
        .{ .help = "Time to compute the hash tree root of a post state in seconds" },
        metric_opts,
    );
    errdefer state_hash_tree_root.deinit();
    var proposer_rewards = try Metrics.ProposerRewardsGauge.init(
        allocator,
        io,
        "stfn_proposer_rewards_total",
        .{ .help = "Proposer reward by type per block" },
        metric_opts,
    );
    errdefer proposer_rewards.deinit();
    var progressive_balances_mismatches = try Metrics.ProgressiveBalancesMismatches.init(
        allocator,
        io,
        "stfn_progressive_balances_mismatches_total",
        .{ .help = "Total count of progressive balance cache mismatches by target balance" },
        metric_opts,
    );
    errdefer progressive_balances_mismatches.deinit();
    var onboard_builders_deposits = try Metrics.BuilderDeposits.init(
        allocator,
        io,
        "stfn_gloas_onboard_builders_deposits",
        .{ .help = "Pending deposits handled at the Gloas fork transition, by outcome" },
        metric_opts,
    );
    errdefer onboard_builders_deposits.deinit();
    var onboard_builders_signature_checks = try Metrics.BuilderSignatureChecks.init(
        allocator,
        io,
        "stfn_gloas_onboard_builders_signature_checks",
        .{ .help = "Deposit signature checks at the Gloas fork transition, by cache hit or inline verification" },
        metric_opts,
    );
    errdefer onboard_builders_signature_checks.deinit();
    var fork_upgrade = try Metrics.ForkUpgrade.init(
        allocator,
        io,
        "stfn_fork_upgrade_seconds",
        .{ .help = "Time to upgrade the state at a fork boundary in seconds" },
        metric_opts,
    );
    errdefer fork_upgrade.deinit();
    var izar_upgrade_step = try Metrics.IzarUpgradeStep.init(
        allocator,
        io,
        "stfn_izar_upgrade_step_seconds",
        .{ .help = "Time to call each step of the Izar fork upgrade in seconds" },
        metric_opts,
    );
    errdefer izar_upgrade_step.deinit();

    state_transition = .{
        .epoch_transition = Metrics.EpochTransition.init(
            "stfn_epoch_transition_seconds",
            .{ .help = "Time to process a single epoch transition in seconds" },
            metric_opts,
        ),
        .epoch_transition_commit = Metrics.EpochTransitionCommit.init(
            "stfn_epoch_transition_commit_seconds",
            .{ .help = "Time to call commit after process a single epoch transition in seconds" },
            metric_opts,
        ),
        .epoch_transition_step = epoch_transition_step,
        .epoch_shuffling_job = Metrics.EpochShufflingJob.init(
            "stfn_epoch_shuffling_job_seconds",
            .{ .help = "Time to build the next epoch shuffling in the shuffling job" },
            metric_opts,
        ),
        .process_block = process_block,
        .process_block_step = process_block_step,
        .process_operations_step = process_operations_step,
        .process_block_commit = Metrics.ProcessBlockCommit.init(
            "stfn_process_block_commit_seconds",
            .{ .help = "Time to call commit after process a single block in seconds" },
            metric_opts,
        ),
        .state_hash_tree_root = state_hash_tree_root,
        .num_effective_balance_updates = Metrics.CountGauge.init(
            "stfn_effective_balance_updates_count",
            .{ .help = "Total count of effective balance updates" },
            metric_opts,
        ),
        .validators_in_activation_queue = Metrics.CountGauge.init(
            "stfn_validators_in_activation_queue",
            .{ .help = "Current number of validators in the activation queue" },
            metric_opts,
        ),
        .validators_in_exit_queue = Metrics.CountGauge.init(
            "stfn_validators_in_exit_queue",
            .{ .help = "Current number of validators in the exit queue" },
            metric_opts,
        ),
        .pre_state_cloned_count = Metrics.PreStateClonedCount.init(
            "stfn_state_cloned_count",
            .{ .help = "Histogram of cloned count per state every time state.clone() is called" },
            metric_opts,
        ),
        .post_state_balances_nodes_populated_hit = Metrics.CountGauge.init(
            "stfn_post_state_balances_nodes_populated_hit_total",
            .{ .help = "Total count state.validators nodesPopulated is true on stfn for post state" },
            metric_opts,
        ),
        .post_state_balances_nodes_populated_miss = Metrics.CountGauge.init(
            "stfn_post_state_balances_nodes_populated_miss_total",
            .{ .help = "Total count state.validators nodesPopulated is false on stfn for post state" },
            metric_opts,
        ),
        .post_state_validators_nodes_populated_hit = Metrics.CountGauge.init(
            "stfn_post_state_validators_nodes_populated_hit_total",
            .{ .help = "Total count state.validators nodesPopulated is true on stfn for post state" },
            metric_opts,
        ),
        .post_state_validators_nodes_populated_miss = Metrics.CountGauge.init(
            "stfn_post_state_validators_nodes_populated_miss_total",
            .{ .help = "Total count state.validators nodesPopulated is false on stfn for post state" },
            metric_opts,
        ),
        .new_seen_attesters_per_block = Metrics.CountGauge.init(
            "stfn_new_seen_attesters_per_block_total",
            .{ .help = "Total count of new seen attesters per block" },
            metric_opts,
        ),
        .new_seen_attesters_effective_balance_per_block = Metrics.CountGauge.init(
            "stfn_new_seen_attesters_effective_balance_per_block_total",
            .{ .help = "Total effective balance increment of new seen attesters per block" },
            metric_opts,
        ),
        .attestations_per_block = Metrics.CountGauge.init(
            "stfn_attestations_per_block_total",
            .{ .help = "Total count of attestations per block" },
            metric_opts,
        ),
        .proposer_rewards = proposer_rewards,
        .progressive_balances_mismatches = progressive_balances_mismatches,
        .onboard_builders = Metrics.OnboardBuilders.init(
            "stfn_gloas_onboard_builders_seconds",
            .{ .help = "Time spent onboarding builders at the Gloas fork transition in seconds" },
            metric_opts,
        ),
        .onboard_builders_deposits = onboard_builders_deposits,
        .onboard_builders_signature_checks = onboard_builders_signature_checks,
        .fork_upgrade = fork_upgrade,
        .izar_upgrade_step = izar_upgrade_step,
    };

    validator_monitor = .{
        .prev_epoch_on_chain_balance = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_balance",
            .{ .help = "Total balance of all monitored validators after an epoch" },
            opts,
        ),
        .prev_epoch_on_chain_source_attester_hit = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_source_attester_hit_total",
            .{ .help = "Incremented if the validator is flagged as a previous epoch source attester during per epoch processing" },
            opts,
        ),
        .prev_epoch_on_chain_source_attester_miss = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_source_attester_miss_total",
            .{ .help = "Incremented if the validator is not flagged as a previous epoch source attester during per epoch processing" },
            opts,
        ),
        .prev_epoch_on_chain_head_attester_hit = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_head_attester_hit_total",
            .{ .help = "Incremented if the validator is flagged as a previous epoch head attester during per epoch processing" },
            opts,
        ),
        .prev_epoch_on_chain_head_attester_miss = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_head_attester_miss_total",
            .{ .help = "Incremented if the validator is not flagged as a previous epoch head attester during per epoch processing" },
            opts,
        ),
        .prev_epoch_on_chain_target_attester_hit = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_target_attester_hit_total",
            .{ .help = "Incremented if the validator is flagged as a previous epoch target attester during per epoch processing" },
            opts,
        ),
        .prev_epoch_on_chain_target_attester_miss = ValidatorMonitorMetrics.CountGauge.init(
            "validator_monitor_prev_epoch_on_chain_target_attester_miss_total",
            .{ .help = "Incremented if the validator is not flagged as a previous epoch target attester during per epoch processing" },
            opts,
        ),
    };
}

/// Observe a value in ns for the `epoch_transition_step` labelled histogram.
pub fn observeEpochTransitionStep(
    labels: EpochTransitionStepLabel,
    ns: u64,
) !void {
    try state_transition.epoch_transition_step.observe(
        labels,
        @as(f64, @floatFromInt(ns)) / std.time.ns_per_s,
    );
}

/// Writes all metrics to `writer`.
pub fn write(writer: *std.Io.Writer) !void {
    try m.write(&state_transition, writer);
    try m.write(&validator_monitor, writer);
}

/// Deinitializes all metrics and resets them to noop, making it safe to keep
/// recording metrics (or call `init` again) afterwards.
pub fn deinit() void {
    state_transition.deinit();
    state_transition = m.initializeNoop(Metrics);
    validator_monitor = m.initializeNoop(ValidatorMonitorMetrics);
}

test {
    _ = @import("metrics_test.zig");
}
