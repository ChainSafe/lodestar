//! Tests for `process_attesting_set_update.zig`.

const std = @import("std");
const Sha256 = std.crypto.hash.sha2.Sha256;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const active_preset = @import("preset").active_preset;
const config_module = @import("config");
const BeaconConfig = config_module.BeaconConfig;
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const Node = @import("persistent_merkle_tree").Node;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const EpochTransitionCache = @import("../cache/epoch_transition_cache.zig").EpochTransitionCache;
const deinitReusedEpochTransitionCache = @import("../cache/epoch_transition_cache.zig").deinitReusedEpochTransitionCache;
const processSlots = @import("../state_transition.zig").processSlots;
const processSlot = @import("../slot/process_slot.zig").processSlot;
const processEpoch = @import("process_epoch.zig").processEpoch;
const attesting_set = @import("../utils/attesting_set.zig");
const TransitionChecker = @import("../test_utils/stratified_committees.zig").TransitionChecker;

const io = std.testing.io;
const eth = 1_000_000_000;
const slots = preset.SLOTS_PER_EPOCH;
const fork_epoch = 5;
/// The state starts in the last slot of the epoch before this one
const start_epoch = 10;

/// A core and an orbit that fill no band and give every slot two committees, of more candidates than the orbit takes
const Sizes = struct { core: u64, orbit: u64, registry: usize };
const sizes: ?Sizes = switch (active_preset) {
    .mainnet => .{ .core = 7171, .orbit = 1029, .registry = 8300 },
    .minimal => .{ .core = 61, .orbit = 23, .registry = 100 },
    else => null,
};

fn hashOf(value: u64) [32]u8 {
    var preimage: [8]u8 = undefined;
    std.mem.writeInt(u64, &preimage, value, .little);
    var digest: [32]u8 = undefined;
    Sha256.hash(&preimage, &digest, .{});
    return digest;
}

fn effectiveBalance(index: usize) u64 {
    return if (index % 5 == 0) 64 * eth else 32 * eth;
}

const Fixture = struct {
    pool: Node.Pool,
    config: BeaconConfig,
    pubkeys: PubkeyCache,
    cached: *CachedBeaconState,

    /// An Izar state in the last slot of the epoch before `start_epoch`, whose validators all attest, with the
    /// attesting sets of its epoch, the one before and the next. Initialized in place because the cached state points
    /// into `config` and `pubkeys`
    fn init(self: *Fixture, allocator: std.mem.Allocator, set_sizes: Sizes) !void {
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 2_000_000 });
        errdefer self.pool.deinit();
        const active_config = if (active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
        self.config = BeaconConfig.init(active_config.merge(.{
            .ALTAIR_FORK_EPOCH = 0,
            .BELLATRIX_FORK_EPOCH = 0,
            .CAPELLA_FORK_EPOCH = 0,
            .DENEB_FORK_EPOCH = 0,
            .ELECTRA_FORK_EPOCH = 0,
            .FULU_FORK_EPOCH = 0,
            .GLOAS_FORK_EPOCH = 0,
            .HEZE_FORK_EPOCH = 0,
            .IZAR_FORK_EPOCH = fork_epoch,
            .CORE_SIZE = set_sizes.core,
            .ORBIT_SIZE = set_sizes.orbit,
        }), c.ZERO_HASH);
        self.pubkeys = PubkeyCache.init(allocator, io);
        errdefer self.pubkeys.deinit();

        const any_state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(any_state);
        any_state.* = try AnyBeaconState.fromValue(allocator, &self.pool, .izar, &ct.izar.BeaconState.default_value);
        errdefer any_state.deinit();
        const state = any_state.castToFork(.izar);
        try state.setSlot(start_epoch * slots - 1);
        try state.setFork(&.{
            .previous_version = self.config.chain.HEZE_FORK_VERSION,
            .current_version = self.config.chain.IZAR_FORK_VERSION,
            .epoch = fork_epoch,
        });
        const finalized: ct.phase0.Checkpoint.Type = .{ .epoch = start_epoch - 3, .root = @splat(0x11) };
        const justified: ct.phase0.Checkpoint.Type = .{ .epoch = start_epoch - 2, .root = @splat(0x22) };
        try state.inner.setValue("finalized_checkpoint", &finalized);
        try state.inner.setValue("previous_justified_checkpoint", &finalized);
        try state.inner.setValue("current_justified_checkpoint", &justified);
        for (0..start_epoch + 2 * preset.ATTESTING_SET_EPOCHS) |e| try state.setRandaoMix(e, &hashOf(e));

        var validators = try state.validators();
        var balances = try state.balances();
        var previous_participation = try state.previousEpochParticipation();
        var current_participation = try state.currentEpochParticipation();
        var inactivity_scores = try state.inactivityScores();
        for (0..set_sizes.registry) |i| {
            var validator = ct.izar.Validator.default_value;
            std.mem.writeInt(u64, validator.pubkey[0..8], i, .little);
            validator.max_effective_balance = 2048 * eth;
            validator.effective_balance = effectiveBalance(i);
            validator.exit_epoch = c.FAR_FUTURE_EPOCH;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            try validators.pushValue(&validator);
            try balances.push(effectiveBalance(i) + (i % 1000) * 100_000);
            try previous_participation.push(0b111);
            try current_participation.push(0b111);
            try inactivity_scores.push(0);
        }

        var lookahead: [ct.fulu.ProposerLookahead.length]u64 = undefined;
        for (&lookahead, 0..) |*proposer, i| proposer.* = (i * 7919) % set_sizes.registry;
        try state.setProposerLookahead(&lookahead);
        const window = try allocator.create(ct.izar.PtcWindow.Type);
        defer allocator.destroy(window);
        for (window, 0..) |*committee, window_slot| {
            for (committee, 0..) |*member, i| member.* = (window_slot * committee.len + i) % set_sizes.registry;
        }
        try state.inner.setValue("ptc_window", window);
        try state.commit();

        // The sets of the state's epoch and the next, and a copy of the first for the epoch before
        try attesting_set.initializeAttestingSets(allocator, &self.config, state, start_epoch - 1);
        var previous = try attesting_set.readAttestingSet(allocator, state, start_epoch - 1);
        defer previous.deinit(allocator);
        const copy: ct.izar.AttestingSet.Type = .{
            .epoch = start_epoch - 2,
            .core = .fromOwnedSlice(previous.core),
            .orbit = .fromOwnedSlice(previous.orbit),
            .orbit_candidate_count = previous.orbit_candidate_count,
        };
        var sets = try state.inner.get("attesting_sets");
        try sets.setValue((start_epoch - 2) % preset.ATTESTING_SET_EPOCHS, &copy);
        try state.commit();

        self.cached = try CachedBeaconState.createCachedBeaconState(
            allocator,
            io,
            any_state,
            .{ .config = &self.config, .pubkey_cache = &self.pubkeys },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = true },
        );
    }

    fn deinit(self: *Fixture) void {
        deinitReusedEpochTransitionCache();
        const allocator = self.cached.allocator;
        self.cached.deinit();
        allocator.destroy(self.cached);
        self.pubkeys.deinit();
        self.pool.deinit();
    }
};

test "Izar committees and payload timeliness committees follow the attesting sets that the epoch transition updates" {
    const set_sizes = sizes orelse return error.SkipZigTest;
    const allocator = std.testing.allocator;
    var fixture: Fixture = undefined;
    try fixture.init(allocator, set_sizes);
    defer fixture.deinit();

    // The window entries of the epoch after next are the first that the transition computes
    var checker: TransitionChecker = .{ .allocator = allocator, .first_ptc_epoch = start_epoch + 1 };
    defer checker.deinit();
    // Until the ring of attesting sets has turned over
    for (0..preset.ATTESTING_SET_EPOCHS + 1) |epochs| {
        if (epochs > 0) try processSlots(allocator, io, fixture.cached, (start_epoch - 1 + epochs) * slots, null, null);
        try checker.check(fixture.cached);

        const epoch = start_epoch - 1 + epochs;
        var set = try attesting_set.readAttestingSet(allocator, fixture.cached.state.castToFork(.izar), epoch + 1);
        defer set.deinit(allocator);
        try std.testing.expectEqual(set_sizes.core, set.core.len);
        try std.testing.expectEqual(set_sizes.orbit, set.orbit.len);
        try std.testing.expectEqual(2, (try checker.committeesAt(fixture.cached.state.castToFork(.izar), epoch + 1)).committees_per_slot);
    }
}

test "afterProcessEpoch takes the next Izar shuffling from the attesting set when the epoch processing left none" {
    const set_sizes = sizes orelse return error.SkipZigTest;
    const allocator = std.testing.allocator;
    var fixture: Fixture = undefined;
    try fixture.init(allocator, set_sizes);
    defer fixture.deinit();
    const cached = fixture.cached;
    const state = cached.state;

    // The epoch transition of processSlots
    try processSlot(io, state);
    var cache = try EpochTransitionCache.init(allocator, io, cached.config, cached.epoch_cache, state);
    defer cache.deinit();
    try processEpoch(.izar, allocator, io, cached.config, cached.epoch_cache, state.castToFork(.izar), &cached.pq_registration_positions, &cache, null);
    try state.setSlot(start_epoch * slots);
    if (cache.next_shuffling) |shuffling| shuffling.unref();
    cache.next_shuffling = null;
    try cached.epoch_cache.afterProcessEpoch(io, state, &cache);
    try cached.epoch_cache.finalProcessEpoch(io, state, null);
    try state.commit();

    var checker: TransitionChecker = .{ .allocator = allocator, .first_ptc_epoch = start_epoch + 1 };
    defer checker.deinit();
    try checker.check(cached);
}
