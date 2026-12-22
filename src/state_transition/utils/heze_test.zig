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
        const registration_request: ct.heze.ValidatorPQRegistrationRequest.Type = .{
            .source_address = address(validator_index),
            .validator_pubkey = self.validator_pubkeys[validator_index],
            .pq_data = pq_data,
            .sweep_threshold = 0,
        };
        try processValidatorPqRegistrationRequest(
            .heze,
            io,
            cached.epoch_cache,
            cached.state.castToFork(.heze),
            &cached.pq_registration_positions,
            &registration_request,
        );
    }

    fn consolidate(self: *Fixture, cached: *CachedBeaconState, source_index: usize, target_index: usize) !void {
        var pq_data: [80]u8 = @splat(0);
        @memcpy(pq_data[32..80], &self.validator_pubkeys[target_index]);
        try self.register(cached, source_index, pq_data);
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

test "Heze PQ registration positions are copied for a validator added after they were built" {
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

    // A validator past the end of the positions needs a longer copy, even though the child holds the only reference
    const new_index = child.pq_registration_positions.rc.?.instance.positions.len;
    const state = child.state.castToFork(.heze);
    var validators = try state.validators();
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
        .pq_data = pqData(0xa4, 1),
        .sweep_threshold = 0,
    };
    try processValidatorPqRegistrationRequest(.heze, io, child.epoch_cache, state, &child.pq_registration_positions, &request);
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

test "Heze PQ consolidations hold no PQ public key" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;
    const registrants = &fixture.pubkeys.pq_registrants;
    const zeroed: [80]u8 = @splat(0);

    try fixture.register(cached, 1, pqData(0xa1, 1));
    try fixture.consolidate(cached, 2, 1);
    try std.testing.expectEqual(@as(usize, 1), registrants.countUnlocked());

    // Validator 0 replaces its registration with a consolidation, which releases its key
    try fixture.register(cached, 0, pqData(0xa0, 1));
    try fixture.consolidate(cached, 0, 1);
    try fixture.register(cached, 3, pqData(0xa0, 2));
    try expectRegistrations(cached, &.{
        .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
        .{ .validator_index = 2, .target_index = 1, .pq_data = zeroed },
        .{ .validator_index = 0, .target_index = 1, .pq_data = zeroed },
        .{ .validator_index = 3, .pq_data = pqData(0xa0, 2) },
    });

    // The state adds validators 1 and 3 to the cleared registrants but not the consolidations
    try registrants.clear(io);
    try fixture.register(cached, 1, pqData(0xa1, 2));
    try std.testing.expectEqual(@as(usize, 2), registrants.countUnlocked());
}

test "Heze PQ registration positions are changed in place when the state holds the only full copy" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;

    try fixture.register(cached, 0, pqData(0xa0, 1));
    const rc = cached.pq_registration_positions.rc.?;
    try std.testing.expectEqual(@as(usize, validator_count), rc.instance.positions.len);
    try fixture.register(cached, 1, pqData(0xa1, 1));
    try removeValidatorPqRegistration(.heze, cached.state.castToFork(.heze), &cached.pq_registration_positions, 0);
    try std.testing.expectEqual(rc, cached.pq_registration_positions.rc.?);
    try expectRegistrations(cached, &.{.{ .validator_index = 1, .pq_data = pqData(0xa1, 1) }});
}

test "Heze PQ registration positions shared with a shorter parent are copied for a new validator" {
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
    const parent_rc = parent.pq_registration_positions.rc.?;
    try std.testing.expectEqual(parent_rc, child.pq_registration_positions.rc.?);
    const generation = parent_rc.instance.registrants_generation;

    const new_index = validator_count;
    const state = child.state.castToFork(.heze);
    var validators = try state.validators();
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
        .pq_data = pqData(0xa4, 1),
        .sweep_threshold = 0,
    };
    try processValidatorPqRegistrationRequest(.heze, io, child.epoch_cache, state, &child.pq_registration_positions, &request);

    const child_rc = child.pq_registration_positions.rc.?;
    try std.testing.expect(child_rc != parent_rc);
    try std.testing.expectEqual(parent_rc, parent.pq_registration_positions.rc.?);
    try std.testing.expectEqual(@as(usize, validator_count + 1), child_rc.instance.positions.len);
    try std.testing.expectEqual(@as(usize, validator_count), parent_rc.instance.positions.len);
    try std.testing.expectEqual(generation, child_rc.instance.registrants_generation);
    try expectRegistrations(child, &.{
        .{ .validator_index = 0, .pq_data = pqData(0xa0, 1) },
        .{ .validator_index = new_index, .pq_data = pqData(0xa4, 1) },
    });
    try expectRegistrations(parent, &.{.{ .validator_index = 0, .pq_data = pqData(0xa0, 1) }});
}

test "Heze PQ registration positions do not leak or touch the parent when an allocation fails" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;

    try fixture.register(parent, 0, pqData(0xa0, 1));
    try fixture.register(parent, 1, pqData(0xa1, 1));
    try parent.state.castToFork(.heze).commit();
    const parent_rc = parent.pq_registration_positions.rc.?;

    // Shared positions take a copy; dropped positions take a rebuild
    for ([_]bool{ true, false }) |shared| {
        var fail_index: usize = 0;
        while (true) : (fail_index += 1) {
            const child = try parent.clone(std.testing.allocator, .{});
            defer {
                child.deinit();
                std.testing.allocator.destroy(child);
            }
            if (!shared) {
                child.pq_registration_positions.rc.?.unref();
                child.pq_registration_positions.rc = null;
            }
            var failing = std.testing.FailingAllocator.init(std.testing.allocator, .{ .fail_index = fail_index });
            child.pq_registration_positions.allocator = failing.allocator();

            const result = removeValidatorPqRegistration(.heze, child.state.castToFork(.heze), &child.pq_registration_positions, 0);
            try std.testing.expectEqual(parent_rc, parent.pq_registration_positions.rc.?);
            try expectRegistrations(parent, &.{
                .{ .validator_index = 0, .pq_data = pqData(0xa0, 1) },
                .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
            });
            if (failing.has_induced_failure) {
                try std.testing.expectError(error.OutOfMemory, result);
                continue;
            }
            try result;
            try std.testing.expect(fail_index > 0);
            try expectRegistrations(child, &.{.{ .validator_index = 1, .pq_data = pqData(0xa1, 1) }});
            break;
        }
    }
}

test "Heze PQ registration positions of sibling states stay independent" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const parent = fixture.cached;

    try fixture.register(parent, 0, pqData(0xa0, 1));
    try parent.state.castToFork(.heze).commit();
    const left = try parent.clone(std.testing.allocator, .{});
    defer {
        left.deinit();
        std.testing.allocator.destroy(left);
    }
    const right = try parent.clone(std.testing.allocator, .{});
    defer {
        right.deinit();
        std.testing.allocator.destroy(right);
    }

    try fixture.register(left, 1, pqData(0xa1, 1));
    try removeValidatorPqRegistration(.heze, right.state.castToFork(.heze), &right.pq_registration_positions, 0);
    try fixture.register(right, 2, pqData(0xa2, 1));

    try expectRegistrations(parent, &.{.{ .validator_index = 0, .pq_data = pqData(0xa0, 1) }});
    try std.testing.expectEqual(@as(?usize, null), parent.pq_registration_positions.rc.?.instance.get(1));
    try std.testing.expectEqual(@as(?usize, null), parent.pq_registration_positions.rc.?.instance.get(2));
    try expectRegistrations(left, &.{
        .{ .validator_index = 0, .pq_data = pqData(0xa0, 1) },
        .{ .validator_index = 1, .pq_data = pqData(0xa1, 1) },
    });
    try std.testing.expectEqual(@as(?usize, null), left.pq_registration_positions.rc.?.instance.get(2));
    try expectRegistrations(right, &.{.{ .validator_index = 2, .pq_data = pqData(0xa2, 1) }});
    try std.testing.expectEqual(@as(?usize, null), right.pq_registration_positions.rc.?.instance.get(0));
    try std.testing.expectEqual(@as(?usize, null), right.pq_registration_positions.rc.?.instance.get(1));
}

test "Heze PQ registration positions rebuild rejects a registration outside the validator registry" {
    var fixture: Fixture = undefined;
    try fixture.init(std.testing.allocator);
    defer fixture.deinit();
    const cached = fixture.cached;

    try fixture.register(cached, 0, pqData(0xa0, 1));
    const state = cached.state.castToFork(.heze);
    var registrations = try state.inner.get("validator_pq_registrations");
    const outside: ct.heze.ValidatorPQRegistration.Type = .{
        .validator_index = validator_count,
        .pq_data = pqData(0xa9, 1),
        .target_index = validator_count,
        .sweep_threshold = 0,
        .slot = 0,
    };
    try registrations.pushValue(&outside);
    try state.commit();

    try std.testing.expectError(
        error.PqRegistrationPositionOverflow,
        removeValidatorPqRegistration(.heze, state, &cached.pq_registration_positions, 0),
    );
    try std.testing.expectEqual(@as(?*@TypeOf(cached.pq_registration_positions.rc.?.*), null), cached.pq_registration_positions.rc);
}
