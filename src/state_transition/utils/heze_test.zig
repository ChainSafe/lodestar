const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const ct = @import("consensus_types");
const c = @import("constants");
const preset = @import("preset").preset;
const config_module = @import("config");
const bls = @import("bls");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const CachedBeaconState = @import("../cache/state_cache.zig").CachedBeaconState;
const PubkeyCache = @import("../cache/pubkey_cache.zig").PubkeyCache;
const PendingConsolidationTargets = @import("../block/pending_consolidation_targets.zig").PendingConsolidationTargets;
const removeValidatorPqRegistration = @import("heze.zig").removeValidatorPqRegistration;
const processValidatorPqRegistrationRequest = @import("../block/process_validator_pq_registration_request.zig").processValidatorPqRegistrationRequest;

const validator_count = 4;
const io = std.testing.io;

fn interopPubkey(index: u64) ![48]u8 {
    var seed: [32]u8 = @splat(0);
    std.mem.writeInt(u64, seed[0..8], index + 1, .little);
    const sk = try bls.SecretKey.keyGen(&seed, &.{});
    return sk.toPublicKey().compress();
}

fn address(validator_index: usize) [20]u8 {
    return @splat(@intCast(0x11 * (validator_index + 1)));
}

fn pqData(pq_pubkey_byte: u8, suffix_byte: u8) [80]u8 {
    var pq_data: [80]u8 = @splat(suffix_byte);
    @memset(pq_data[0..40], pq_pubkey_byte);
    return pq_data;
}

const Fixture = struct {
    allocator: std.mem.Allocator,
    pool: Node.Pool,
    config: config_module.BeaconConfig,
    pubkeys: PubkeyCache,
    validator_pubkeys: [validator_count][48]u8,
    cached: *CachedBeaconState,

    /// Initialized in place because the cached state points into `config` and `pubkeys`
    fn init(self: *Fixture, allocator: std.mem.Allocator) !void {
        self.allocator = allocator;
        self.pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 350_000 });
        errdefer self.pool.deinit();

        const active_config = if (@import("preset").active_preset == .mainnet) config_module.mainnet.chain_config else config_module.minimal.chain_config;
        var chain_config = active_config;
        chain_config.HEZE_FORK_EPOCH = 0;
        self.config = config_module.BeaconConfig.init(chain_config, c.ZERO_HASH);

        self.pubkeys = PubkeyCache.init(allocator, io);
        errdefer self.pubkeys.deinit();

        const any_state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(any_state);
        any_state.* = try AnyBeaconState.fromValue(allocator, &self.pool, .heze, &ct.heze.BeaconState.default_value);
        errdefer any_state.deinit();
        const state = any_state.castToFork(.heze);

        var validators = try state.validators();
        var balances = try state.balances();
        var previous_participation = try state.previousEpochParticipation();
        var current_participation = try state.currentEpochParticipation();
        var inactivity_scores = try state.inactivityScores();
        for (0..validator_count) |i| {
            self.validator_pubkeys[i] = try interopPubkey(i);
            try self.pubkeys.append(io, self.validator_pubkeys[i], @intCast(i));
            var credentials: [32]u8 = @splat(0);
            credentials[0] = c.COMPOUNDING_WITHDRAWAL_PREFIX;
            @memcpy(credentials[12..32], &address(i));
            var validator = ct.phase0.Validator.default_value;
            validator.pubkey = self.validator_pubkeys[i];
            validator.withdrawal_credentials = credentials;
            validator.effective_balance = 32_000_000_000;
            validator.exit_epoch = c.FAR_FUTURE_EPOCH;
            validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
            try validators.pushValue(&validator);
            try balances.push(32_000_000_000);
            try previous_participation.push(0);
            try current_participation.push(0);
            try inactivity_scores.push(0);
        }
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
        self.cached.deinit();
        self.allocator.destroy(self.cached);
        self.pubkeys.deinit();
        self.pool.deinit();
    }

    fn register(self: *Fixture, cached: *CachedBeaconState, validator_index: usize, pq_data: [80]u8) !void {
        try self.request(cached, validator_index, validator_index, pq_data);
    }

    fn consolidate(self: *Fixture, cached: *CachedBeaconState, source_index: usize, target_index: usize) !void {
        try self.request(cached, source_index, target_index, @splat(0));
    }

    fn request(self: *Fixture, cached: *CachedBeaconState, source_index: usize, target_index: usize, pq_data: [80]u8) !void {
        const registration_request: ct.heze.ValidatorPQRegistrationRequest.Type = .{
            .source_address = address(source_index),
            .validator_pubkey = self.validator_pubkeys[source_index],
            .target_pubkey = self.validator_pubkeys[target_index],
            .pq_data = pq_data,
            .sweep_threshold = 0,
        };
        var pending_consolidation_targets: PendingConsolidationTargets = .{ .allocator = self.allocator };
        defer pending_consolidation_targets.deinit();
        try processValidatorPqRegistrationRequest(
            .heze,
            io,
            cached.epoch_cache,
            cached.state.castToFork(.heze),
            &cached.pq_registration_positions,
            &pending_consolidation_targets,
            &registration_request,
        );
    }
};

const Registration = struct {
    validator_index: u64,
    /// The validator itself unless set
    target_index: ?u64 = null,
    pq_data: [80]u8,
};

fn expectRegistrations(cached: *CachedBeaconState, expected: []const Registration) !void {
    var registrations = try cached.state.castToFork(.heze).inner.get("validator_pq_registrations");
    try registrations.commit();
    const actual = try registrations.getAllReadonlyValues(std.testing.allocator);
    defer std.testing.allocator.free(actual);
    try std.testing.expectEqual(expected.len, actual.len);
    for (expected, actual, 0..) |want, got, position| {
        try std.testing.expectEqual(want.validator_index, got.validator_index);
        try std.testing.expectEqual(want.target_index orelse want.validator_index, got.target_index);
        try std.testing.expectEqualSlices(u8, &want.pq_data, &got.pq_data);
        const indexed = cached.pq_registration_positions.rc.?.instance.get(want.validator_index);
        try std.testing.expectEqual(@as(?usize, position), indexed);
    }
}

test "Heze PQ registration positions are copied on write between cloned states" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;

    try fixture.register(parent, 0, pqData(0xa0, 1));
    try parent.state.castToFork(.heze).commit();
    const child = try parent.clone(std.testing.allocator, .{});
    defer {
        child.deinit();
        std.testing.allocator.destroy(child);
    }
    try std.testing.expectEqual(parent.pq_registration_positions.rc.?, child.pq_registration_positions.rc.?);

    try fixture.register(child, 1, pqData(0xa1, 1));
    try removeValidatorPqRegistration(.heze, child.state.castToFork(.heze), &child.pq_registration_positions, 0);

    try std.testing.expect(parent.pq_registration_positions.rc.? != child.pq_registration_positions.rc.?);
    try expectRegistrations(parent, &.{.{ .validator_index = 0, .pq_data = pqData(0xa0, 1) }});
    try std.testing.expectEqual(@as(?usize, null), parent.pq_registration_positions.rc.?.instance.get(1));
    try expectRegistrations(child, &.{.{ .validator_index = 1, .pq_data = pqData(0xa1, 1) }});
    try std.testing.expectEqual(@as(?usize, null), child.pq_registration_positions.rc.?.instance.get(0));
}

test "Heze PQ registration positions grow with the allocator that owns them" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;

    try fixture.register(parent, 0, pqData(0xa0, 1));
    try parent.state.castToFork(.heze).commit();

    // The clone allocates with another allocator and is left as the only holder of the parent's positions
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const child = try parent.clone(arena.allocator(), .{});
    defer child.deinit();
    parent.pq_registration_positions.rc.?.unref();
    parent.pq_registration_positions.rc = null;

    // A validator past the capacity of the positions makes them grow
    const new_index = child.pq_registration_positions.rc.?.instance.positions.capacity;
    const state = child.state.castToFork(.heze);
    var validators = try state.validators();
    for (validator_count..new_index) |i| {
        var filler = ct.phase0.Validator.default_value;
        filler.pubkey = try interopPubkey(i);
        try fixture.pubkeys.append(io, filler.pubkey, i);
        try validators.pushValue(&filler);
    }
    const pubkey = try interopPubkey(new_index);
    try fixture.pubkeys.append(io, pubkey, new_index);
    const source_address: [20]u8 = @splat(0xee);
    var credentials: [32]u8 = @splat(0);
    credentials[0] = c.COMPOUNDING_WITHDRAWAL_PREFIX;
    @memcpy(credentials[12..32], &source_address);
    var validator = ct.phase0.Validator.default_value;
    validator.pubkey = pubkey;
    validator.withdrawal_credentials = credentials;
    validator.effective_balance = 32_000_000_000;
    validator.exit_epoch = c.FAR_FUTURE_EPOCH;
    validator.withdrawable_epoch = c.FAR_FUTURE_EPOCH;
    try validators.pushValue(&validator);

    const request: ct.heze.ValidatorPQRegistrationRequest.Type = .{
        .source_address = source_address,
        .validator_pubkey = pubkey,
        .target_pubkey = pubkey,
        .pq_data = pqData(0xa4, 1),
        .sweep_threshold = 0,
    };
    var pending_consolidation_targets: PendingConsolidationTargets = .{ .allocator = std.testing.allocator };
    defer pending_consolidation_targets.deinit();
    try processValidatorPqRegistrationRequest(.heze, io, child.epoch_cache, state, &child.pq_registration_positions, &pending_consolidation_targets, &request);
    try expectRegistrations(child, &.{
        .{ .validator_index = 0, .pq_data = pqData(0xa0, 1) },
        .{ .validator_index = new_index, .pq_data = pqData(0xa4, 1) },
    });
}

test "Heze PQ registration positions are rebuilt for a clone that dropped uncommitted registrations" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;

    try fixture.register(parent, 0, pqData(0xa0, 1));
    const child = try parent.clone(std.testing.allocator, .{});
    defer {
        child.deinit();
        std.testing.allocator.destroy(child);
    }

    // Cloning drops the uncommitted registration from both states, so validator 0 holds no key
    try fixture.register(child, 1, pqData(0xa0, 2));
    try removeValidatorPqRegistration(.heze, child.state.castToFork(.heze), &child.pq_registration_positions, 0);
    try fixture.register(parent, 2, pqData(0xa2, 1));

    try expectRegistrations(parent, &.{.{ .validator_index = 2, .pq_data = pqData(0xa2, 1) }});
    try expectRegistrations(child, &.{.{ .validator_index = 1, .pq_data = pqData(0xa0, 2) }});
}

test "Heze exit of a validator without a PQ registration leaves the registrations untouched" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const state = cached.state.castToFork(.heze);

    try fixture.register(cached, 0, pqData(0xa0, 1));
    try state.commit();
    const root_before = (try state.hashTreeRoot()).*;
    const positions_before = cached.pq_registration_positions.rc.?;

    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 2);
    try state.commit();
    try std.testing.expectEqualSlices(u8, &root_before, try state.hashTreeRoot());
    try std.testing.expectEqual(positions_before, cached.pq_registration_positions.rc.?);
}

test "Heze PQ registration positions follow swap-and-pop removal and overwrites" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const state = cached.state.castToFork(.heze);

    try fixture.register(cached, 0, pqData(0xa0, 1));
    try fixture.register(cached, 1, pqData(0xa1, 1));
    try fixture.register(cached, 2, pqData(0xa2, 1));
    try fixture.register(cached, 3, pqData(0xa3, 1));
    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 0);
    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 2);
    try fixture.register(cached, 3, pqData(0xa3, 2));
    try expectRegistrations(cached, &.{
        .{ .validator_index = 3, .pq_data = pqData(0xa3, 2) },
        .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
    });

    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 3);
    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 1);
    try expectRegistrations(cached, &.{});

    try fixture.register(cached, 2, pqData(0xa2, 2));
    try expectRegistrations(cached, &.{.{ .validator_index = 2, .pq_data = pqData(0xa2, 2) }});
}

test "Heze PQ public keys are only unavailable while another validator holds them" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const state = cached.state.castToFork(.heze);

    // Validator 0 moves from key 0xa0 to 0xb0, so validator 1 can take 0xa0 but not 0xb0
    try fixture.register(cached, 0, pqData(0xa0, 1));
    try fixture.register(cached, 0, pqData(0xb0, 1));
    try fixture.register(cached, 1, pqData(0xb0, 2));
    try fixture.register(cached, 1, pqData(0xa0, 2));
    // Validator 2's key becomes available once its registration is removed
    try fixture.register(cached, 2, pqData(0xc0, 1));
    try removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 2);
    try fixture.register(cached, 3, pqData(0xc0, 2));

    try expectRegistrations(cached, &.{
        .{ .validator_index = 0, .pq_data = pqData(0xb0, 1) },
        .{ .validator_index = 1, .pq_data = pqData(0xa0, 2) },
        .{ .validator_index = 3, .pq_data = pqData(0xc0, 2) },
    });
}

test "Heze PQ uniqueness holds after the shared registrants are cleared" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;

    try fixture.register(cached, 0, pqData(0xa0, 1));
    try fixture.pubkeys.pq_registrants.clear(io);
    try fixture.register(cached, 1, pqData(0xa0, 2));

    try expectRegistrations(cached, &.{.{ .validator_index = 0, .pq_data = pqData(0xa0, 1) }});
}

test "Heze PQ registrants are cleared once overwrites outgrow the registrations" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;
    const registrants = &fixture.pubkeys.pq_registrants;
    const max_count = 2 * validator_count + preset.MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD + 1;

    try fixture.register(parent, 1, pqData(0xa0, 1));
    try parent.state.castToFork(.heze).commit();
    const child = try parent.clone(std.testing.allocator, .{});
    defer {
        child.deinit();
        std.testing.allocator.destroy(child);
    }

    // Only the parent keeps key 0xa0
    try fixture.register(child, 1, pqData(0xc0, 1));
    const generation = registrants.generation;
    var first_key: [80]u8 = undefined;
    for (0..max_count) |i| {
        var pq_data = pqData(0xb0, 1);
        std.mem.writeInt(u64, pq_data[0..8], i, .little);
        if (i == 0) first_key = pq_data;
        try fixture.register(child, 0, pq_data);
        try std.testing.expect(registrants.countUnlocked() <= max_count);
    }
    try std.testing.expect(registrants.generation != generation);

    // Each state still sees validator 1's key after the clear
    try fixture.register(child, 0, pqData(0xc0, 2));
    try fixture.register(parent, 2, pqData(0xa0, 2));
    try expectRegistrations(parent, &.{.{ .validator_index = 1, .pq_data = pqData(0xa0, 1) }});
    // A key validator 0 replaced is free again
    try fixture.register(child, 1, first_key);

    var last_key = pqData(0xb0, 1);
    std.mem.writeInt(u64, last_key[0..8], max_count - 1, .little);
    try expectRegistrations(child, &.{
        .{ .validator_index = 1, .pq_data = first_key },
        .{ .validator_index = 0, .pq_data = last_key },
    });
}

test "Heze PQ consolidations do not hold the zeroed PQ public key" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const registrants = &fixture.pubkeys.pq_registrants;
    const zeroed: [80]u8 = @splat(0);

    try fixture.register(cached, 1, pqData(0xa1, 1));
    try fixture.consolidate(cached, 2, 1);
    try std.testing.expectEqual(@as(usize, 1), registrants.countUnlocked());

    // Validator 0 registers the zeroed key for itself and then a consolidation, which releases the key
    try fixture.register(cached, 0, zeroed);
    try fixture.consolidate(cached, 0, 1);
    try fixture.register(cached, 3, zeroed);
    try expectRegistrations(cached, &.{
        .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
        .{ .validator_index = 2, .target_index = 1, .pq_data = zeroed },
        .{ .validator_index = 0, .target_index = 1, .pq_data = zeroed },
        .{ .validator_index = 3, .pq_data = zeroed },
    });

    // The state adds validators 1 and 3 to the cleared registrants but not the consolidations
    try registrants.clear(io);
    try fixture.register(cached, 1, pqData(0xa1, 2));
    try std.testing.expectEqual(@as(usize, 2), registrants.countUnlocked());
}

test "Heze PQ consolidation is ignored for the target of a pending consolidation" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;

    try fixture.register(cached, 1, pqData(0xa1, 1));
    // Not committed, like a consolidation request earlier in the same payload
    var pending_consolidations = try cached.state.castToFork(.heze).pendingConsolidations();
    try pending_consolidations.pushValue(&.{ .source_index = 3, .target_index = 0 });

    try fixture.consolidate(cached, 0, 1);
    try fixture.consolidate(cached, 2, 1);
    try expectRegistrations(cached, &.{
        .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
        .{ .validator_index = 2, .target_index = 1, .pq_data = @splat(0) },
    });
}
