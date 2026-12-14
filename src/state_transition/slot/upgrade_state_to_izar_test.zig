const std = @import("std");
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
const getConfig = @import("../test_utils/generate_state.zig").getConfig;
const interopPubkeysCached = @import("../test_utils/interop_pubkeys.zig").interopPubkeysCached;
const processSlots = @import("../state_transition.zig").processSlots;
const deinitReusedEpochTransitionCache = @import("../cache/epoch_transition_cache.zig").deinitReusedEpochTransitionCache;
const isPqPubkeyRegisteredByOther = @import("../utils/heze.zig").isPqPubkeyRegisteredByOther;

const io = std.testing.io;
const upgrade_epoch = 5;
const finalized_epoch = 3;
const finalized_slot = finalized_epoch * preset.SLOTS_PER_EPOCH;
const upgrade_slot = upgrade_epoch * preset.SLOTS_PER_EPOCH;

// Enough registered validators for a committee in every slot after the upgrade
const registered_count = 3 * preset.SLOTS_PER_EPOCH;
const validator_count = registered_count + 6;
// Registered after the finalized slot
const unfinalized_index = registered_count;
// Registered at the finalized slot and overwritten after it
const overwritten_index = registered_count + 1;
const unregistered_index = registered_count + 2;
const slashed_index = registered_count + 3;
const slashed_withdrawable_epoch = upgrade_epoch + 1000;
const exited_index = registered_count + 4;
const exited_exit_epoch = upgrade_epoch - 2;
const exited_withdrawable_epoch = upgrade_epoch + 1;
// Exits after the upgrade epoch on its own
const exiting_index = registered_count + 5;

const registered_builder = 0;
const unfinalized_builder = 1;
const unregistered_builder = 2;
const builder_count = 3;

fn pqData(index: usize) [72]u8 {
    var pq_data: [72]u8 = @splat(0xaa);
    std.mem.writeInt(u64, pq_data[0..8], index, .little);
    @memset(pq_data[36..72], 0xbb);
    std.mem.writeInt(u64, pq_data[36..44], index, .little);
    return pq_data;
}

fn builderPubkey(index: usize) [48]u8 {
    var pubkey: [48]u8 = @splat(0x80);
    pubkey[47] = @intCast(index);
    return pubkey;
}

fn builderPqData(index: usize) [36]u8 {
    var pq_data: [36]u8 = @splat(0xcc);
    pq_data[0] = @intCast(index);
    return pq_data;
}

const Fixture = struct {
    allocator: std.mem.Allocator,
    pool: Node.Pool,
    config: BeaconConfig,
    pubkeys: PubkeyCache,
    validator_pubkeys: [validator_count][48]u8,
    cached: *CachedBeaconState,

    /// A state in the last slot of Heze. Initialized in place because the cached state points into `config` and
    /// `pubkeys`
    fn init(self: *Fixture, allocator: std.mem.Allocator) !void {
        const slot = upgrade_slot - 1;
        self.allocator = allocator;
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 2_000_000 });
        errdefer self.pool.deinit();

        const active_config = if (active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
        self.config = BeaconConfig.init(getConfig(active_config, .izar, upgrade_epoch), c.ZERO_HASH);

        self.pubkeys = PubkeyCache.init(allocator, io);
        errdefer self.pubkeys.deinit();

        const any_state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(any_state);
        any_state.* = try AnyBeaconState.fromValue(allocator, &self.pool, .heze, &ct.heze.BeaconState.default_value);
        errdefer any_state.deinit();
        const state = any_state.castToFork(.heze);
        try state.setSlot(slot);
        try state.setFork(&.{
            .previous_version = self.config.chain.GLOAS_FORK_VERSION,
            .current_version = self.config.chain.HEZE_FORK_VERSION,
            .epoch = 0,
        });
        const finalized_checkpoint: ct.phase0.Checkpoint.Type = .{ .epoch = finalized_epoch, .root = @splat(0x11) };
        try state.inner.setValue("finalized_checkpoint", &finalized_checkpoint);

        try interopPubkeysCached(validator_count, &self.validator_pubkeys);
        var validators = try state.validators();
        var balances = try state.balances();
        var previous_participation = try state.previousEpochParticipation();
        var current_participation = try state.currentEpochParticipation();
        var inactivity_scores = try state.inactivityScores();
        for (0..validator_count) |i| {
            var credentials: [32]u8 = @splat(0);
            credentials[0] = c.COMPOUNDING_WITHDRAWAL_PREFIX;
            var validator = ct.phase0.Validator.default_value;
            validator.pubkey = self.validator_pubkeys[i];
            validator.withdrawal_credentials = credentials;
            validator.effective_balance = 32_000_000_000;
            validator.exit_epoch = c.FAR_FUTURE_EPOCH;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            if (i == slashed_index) {
                validator.slashed = true;
                validator.exit_epoch = upgrade_epoch - 1;
                validator.withdrawable_epoch = slashed_withdrawable_epoch;
            } else if (i == exited_index) {
                validator.exit_epoch = exited_exit_epoch;
                validator.withdrawable_epoch = exited_withdrawable_epoch;
            } else if (i == exiting_index) {
                validator.exit_epoch = upgrade_epoch + 3;
                validator.withdrawable_epoch = upgrade_epoch + 3 + self.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;
            }
            try validators.pushValue(&validator);
            try balances.push(32_000_000_000);
            try previous_participation.push(0);
            try current_participation.push(0);
            try inactivity_scores.push(0);
        }

        var registrations = try state.inner.get("validator_pq_registrations");
        for (0..registered_count) |i| {
            try registrations.pushValue(&.{ .validator_index = i, .pq_data = pqData(i), .slot = finalized_slot - i % 3 });
        }
        try registrations.pushValue(&.{ .validator_index = unfinalized_index, .pq_data = pqData(unfinalized_index), .slot = finalized_slot + 1 });
        try registrations.pushValue(&.{ .validator_index = overwritten_index, .pq_data = pqData(overwritten_index), .slot = slot - 1 });

        var builders = try state.inner.get("builders");
        for (0..builder_count) |i| {
            var builder = ct.gloas.Builder.default_value;
            builder.pubkey = builderPubkey(i);
            builder.balance = preset.MIN_DEPOSIT_AMOUNT;
            builder.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            try builders.pushValue(&builder);
        }
        var builder_registrations = try state.inner.get("builder_pq_registrations");
        try builder_registrations.pushValue(&.{ .builder_pubkey = builderPubkey(registered_builder), .pq_data = builderPqData(registered_builder), .slot = finalized_slot });
        try builder_registrations.pushValue(&.{ .builder_pubkey = builderPubkey(unfinalized_builder), .pq_data = builderPqData(unfinalized_builder), .slot = finalized_slot + 1 });

        const ptc_window = try allocator.create(ct.heze.PtcWindow.Type);
        defer allocator.destroy(ptc_window);
        for (ptc_window, 0..) |*committee, window_slot| {
            for (committee, 0..) |*member, i| member.* = (window_slot + i) % validator_count;
        }
        try state.inner.setValue("ptc_window", ptc_window);
        try state.commit();

        self.cached = try CachedBeaconState.createCachedBeaconState(
            allocator,
            io,
            any_state,
            .{ .config = &self.config, .pubkey_cache = &self.pubkeys },
            .{ .skip_sync_committee_cache = true, .skip_sync_pubkeys = false },
        );
    }

    fn deinit(self: *Fixture) void {
        deinitReusedEpochTransitionCache();
        self.cached.deinit();
        self.allocator.destroy(self.cached);
        self.pubkeys.deinit();
        self.pool.deinit();
    }

    /// A Heze state in the fork epoch cannot be cached, so the upgrade runs as on a node, at the end of the epoch
    /// transition into the fork epoch
    fn upgrade(self: *Fixture) !void {
        try processSlots(self.allocator, io, self.cached, upgrade_slot, null, null);
        try std.testing.expectEqual(.izar, self.cached.state.forkSeq());
    }
};

fn isRegistered(validator_index: u64) bool {
    return validator_index < registered_count;
}

fn expectPqPubkey(pq_pubkey: *const [36]u8, pubkey: *const [48]u8) !void {
    try std.testing.expectEqualSlices(u8, &@as([12]u8, @splat(0)), pubkey[0..12]);
    try std.testing.expectEqualSlices(u8, pq_pubkey, pubkey[12..48]);
}

test "Izar upgrade gives validators and builders with a finalized PQ registration their PQ public key and exits the others" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const delay = fixture.config.chain.MIN_VALIDATOR_WITHDRAWABILITY_DELAY;

    try fixture.upgrade();
    const state = fixture.cached.state.castToFork(.izar);

    var fork = ct.izar.Fork.default_value;
    try state.inner.getValue(std.testing.allocator, "fork", &fork);
    try std.testing.expectEqualSlices(u8, &fixture.config.chain.HEZE_FORK_VERSION, &fork.previous_version);
    try std.testing.expectEqualSlices(u8, &fixture.config.chain.IZAR_FORK_VERSION, &fork.current_version);
    try std.testing.expectEqual(upgrade_epoch, fork.epoch);

    const validators = try state.validatorsPtrSlice(std.testing.allocator);
    defer std.testing.allocator.free(validators);
    var vrf_roots_view = try state.inner.get("validator_vrf_roots");
    const vrf_roots = try vrf_roots_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(vrf_roots);
    try std.testing.expectEqual(validator_count, validators.len);
    try std.testing.expectEqual(validator_count, vrf_roots.len);

    for (validators, vrf_roots, 0..) |validator, vrf_root, i| {
        if (isRegistered(i)) {
            const pq_data = pqData(i);
            try expectPqPubkey(pq_data[0..36], &validator.pubkey);
            try std.testing.expectEqualSlices(u8, pq_data[36..72], &vrf_root);
            try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, validator.exit_epoch);
            try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, validator.withdrawable_epoch);
        } else {
            try std.testing.expectEqualSlices(u8, &fixture.validator_pubkeys[i], &validator.pubkey);
            try std.testing.expectEqualSlices(u8, &@as([36]u8, @splat(0)), &vrf_root);
        }
    }
    for ([_]usize{ unfinalized_index, overwritten_index, unregistered_index, exiting_index }) |i| {
        try std.testing.expectEqual(upgrade_epoch, validators[i].exit_epoch);
        try std.testing.expectEqual(upgrade_epoch + delay, validators[i].withdrawable_epoch);
    }
    try std.testing.expectEqual(upgrade_epoch - 1, validators[slashed_index].exit_epoch);
    try std.testing.expectEqual(slashed_withdrawable_epoch, validators[slashed_index].withdrawable_epoch);
    try std.testing.expectEqual(exited_exit_epoch, validators[exited_index].exit_epoch);
    try std.testing.expectEqual(exited_withdrawable_epoch, validators[exited_index].withdrawable_epoch);

    var builders_view = try state.inner.get("builders");
    const builders = try builders_view.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(builders);
    try expectPqPubkey(&builderPqData(registered_builder), &builders[registered_builder].pubkey);
    try std.testing.expectEqual(c.FAR_FUTURE_EPOCH, builders[registered_builder].withdrawable_epoch);
    for ([_]usize{ unfinalized_builder, unregistered_builder }) |i| {
        try std.testing.expectEqualSlices(u8, &builderPubkey(i), &builders[i].pubkey);
        try std.testing.expectEqual(upgrade_epoch + fixture.config.chain.MIN_BUILDER_WITHDRAWABILITY_DELAY, builders[i].withdrawable_epoch);
    }
}

test "Izar upgrade computes the duties of the upgrade epoch and the next for the validators that are left" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const epoch_cache = cached.epoch_cache;

    // The epoch transition moves the committees of the last Heze epoch to the front of the window
    const heze_window = try std.testing.allocator.create(ct.heze.PtcWindow.Type);
    defer std.testing.allocator.destroy(heze_window);
    try cached.state.castToFork(.heze).inner.getValue(std.testing.allocator, "ptc_window", heze_window);
    const previous_committees = heze_window[preset.SLOTS_PER_EPOCH..][0..preset.SLOTS_PER_EPOCH];
    try std.testing.expectEqual(validator_count - 2, epoch_cache.getActiveIndicesAtEpoch(upgrade_epoch).?.len);

    // A registration request in Heze fills both caches of registrations
    _ = try isPqPubkeyRegisteredByOther(
        .heze,
        io,
        epoch_cache,
        cached.state.castToFork(.heze),
        &cached.pq_registration_positions,
        unregistered_index,
        pqData(unregistered_index)[0..36].*,
    );
    try std.testing.expect(cached.pq_registration_positions.rc != null);
    try std.testing.expect(fixture.pubkeys.pq_registrants.countUnlocked() > 0);

    try fixture.upgrade();
    const state = cached.state.castToFork(.izar);

    for ([_]u64{ upgrade_epoch, upgrade_epoch + 1 }) |epoch| {
        const active_indices = epoch_cache.getActiveIndicesAtEpoch(epoch).?;
        try std.testing.expectEqual(registered_count, active_indices.len);
        for (active_indices) |index| try std.testing.expect(isRegistered(index));
    }
    try std.testing.expectEqual(registered_count * 32, epoch_cache.total_active_balance_increments);

    var proposer_lookahead: [ct.fulu.ProposerLookahead.length]u64 = undefined;
    try state.proposerLookaheadInto(&proposer_lookahead);
    for (proposer_lookahead) |proposer| try std.testing.expect(isRegistered(proposer));

    const window = try std.testing.allocator.create(ct.izar.PtcWindow.Type);
    defer std.testing.allocator.destroy(window);
    try state.inner.getValue(std.testing.allocator, "ptc_window", window);
    for (previous_committees, window[0..preset.SLOTS_PER_EPOCH]) |expected, actual| {
        try std.testing.expectEqualSlices(u64, &expected, &actual);
    }
    for (window[preset.SLOTS_PER_EPOCH..]) |committee| {
        for (committee) |member| try std.testing.expect(isRegistered(member));
    }
    for (epoch_cache.proposers) |proposer| try std.testing.expect(isRegistered(proposer));
    for (epoch_cache.proposers_next_epoch.?) |proposer| try std.testing.expect(isRegistered(proposer));

    try std.testing.expectEqual(null, cached.pq_registration_positions.rc);
    try std.testing.expectEqual(0, fixture.pubkeys.pq_registrants.countUnlocked());
}
