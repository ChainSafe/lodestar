const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const std = @import("std");
const types = @import("consensus_types");
const metrics = @import("../metrics.zig");
const time = @import("time");

const Allocator = std.mem.Allocator;
const ValidatorIndex = types.primitive.ValidatorIndex.Type;
const ForkSeq = @import("config").ForkSeq;
const Epoch = types.primitive.Epoch.Type;
const preset = @import("preset").preset;
const MAX_VALIDATORS_ADDED_PER_EPOCH = @import("preset").MAX_VALIDATORS_ADDED_PER_EPOCH;
const BeaconConfig = @import("config").BeaconConfig;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const BeaconState = @import("fork_types").BeaconState;

const attester_status = @import("../utils/attester_status.zig");
const FLAG_CURR_HEAD_ATTESTER = attester_status.FLAG_CURR_HEAD_ATTESTER;
const FLAG_CURR_SOURCE_ATTESTER = attester_status.FLAG_CURR_SOURCE_ATTESTER;
const FLAG_CURR_TARGET_ATTESTER = attester_status.FLAG_CURR_TARGET_ATTESTER;
const FLAG_ELIGIBLE_ATTESTER = attester_status.FLAG_ELIGIBLE_ATTESTER;
const FLAG_PREV_HEAD_ATTESTER = attester_status.FLAG_PREV_HEAD_ATTESTER;
const FLAG_PREV_HEAD_ATTESTER_UNSLASHED = attester_status.FLAG_PREV_HEAD_ATTESTER_UNSLASHED;
const FLAG_PREV_SOURCE_ATTESTER = attester_status.FLAG_PREV_SOURCE_ATTESTER;
const FLAG_PREV_SOURCE_ATTESTER_UNSLASHED = attester_status.FLAG_PREV_SOURCE_ATTESTER_UNSLASHED;
const FLAG_PREV_TARGET_ATTESTER = attester_status.FLAG_PREV_TARGET_ATTESTER;
const FLAG_PREV_TARGET_ATTESTER_UNSLASHED = attester_status.FLAG_PREV_TARGET_ATTESTER_UNSLASHED;
const FLAG_UNSLASHED = attester_status.FLAG_UNSLASHED;
const hasMarkers = attester_status.hasMarkers;

const c = @import("constants");
const FAR_FUTURE_EPOCH = c.FAR_FUTURE_EPOCH;
const MIN_ACTIVATION_BALANCE = preset.MIN_ACTIVATION_BALANCE;

const computeBaseRewardPerIncrement = @import("../utils/sync_committee.zig").computeBaseRewardPerIncrement;
const processPendingAttestations = @import("../epoch/process_pending_attestations.zig").processPendingAttestations;
const hasTargetUnslashedBalances = @import("../utils/target_unslashed_balance.zig").hasTargetUnslashedBalances;
const Node = @import("persistent_merkle_tree").Node;
const vfc = @import("./validator_flat_cache.zig");
const validator_chunks = @import("../utils/validator_chunks.zig");
const ValidatorFlatCache = vfc.ValidatorFlatCache;
const EpochShufflingRc = @import("../utils/epoch_shuffling.zig").EpochShufflingRc;
const EpochShuffling = @import("../utils/epoch_shuffling.zig").EpochShuffling;

const BoolArray = std.ArrayList(bool);
const UsizeArray = std.ArrayList(usize);
const U8Array = std.ArrayList(u8);
const U16Array = std.ArrayList(u16);
const U64Array = std.ArrayList(u64);

const max_effective_balance_electra_increments: u16 = preset.MAX_EFFECTIVE_BALANCE_ELECTRA / preset.EFFECTIVE_BALANCE_INCREMENT;
const min_activation_balance_increments: u16 = preset.MIN_ACTIVATION_BALANCE / preset.EFFECTIVE_BALANCE_INCREMENT;

/// A tail buffer data structure which provides a view on a borrowed base slice
/// and a fixed growable tail for validators added during epoch processing.
///
/// Provides validator-indexed effective balance limits, in EFFECTIVE_BALANCE_INCREMENT units.
///
/// NOTE: This data structure is useful for views on large arrays with a small,
/// upper-limit on array growth. The tail avoids reallocating the process-global
/// reused cache.
const EffectiveBalanceLimits = struct {
    /// An immutable view on the base array.
    base: []const u16,
    /// Growth is bounded by the pending deposits that an epoch transition processes.
    tail: [MAX_VALIDATORS_ADDED_PER_EPOCH]u16 = undefined,
    tail_len: usize = 0,

    /// Appends the limit for a validator added during epoch processing.
    ///
    /// Asserts that the fixed tail has remaining capacity.
    fn append(self: *EffectiveBalanceLimits, value: u16) void {
        std.debug.assert(self.tail_len < self.tail.len);
        self.tail[self.tail_len] = value;
        self.tail_len += 1;
    }

    /// Returns a validator's limit from the borrowed base or fixed tail.
    ///
    /// The index must be within the combined logical length.
    fn get(self: *const EffectiveBalanceLimits, validator_index: usize) u16 {
        if (validator_index < self.base.len) return self.base[validator_index];

        const tail_index = validator_index - self.base.len;
        std.debug.assert(tail_index < self.tail_len);
        return self.tail[tail_index];
    }
};

const IzarEpochData = @import("izar_epoch_data.zig").IzarEpochData;

const ValidatorActivation = struct {
    validator_index: ValidatorIndex,
    activation_eligibility_epoch: Epoch,
};

const ValidatorActivationList = std.ArrayList(ValidatorActivation);

/// Effective balance increments of unslashed validators, summed per attester flag.
const UnslashedStakes = struct {
    prev_source: u64 = 0,
    prev_target: u64 = 0,
    prev_head: u64 = 0,
    curr_target: u64 = 0,

    const FLAG_CURR_TARGET_UNSLASHED = FLAG_CURR_TARGET_ATTESTER | FLAG_UNSLASHED;

    /// Wrapping adds keep the per-validator loop branch-free and vectorizable. They never wrap:
    /// `init` caps the validator count at 2^32, so each sum of u16 increments stays below 2^48.
    fn add(self: *UnslashedStakes, flag: u8, effective_balance_by_increment: u16) void {
        const increment: u64 = effective_balance_by_increment;
        self.prev_source +%= increment * @intFromBool(hasMarkers(flag, FLAG_PREV_SOURCE_ATTESTER_UNSLASHED));
        self.prev_target +%= increment * @intFromBool(hasMarkers(flag, FLAG_PREV_TARGET_ATTESTER_UNSLASHED));
        self.prev_head +%= increment * @intFromBool(hasMarkers(flag, FLAG_PREV_HEAD_ATTESTER_UNSLASHED));
        self.curr_target +%= increment * @intFromBool(hasMarkers(flag, FLAG_CURR_TARGET_UNSLASHED));
    }

    fn merge(self: *UnslashedStakes, other: UnslashedStakes) void {
        self.prev_source +%= other.prev_source;
        self.prev_target +%= other.prev_target;
        self.prev_head +%= other.prev_head;
        self.curr_target +%= other.curr_target;
    }
};

/// Inputs and per-validator outputs of the validator scan in `EpochTransitionCache.init`. Chunk
/// tasks run on several threads at once, so each writes only its own index range of the slices.
const ValidatorScan = struct {
    fields: std.MultiArrayList(vfc.ValidatorFields).Slice,
    effective_balance_increments: []const u16,
    /// Null before altair, where participation comes from pending attestations instead.
    previous_epoch_participation: ?[]const u8,
    current_epoch_participation: ?[]const u8,
    prev_epoch: Epoch,
    current_epoch: Epoch,
    slashings_epoch: Epoch,
    ejection_balance: u64,
    is_active_prev: []bool,
    is_active_curr: []bool,
    is_active_next: []bool,
    /// Empty before electra.
    effective_balance_limits: []u16,
    is_post_izar: bool,
    flags: []u8,
    /// A chunk writes its active indices for `current_epoch + 2` from its own start onward.
    next_active: []u32,
    /// A chunk writes the indices that `classifyRegistryCandidate` selects from its own start
    /// onward, so the tasks allocate nothing and the lists are built afterwards in index order.
    registry_candidates: []u32,
    chunk_results: []ValidatorScanChunk,
};

const ValidatorScanChunk = struct {
    total_active_stake_by_increment: u64 = 0,
    unslashed_stakes: UnslashedStakes = .{},
    next_active_count: usize = 0,
    registry_candidate_count: usize = 0,
};

const RegistryCandidate = struct {
    to_slash: bool,
    list: enum { none, activation_queue, activation, eject },
};

inline fn classifyRegistryCandidate(scan: *const ValidatorScan, validator: vfc.ValidatorFields, is_active_curr: bool) RegistryCandidate {
    return .{
        .to_slash = validator.bits.slashed and scan.slashings_epoch == validator.withdrawable_epoch,
        // To optimize process_registry_updates():
        // ```python
        // def is_eligible_for_activation_queue(validator: Validator) -> bool:
        //   return (
        //     validator.activation_eligibility_epoch == FAR_FUTURE_EPOCH
        //     and validator.effective_balance >= MAX_EFFECTIVE_BALANCE # [Modified in Electra]
        //   )
        // ```
        .list = if (validator.activation_eligibility_epoch == FAR_FUTURE_EPOCH and validator.effective_balance >= MIN_ACTIVATION_BALANCE)
            .activation_queue
            // To optimize process_registry_updates():
            // ```python
            // def is_eligible_for_activation(state: BeaconState, validator: Validator) -> bool:
            //   return (
            //     validator.activation_eligibility_epoch <= state.finalized_checkpoint.epoch  # Placement in queue is finalized
            //     and validator.activation_epoch == FAR_FUTURE_EPOCH                          # Has not yet been activated
            //   )
            // ```
            // Here we have to check if `activationEligibilityEpoch <= currentEpoch` instead of finalized checkpoint, because the finalized
            // checkpoint may change during epoch processing at processJustificationAndFinalization(), which is called before processRegistryUpdates().
            // Then in processRegistryUpdates() we will check `activationEligibilityEpoch <= finalityEpoch`. This is to keep the array small.
            //
            // Use `else` since indicesEligibleForActivationQueue + indicesEligibleForActivation are mutually exclusive
        else if (validator.activation_epoch == FAR_FUTURE_EPOCH and validator.activation_eligibility_epoch <= scan.current_epoch)
            .activation
            // To optimize process_registry_updates():
            // ```python
            // if is_active_validator(validator, get_current_epoch(state)) and validator.effective_balance <= EJECTION_BALANCE:
            // ```
            // Adding extra condition `exitEpoch === FAR_FUTURE_EPOCH` to keep the array as small as possible. initiateValidatorExit() will ignore them anyway
            //
            // Use `else` since indicesEligibleForActivationQueue + indicesEligibleForActivation + indicesToEject are mutually exclusive
        else if (is_active_curr and validator.exit_epoch == FAR_FUTURE_EPOCH and validator.effective_balance <= scan.ejection_balance)
            .eject
        else
            .none,
    };
}

fn scanValidatorChunk(scan_ptr: *const ValidatorScan, chunk: validator_chunks.Chunk) void {
    const scan = scan_ptr.*;
    const prev_epoch = scan.prev_epoch;
    const current_epoch = scan.current_epoch;
    const next_epoch = current_epoch + 1;
    // active validator indices for nextShuffling is ready, we want to precalculate for the one after that
    const next_epoch_2 = current_epoch + 2;

    var total_active_stake_by_increment: u64 = 0;
    var unslashed_stakes: UnslashedStakes = .{};
    var next_active_count: usize = 0;
    var registry_candidate_count: usize = 0;
    for (chunk.start..chunk.end) |i| {
        const validator = scan.fields.get(i);
        const activation_epoch = validator.activation_epoch;
        const exit_epoch = validator.exit_epoch;
        const is_active_prev: bool = activation_epoch <= prev_epoch and prev_epoch < exit_epoch;
        const is_active_curr: bool = activation_epoch <= current_epoch and current_epoch < exit_epoch;
        const is_active_next: bool = activation_epoch <= next_epoch and next_epoch < exit_epoch;
        const is_active_next_2: bool = activation_epoch <= next_epoch_2 and next_epoch_2 < exit_epoch;

        var flag: u8 = 0;
        if (!validator.bits.slashed) flag |= FLAG_UNSLASHED;
        // Both active validators and slashed-but-not-yet-withdrawn validators are eligible to receive penalties.
        // This is done to prevent self-slashing from being a way to escape inactivity leaks.
        // TODO: Consider using an array of `eligible ValidatorIndex: number[]`
        if (is_active_prev or (validator.bits.slashed and prev_epoch + 1 < validator.withdrawable_epoch)) {
            flag |= FLAG_ELIGIBLE_ATTESTER;
        }
        if (scan.previous_epoch_participation) |previous_epoch_participation| {
            flag |=
                // checking active status first is required to pass random spec tests in altair
                // in practice, inactive validators will have 0 participation
                // FLAG_PREV are indexes [0,1,2]
                (if (is_active_prev) previous_epoch_participation[i] else 0) |
                // FLAG_CURR are indexes [3,4,5], so shift by 3
                (if (is_active_curr) scan.current_epoch_participation.?[i] << 3 else 0);
            unslashed_stakes.add(flag, scan.effective_balance_increments[i]);
        }

        scan.flags[i] = flag;
        scan.is_active_prev[i] = is_active_prev;
        scan.is_active_curr[i] = is_active_curr;
        scan.is_active_next[i] = is_active_next;
        if (scan.effective_balance_limits.len > 0) {
            scan.effective_balance_limits[i] = if (scan.is_post_izar)
                validator.max_effective_balance_increments
            else if (validator.bits.compounding)
                max_effective_balance_electra_increments
            else
                min_activation_balance_increments;
        }

        if (is_active_curr) {
            total_active_stake_by_increment += scan.effective_balance_increments[i];
        }

        const candidate = classifyRegistryCandidate(&scan, validator, is_active_curr);
        if (candidate.to_slash or candidate.list != .none) {
            scan.registry_candidates[chunk.start + registry_candidate_count] = @intCast(i);
            registry_candidate_count += 1;
        }

        if (is_active_next_2) {
            scan.next_active[chunk.start + next_active_count] = @intCast(i);
            next_active_count += 1;
        }
    }

    scan.chunk_results[chunk.index] = .{
        .total_active_stake_by_increment = total_active_stake_by_increment,
        .unslashed_stakes = unslashed_stakes,
        .next_active_count = next_active_count,
        .registry_candidate_count = registry_candidate_count,
    };
}

const ShufflingJob = struct {
    const Error = Allocator.Error || @import("swap_or_not_shuffle").ShufflingError || std.Io.Cancelable;

    io: std.Io,
    future: std.Io.Future(Error!Result),

    const Result = struct {
        shuffling: *EpochShuffling,
        duration: std.Io.Duration,
    };

    fn worker(allocator: Allocator, io: std.Io, seed: [32]u8, epoch: Epoch, active_indices: []u32) Error!Result {
        errdefer allocator.free(active_indices);

        const timer = time.start(io);
        const shuffling = try EpochShuffling.init(allocator, io, seed, epoch, active_indices);
        return .{ .shuffling = shuffling, .duration = time.since(io, timer) };
    }

    fn start(allocator: Allocator, io: std.Io, seed: [32]u8, epoch: Epoch, active_indices: []u32) @This() {
        return .{
            .io = io,
            .future = std.Io.async(io, worker, .{ allocator, io, seed, epoch, active_indices }),
        };
    }

    fn join(self: *@This()) !*EpochShuffling {
        const result = try self.future.await(self.io);
        metrics.state_transition.epoch_shuffling_job.observe(time.durationSeconds(result.duration));
        return result.shuffling;
    }

    fn cancel(self: *@This()) void {
        const result = self.future.cancel(self.io) catch return;
        metrics.state_transition.epoch_shuffling_job.observe(time.durationSeconds(result.duration));
        result.shuffling.deinit();
    }
};

/// this is a cache that's never gc'd, it is used to store data that is reused across multiple epochs
const ReusedEpochTransitionCache = struct {
    allocator: Allocator,
    is_active_prev_epoch: BoolArray,
    is_active_current_epoch: BoolArray,
    is_active_next_epoch: BoolArray,

    proposer_indices: UsizeArray,
    inclusion_delays: UsizeArray,

    flags: U8Array,

    next_epoch_shuffling_active_validator_indices: std.ArrayList(u32),
    /// Per-validator index scratch for the chunked epoch steps, with the same spare tail as
    /// balances_buffer for validators that processPendingDeposits appends.
    index_scratch: std.ArrayList(u32),
    /// One count per validator chunk for the chunked epoch steps, with the same spare tail as
    /// index_scratch.
    chunk_counts: UsizeArray,

    effective_balance_limit_arr: U16Array,

    previous_epoch_participation: U8Array,
    current_epoch_participation: U8Array,
    validator_scratch: U64Array,
    penalties: U64Array,
    slashing_penalties: U64Array,
    /// Spare MAX_VALIDATORS_ADDED_PER_EPOCH slots for the balances processPendingDeposits appends.
    balances_buffer: U64Array,

    /// Holds a ref into the node pool. Teardown this struct before the pool.
    validator_flat_cache: ValidatorFlatCache,

    pub fn init(self: *ReusedEpochTransitionCache, allocator: Allocator, pool: *Node.Pool, validator_count: usize) !void {
        self.allocator = allocator;
        self.validator_flat_cache = ValidatorFlatCache.init(allocator, pool);
        self.is_active_prev_epoch = try BoolArray.initCapacity(allocator, validator_count);
        errdefer self.is_active_prev_epoch.deinit(allocator);
        self.is_active_current_epoch = try BoolArray.initCapacity(allocator, validator_count);
        errdefer self.is_active_current_epoch.deinit(allocator);
        self.is_active_next_epoch = try BoolArray.initCapacity(allocator, validator_count);
        errdefer self.is_active_next_epoch.deinit(allocator);
        self.proposer_indices = .empty;
        self.inclusion_delays = .empty;
        self.flags = try U8Array.initCapacity(allocator, validator_count);
        errdefer self.flags.deinit(allocator);
        self.next_epoch_shuffling_active_validator_indices = try std.ArrayList(u32).initCapacity(allocator, validator_count);
        errdefer self.next_epoch_shuffling_active_validator_indices.deinit(allocator);
        self.index_scratch = try std.ArrayList(u32).initCapacity(
            allocator,
            validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH,
        );
        errdefer self.index_scratch.deinit(allocator);
        self.chunk_counts = try UsizeArray.initCapacity(
            allocator,
            validator_chunks.count(validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH),
        );
        errdefer self.chunk_counts.deinit(allocator);
        self.effective_balance_limit_arr = .empty;
        self.previous_epoch_participation = .empty;
        self.current_epoch_participation = .empty;
        self.validator_scratch = try U64Array.initCapacity(allocator, validator_count);
        errdefer self.validator_scratch.deinit(allocator);
        self.penalties = try U64Array.initCapacity(allocator, validator_count);
        errdefer self.penalties.deinit(allocator);
        self.slashing_penalties = .empty;
        self.balances_buffer = try U64Array.initCapacity(
            allocator,
            validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH,
        );
    }

    pub fn resize(self: *ReusedEpochTransitionCache, validator_count: usize) !void {
        try self.is_active_prev_epoch.resize(self.allocator, validator_count);
        try self.is_active_current_epoch.resize(self.allocator, validator_count);
        try self.is_active_next_epoch.resize(self.allocator, validator_count);
        try self.flags.resize(self.allocator, validator_count);
        try self.next_epoch_shuffling_active_validator_indices.resize(self.allocator, validator_count);
        try self.index_scratch.resize(
            self.allocator,
            validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH,
        );
        try self.chunk_counts.resize(
            self.allocator,
            validator_chunks.count(validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH),
        );
        try self.validator_scratch.resize(self.allocator, validator_count);
        try self.penalties.resize(self.allocator, validator_count);
        try self.balances_buffer.resize(
            self.allocator,
            validator_count + MAX_VALIDATORS_ADDED_PER_EPOCH,
        );
    }

    pub fn deinit(self: *ReusedEpochTransitionCache) void {
        self.validator_flat_cache.deinit();
        self.is_active_prev_epoch.deinit(self.allocator);
        self.is_active_current_epoch.deinit(self.allocator);
        self.is_active_next_epoch.deinit(self.allocator);
        self.proposer_indices.deinit(self.allocator);
        self.inclusion_delays.deinit(self.allocator);
        self.flags.deinit(self.allocator);
        self.next_epoch_shuffling_active_validator_indices.deinit(self.allocator);
        self.index_scratch.deinit(self.allocator);
        self.chunk_counts.deinit(self.allocator);
        self.effective_balance_limit_arr.deinit(self.allocator);
        self.previous_epoch_participation.deinit(self.allocator);
        self.current_epoch_participation.deinit(self.allocator);
        self.validator_scratch.deinit(self.allocator);
        self.penalties.deinit(self.allocator);
        self.slashing_penalties.deinit(self.allocator);
        self.balances_buffer.deinit(self.allocator);
        self.* = undefined;
    }
};

threadlocal var _reused_cache: ?*ReusedEpochTransitionCache = null;

fn getReusedEpochTransitionCache(
    allocator: Allocator,
    pool: *Node.Pool,
    validator_count: usize,
) !*ReusedEpochTransitionCache {
    if (_reused_cache) |cache| {
        std.debug.assert(cache.validator_flat_cache.pool == pool);
        try cache.resize(validator_count);
        return cache;
    }
    _reused_cache = try allocator.create(ReusedEpochTransitionCache);
    errdefer {
        allocator.destroy(_reused_cache.?);
        _reused_cache = null;
    }
    try _reused_cache.?.init(allocator, pool, validator_count);
    try _reused_cache.?.resize(validator_count);
    return _reused_cache.?;
}

/// Callers must exclude cache initialization and use until teardown returns.
pub fn deinitReusedEpochTransitionCache() void {
    if (_reused_cache) |cache| {
        const allocator = cache.allocator;
        cache.deinit();
        allocator.destroy(cache);
        _reused_cache = null;
    }
}

/// Drops this thread's reference to the validators tree of the last epoch transition. A fork upgrade that rewrites
/// every validator record would otherwise keep the whole old tree alive until the next epoch transition.
pub fn releaseReusedValidatorTree() void {
    if (_reused_cache) |cache| cache.validator_flat_cache.invalidate();
}

/// Borrows thread-local buffers. Callers must serialize cache lifetimes within each thread from
/// `init` through `deinit` and exclude `deinitReusedEpochTransitionCache` throughout.
pub const EpochTransitionCache = struct {
    /// Allocator used for cache-owned lists.
    allocator: Allocator,
    prev_epoch: Epoch,
    current_epoch: Epoch,
    total_active_stake_by_increment: u64,
    base_reward_per_increment: u64,
    prev_epoch_unslashed_stake_source_by_increment: u64,
    prev_epoch_unslashed_stake_target_by_increment: u64,
    prev_epoch_unslashed_stake_head_by_increment: u64,
    curr_epoch_unslashed_target_stake_by_increment: u64,
    indices_to_slash: std.ArrayList(ValidatorIndex),
    indices_eligible_for_activation_queue: std.ArrayList(ValidatorIndex),
    indices_eligible_for_activation: std.ArrayList(ValidatorIndex),
    indices_to_eject: std.ArrayList(ValidatorIndex),
    // this is borrowed from ReusedEpochTransitionCache
    proposer_indices: []const usize,
    // phase0 only
    inclusion_delays: []const usize,
    // this is borrowed from ReusedEpochTransitionCache
    flags: []const u8,
    effective_balance_limits: EffectiveBalanceLimits,
    /// Shared by processInactivityUpdates() and getRewardsAndPenalties(). Holds the previous step's
    /// values, so each step overwrites it before reading.
    validator_scratch: []u64,
    /// Index scratch for the chunked epoch steps, overwritten by each step like validator_scratch.
    /// Covers the validators processPendingDeposits appends.
    index_scratch: []u32,
    /// One count per validator chunk, overwritten by each step like index_scratch. Covers the
    /// validators processPendingDeposits appends.
    chunk_counts: []usize,
    penalties: []u64,
    slashing_penalties: []u64,
    balances_buffer: []u64,
    /// Backed by balances_buffer, so allocator-taking methods are illegal on this list.
    balances: ?U64Array,
    next_shuffling_active_indices: []const u32,
    next_shuffling: ?*EpochShufflingRc,
    shuffling_job: ?ShufflingJob,
    next_epoch_total_active_balance_by_increment: u64,
    // these are borrowed from ReusedEpochTransitionCache
    is_active_prev_epoch: []const bool,
    is_active_curr_epoch: []const bool,
    is_active_next_epoch: []const bool,
    /// The attesting sets from Izar, which take the place of the active validators
    izar: ?IzarEpochData,
    /// From Izar: the total active stake of the next epoch, all active validators, which the base
    /// reward follows. Updated in processEffectiveBalanceUpdates.
    next_epoch_total_active_stake_by_increment: u64,
    /// From Izar: the stake of the next epoch's core, which its churn limits are shares of. Updated in
    /// processEffectiveBalanceUpdates.
    next_epoch_total_core_balance_by_increment: u64,

    pub fn appendEffectiveBalanceLimit(self: *EpochTransitionCache, limit: u64) void {
        self.effective_balance_limits.append(@intCast(limit / preset.EFFECTIVE_BALANCE_INCREMENT));
    }

    pub fn getEffectiveBalanceLimit(self: *const EpochTransitionCache, validator_index: usize) u64 {
        return @as(u64, self.effective_balance_limits.get(validator_index)) * preset.EFFECTIVE_BALANCE_INCREMENT;
    }

    // this is the same to beforeProcessEpoch in typesript version
    pub fn init(
        allocator: Allocator,
        io: std.Io,
        config: *const BeaconConfig,
        epoch_cache: *EpochCache,
        state: *AnyBeaconState,
    ) !EpochTransitionCache {
        return initWithDiagnostics(allocator, io, config, epoch_cache, state, null);
    }

    pub fn initWithDiagnostics(
        allocator: Allocator,
        io: std.Io,
        config: *const BeaconConfig,
        epoch_cache: *EpochCache,
        state: *AnyBeaconState,
        diag: ?*Diagnostics,
    ) !EpochTransitionCache {
        const fork_seq = state.forkSeq();
        const current_epoch = epoch_cache.epoch;
        const prev_epoch = epoch_cache.getPreviousShuffling().epoch;

        const slashings_epoch = current_epoch + @divFloor(preset.EPOCHS_PER_SLASHINGS_VECTOR, 2);

        var indices_to_slash: std.ArrayList(ValidatorIndex) = .empty;
        errdefer indices_to_slash.deinit(allocator);

        var indices_eligible_for_activation_queue: std.ArrayList(ValidatorIndex) = .empty;
        errdefer indices_eligible_for_activation_queue.deinit(allocator);

        // we will extract indices_eligible_for_activation from validator_activation_list later
        var validator_activation_list: ValidatorActivationList = .empty;
        defer validator_activation_list.deinit(allocator);

        var indices_to_eject: std.ArrayList(ValidatorIndex) = .empty;
        errdefer indices_to_eject.deinit(allocator);

        var total_active_stake_by_increment: u64 = 0;
        var validators_view = try state.validators();
        try validators_view.commit();
        const validator_count = try validators_view.length();
        if (validator_count > std.math.maxInt(u32)) try Diagnostics.fail(
            diag,
            error.InvalidValidatorCount,
            "epoch={d} maximum={d} actual={d}",
            .{ current_epoch, std.math.maxInt(u32), validator_count },
        );

        var reused_cache = try getReusedEpochTransitionCache(
            allocator,
            state.nodePool(),
            validator_count,
        );
        const validator_flat_cache = &reused_cache.validator_flat_cache;
        switch (validators_view.inner) {
            inline else => |view| {
                const Validators = @TypeOf(view.*).SszType;
                errdefer Diagnostics.fallback(
                    diag,
                    "operation=sync_validator_cache validators={d} limit={d}",
                    .{ validator_count, Validators.limit },
                );
                try validator_flat_cache.sync(Validators, view.getRoot(), validator_count);
            },
        }

        // Clone before being mutated in processEffectiveBalanceUpdates
        try epoch_cache.beforeEpochTransition();

        const effective_balances_by_increments = epoch_cache.getEffectiveBalanceIncrements().items;

        if (fork_seq.gte(.electra)) {
            try reused_cache.effective_balance_limit_arr.resize(reused_cache.allocator, validator_count);
        }
        if (fork_seq.gte(.altair)) {
            try reused_cache.previous_epoch_participation.resize(reused_cache.allocator, validator_count);
            try reused_cache.current_epoch_participation.resize(reused_cache.allocator, validator_count);

            var previous_epoch_participation_view = try state.previousEpochParticipation();
            _ = try previous_epoch_participation_view.getAllInto(reused_cache.previous_epoch_participation.items);
            var current_epoch_participation_view = try state.currentEpochParticipation();
            _ = try current_epoch_participation_view.getAllInto(reused_cache.current_epoch_participation.items);
        }

        const chunk_results = try allocator.alloc(ValidatorScanChunk, validator_chunks.count(validator_count));
        defer allocator.free(chunk_results);

        const cached_fields = validator_flat_cache.fields.slice();
        const scan: ValidatorScan = .{
            .fields = cached_fields,
            .effective_balance_increments = effective_balances_by_increments[0..validator_count],
            .previous_epoch_participation = if (fork_seq.gte(.altair)) reused_cache.previous_epoch_participation.items[0..validator_count] else null,
            .current_epoch_participation = if (fork_seq.gte(.altair)) reused_cache.current_epoch_participation.items[0..validator_count] else null,
            .prev_epoch = prev_epoch,
            .current_epoch = current_epoch,
            .slashings_epoch = slashings_epoch,
            .ejection_balance = config.chain.EJECTION_BALANCE,
            .is_active_prev = reused_cache.is_active_prev_epoch.items[0..validator_count],
            .is_active_curr = reused_cache.is_active_current_epoch.items[0..validator_count],
            .is_active_next = reused_cache.is_active_next_epoch.items[0..validator_count],
            .effective_balance_limits = if (fork_seq.gte(.electra)) reused_cache.effective_balance_limit_arr.items[0..validator_count] else &.{},
            .is_post_izar = fork_seq.gte(.izar),
            .flags = reused_cache.flags.items[0..validator_count],
            .next_active = reused_cache.next_epoch_shuffling_active_validator_indices.items[0..validator_count],
            .registry_candidates = reused_cache.index_scratch.items[0..validator_count],
            .chunk_results = chunk_results,
        };

        try validator_chunks.run(io, validator_count, &scan, scanValidatorChunk);

        // Merging in chunk order keeps every list in ascending validator index order.
        var scan_unslashed_stakes: UnslashedStakes = .{};
        var next_epoch_shuffling_active_indices_length: usize = 0;
        for (chunk_results, 0..) |result, chunk_index| {
            const chunk = validator_chunks.at(validator_count, chunk_index);
            total_active_stake_by_increment += result.total_active_stake_by_increment;
            scan_unslashed_stakes.merge(result.unslashed_stakes);

            @memmove(
                scan.next_active[next_epoch_shuffling_active_indices_length..][0..result.next_active_count],
                scan.next_active[chunk.start..][0..result.next_active_count],
            );
            next_epoch_shuffling_active_indices_length += result.next_active_count;

            for (scan.registry_candidates[chunk.start..][0..result.registry_candidate_count]) |index| {
                const validator = cached_fields.get(index);
                const candidate = classifyRegistryCandidate(&scan, validator, scan.is_active_curr[index]);
                if (candidate.to_slash) try indices_to_slash.append(allocator, index);
                switch (candidate.list) {
                    .none => {},
                    .activation_queue => try indices_eligible_for_activation_queue.append(allocator, index),
                    .activation => try validator_activation_list.append(allocator, .{
                        .validator_index = index,
                        .activation_eligibility_epoch = validator.activation_eligibility_epoch,
                    }),
                    .eject => try indices_to_eject.append(allocator, index),
                }
            }
        }

        var izar: ?IzarEpochData = null;
        errdefer if (izar) |*data| data.deinit(allocator);
        if (fork_seq == .izar) {
            izar = try IzarEpochData.init(
                allocator,
                try state.tryCastToFork(.izar),
                cached_fields,
                effective_balances_by_increments[0..validator_count],
                scan.previous_epoch_participation.?,
                scan.current_epoch_participation.?,
                prev_epoch,
                current_epoch,
                scan.flags,
                scan.is_active_prev,
                scan.is_active_curr,
            );
            scan_unslashed_stakes = .{};
            for (scan.flags, effective_balances_by_increments[0..validator_count]) |flag, increment| {
                scan_unslashed_stakes.add(flag, increment);
            }
        }

        // no need to trigger async build as zig should be fast enough

        // typescript: only the first `activeValidatorCount` elements are copied to `activeIndices`
        // here in zig we simply return a slice, consumer only borrows this slice and need to allocate a separate array for the next shuffling computation
        const next_shuffling_active_indices = reused_cache.next_epoch_shuffling_active_validator_indices.items[0..next_epoch_shuffling_active_indices_length];

        if (total_active_stake_by_increment < 1) {
            total_active_stake_by_increment = 1;
        }

        // SPEC: function getBaseRewardPerIncrement()
        const base_reward_per_increment = computeBaseRewardPerIncrement(total_active_stake_by_increment);

        // To optimize process_registry_updates():
        // order by sequence of activationEligibilityEpoch setting and then index
        const sort_fn = struct {
            pub fn sort(_: void, a: ValidatorActivation, b: ValidatorActivation) bool {
                // sort by activationEligibilityEpoch first, then by index
                if (a.activation_eligibility_epoch != b.activation_eligibility_epoch) {
                    return a.activation_eligibility_epoch < b.activation_eligibility_epoch;
                }
                return a.validator_index < b.validator_index;
            }
        }.sort;
        std.mem.sort(ValidatorActivation, validator_activation_list.items, {}, sort_fn);

        var unslashed_stakes: UnslashedStakes = .{};
        if (fork_seq == ForkSeq.phase0) {
            const fork_state = try state.tryCastToFork(.phase0);
            try reused_cache.proposer_indices.resize(reused_cache.allocator, validator_count);
            // in typescript we prefill with -1 as unset value, in zig we use  validator_count
            @memset(reused_cache.proposer_indices.items, validator_count);
            try reused_cache.inclusion_delays.resize(reused_cache.allocator, validator_count);
            @memset(reused_cache.inclusion_delays.items, 0);

            var previous_epoch_pending_attestations_view = try state.previousEpochPendingAttestations();
            const previous_epoch_pending_attestations = try previous_epoch_pending_attestations_view.getAllReadonlyValues(allocator);
            defer {
                for (previous_epoch_pending_attestations) |*att| {
                    types.phase0.PendingAttestation.value.deinit(allocator, att);
                }
                allocator.free(previous_epoch_pending_attestations);
            }
            var current_epoch_pending_attestations_view = try state.currentEpochPendingAttestations();
            const current_epoch_pending_attestations = try current_epoch_pending_attestations_view.getAllReadonlyValues(allocator);
            defer {
                for (current_epoch_pending_attestations) |*att| {
                    types.phase0.PendingAttestation.value.deinit(allocator, att);
                }
                allocator.free(current_epoch_pending_attestations);
            }

            try processPendingAttestations(
                .phase0,
                allocator,
                epoch_cache,
                fork_state,
                reused_cache.proposer_indices.items,
                validator_count,
                reused_cache.inclusion_delays.items,
                reused_cache.flags.items,
                previous_epoch_pending_attestations,
                prev_epoch,
                FLAG_PREV_SOURCE_ATTESTER,
                FLAG_PREV_TARGET_ATTESTER,
                FLAG_PREV_HEAD_ATTESTER,
                diag,
            );
            try processPendingAttestations(
                .phase0,
                allocator,
                epoch_cache,
                fork_state,
                reused_cache.proposer_indices.items,
                validator_count,
                reused_cache.inclusion_delays.items,
                reused_cache.flags.items,
                current_epoch_pending_attestations,
                current_epoch,
                FLAG_CURR_SOURCE_ATTESTER,
                FLAG_CURR_TARGET_ATTESTER,
                FLAG_CURR_HEAD_ATTESTER,
                diag,
            );

            for (0..validator_count) |i| {
                unslashed_stakes.add(reused_cache.flags.items[i], effective_balances_by_increments[i]);
            }
        } else {
            unslashed_stakes = scan_unslashed_stakes;
        }

        if (hasTargetUnslashedBalances(fork_seq)) {
            if (epoch_cache.current_target_unslashed_balance_increments != unslashed_stakes.curr_target) {
                try metrics.state_transition.progressive_balances_mismatches.incr(.{ .target = .current });
                epoch_cache.current_target_unslashed_balance_increments = unslashed_stakes.curr_target;
            }
            if (epoch_cache.previous_target_unslashed_balance_increments != unslashed_stakes.prev_target) {
                try metrics.state_transition.progressive_balances_mismatches.incr(.{ .target = .previous });
                epoch_cache.previous_target_unslashed_balance_increments = unslashed_stakes.prev_target;
            }
        }

        // As per spec of `get_total_balance`:
        // EFFECTIVE_BALANCE_INCREMENT Gwei minimum to avoid divisions by zero.
        // Math safe up to ~10B ETH, afterwhich this overflows uint64.
        unslashed_stakes.prev_source = @max(unslashed_stakes.prev_source, 1);
        unslashed_stakes.prev_target = @max(unslashed_stakes.prev_target, 1);
        unslashed_stakes.prev_head = @max(unslashed_stakes.prev_head, 1);
        unslashed_stakes.curr_target = @max(unslashed_stakes.curr_target, 1);

        // zig specific map function similar to "indicesEligibleForActivation.map(({validatorIndex}) => validatorIndex)"
        var indices_eligible_for_activation = try std.ArrayList(ValidatorIndex).initCapacity(allocator, validator_activation_list.items.len);
        errdefer indices_eligible_for_activation.deinit(allocator);
        for (validator_activation_list.items) |activation| {
            try indices_eligible_for_activation.append(allocator, activation.validator_index);
        }

        // Resizing to zero clears the previous epoch's length while retaining capacity.
        try reused_cache.slashing_penalties.resize(reused_cache.allocator, indices_to_slash.items.len);

        return .{
            .allocator = allocator,
            .prev_epoch = prev_epoch,
            .current_epoch = current_epoch,
            .total_active_stake_by_increment = total_active_stake_by_increment,
            .base_reward_per_increment = base_reward_per_increment,
            .prev_epoch_unslashed_stake_source_by_increment = unslashed_stakes.prev_source,
            .prev_epoch_unslashed_stake_target_by_increment = unslashed_stakes.prev_target,
            .prev_epoch_unslashed_stake_head_by_increment = unslashed_stakes.prev_head,
            .curr_epoch_unslashed_target_stake_by_increment = unslashed_stakes.curr_target,
            .indices_to_slash = indices_to_slash,
            .indices_eligible_for_activation_queue = indices_eligible_for_activation_queue,
            .indices_eligible_for_activation = indices_eligible_for_activation,
            .indices_to_eject = indices_to_eject,
            .next_shuffling_active_indices = next_shuffling_active_indices,
            .next_shuffling = null,
            .shuffling_job = null,
            // to be updated in processEffectiveBalanceUpdates
            .next_epoch_total_active_balance_by_increment = 0,
            .is_active_prev_epoch = reused_cache.is_active_prev_epoch.items,
            .is_active_curr_epoch = reused_cache.is_active_current_epoch.items,
            .is_active_next_epoch = reused_cache.is_active_next_epoch.items,
            .proposer_indices = reused_cache.proposer_indices.items,
            .inclusion_delays = reused_cache.inclusion_delays.items,
            .flags = reused_cache.flags.items,
            .effective_balance_limits = .{ .base = reused_cache.effective_balance_limit_arr.items },
            .validator_scratch = reused_cache.validator_scratch.items,
            .index_scratch = reused_cache.index_scratch.items,
            .chunk_counts = reused_cache.chunk_counts.items,
            .penalties = reused_cache.penalties.items,
            .slashing_penalties = reused_cache.slashing_penalties.items,
            .balances_buffer = reused_cache.balances_buffer.items,
            // Will be assigned in processRewardsAndPenalties()
            .balances = null,
            .izar = izar,
            .next_epoch_total_active_stake_by_increment = 0,
            .next_epoch_total_core_balance_by_increment = 0,
        };
    }

    pub fn startShuffling(self: *EpochTransitionCache, allocator: Allocator, io: std.Io, seed: [32]u8, epoch: Epoch) !void {
        std.debug.assert(self.shuffling_job == null);
        const active_indices = try allocator.alloc(u32, self.next_shuffling_active_indices.len);
        @memmove(active_indices, self.next_shuffling_active_indices);
        self.shuffling_job = ShufflingJob.start(allocator, io, seed, epoch, active_indices);
    }

    pub fn joinShuffling(self: *EpochTransitionCache, diag: ?*Diagnostics) !*EpochShuffling {
        var job = self.shuffling_job orelse try Diagnostics.fail(diag, error.ShufflingJobNotStarted, "cache_epoch={d}", .{self.current_epoch});
        self.shuffling_job = null;
        errdefer Diagnostics.fallback(
            diag,
            "operation=shuffle_validators cache_epoch={d} active_validators={d}",
            .{ self.current_epoch, self.next_shuffling_active_indices.len },
        );
        return job.join();
    }

    pub fn deinit(self: *EpochTransitionCache) void {
        if (self.izar) |*data| data.deinit(self.allocator);
        if (self.next_shuffling) |next_shuffling| next_shuffling.unref();
        if (self.shuffling_job) |*job| job.cancel();
        // no need to deinit proposer_indices and inclusion_delays as they are from reused_cache
        // no need to deinit below as they are from reused_cache
        // self.flags.deinit();
        // self.is_active_prev_epoch.deinit();
        // self.is_active_curr_epoch.deinit();
        // self.is_active_next_epoch.deinit();
        self.indices_to_slash.deinit(self.allocator);
        self.indices_eligible_for_activation_queue.deinit(self.allocator);
        self.indices_eligible_for_activation.deinit(self.allocator);
        self.indices_to_eject.deinit(self.allocator);
    }
};

test {
    _ = @import("epoch_transition_cache_test.zig");
    _ = @import("validator_flat_cache.zig");
    _ = @import("../utils/validator_chunks.zig");
}
