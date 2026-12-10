const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const ct = @import("consensus_types");
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const pq_registration_cache = @import("../cache/pq_registration_cache.zig");
const PqRegistrationPositions = pq_registration_cache.PqRegistrationPositions;
const PqRegistrationPositionsRc = pq_registration_cache.PqRegistrationPositionsRc;
const PqPubkey = pq_registration_cache.PqPubkey;

/// Positions of `state`'s validator PQ registrations, built on first use
fn positionsRc(comptime fork: ForkSeq, epoch_cache: *EpochCache, state: *BeaconState(fork)) !*PqRegistrationPositionsRc {
    var registrations = try state.inner.get("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    if (epoch_cache.pq_registration_positions) |rc| {
        // A clone drops uncommitted changes of its parent, so its positions may describe another list
        if (rc.instance.registrations_len == len) return rc;
        rc.unref();
        epoch_cache.pq_registration_positions = null;
    }

    const allocator = epoch_cache.allocator;
    var positions: PqRegistrationPositions = .{ .registrations_len = len };
    errdefer positions.deinit(allocator);
    try positions.positions.appendNTimes(allocator, 0, try state.validatorsCount());

    var it = registrations.iteratorReadonly(0);
    for (0..len) |position| {
        const reg = try it.nextValue();
        if (positions.get(reg.validator_index) == null) {
            try positions.set(allocator, reg.validator_index, position);
        }
    }

    const rc = try PqRegistrationPositionsRc.create(allocator, positions);
    epoch_cache.pq_registration_positions = rc;
    return rc;
}

/// Positions of `state`'s validator PQ registrations owned by this `epoch_cache` only, for changing them
fn mutablePositions(comptime fork: ForkSeq, epoch_cache: *EpochCache, state: *BeaconState(fork)) !*PqRegistrationPositions {
    const rc = try positionsRc(fork, epoch_cache, state);
    if (rc.getMutIfUnique()) |positions| return positions;

    const allocator = epoch_cache.allocator;
    var copy = try rc.instance.clone(allocator);
    errdefer copy.deinit(allocator);
    const copy_rc = try PqRegistrationPositionsRc.create(allocator, copy);
    rc.unref();
    epoch_cache.pq_registration_positions = copy_rc;
    return &copy_rc.instance;
}

/// Add every registration of `state` to the shared registrants of PQ public keys, once per generation
fn ensureRegistrantsSeeded(comptime fork: ForkSeq, io: std.Io, epoch_cache: *EpochCache, state: *BeaconState(fork)) !void {
    const rc = try positionsRc(fork, epoch_cache, state);
    const registrants = &epoch_cache.pubkey_cache.pq_registrants;
    if (rc.instance.seeded_generation) |seeded| {
        if (seeded == registrants.currentGeneration(io)) return;
    }

    var registrations = try state.inner.get("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();

    try registrants.lock.lock(io);
    defer registrants.lock.unlock(io);
    var it = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try it.nextValue();
        try registrants.addUnlocked(reg.pq_data[0..36].*, reg.validator_index);
    }
    // Shared copies hold the same registrations, so the seeded generation holds for all of them
    rc.instance.seeded_generation = registrants.generation;
}

/// Whether a validator other than `validator_index` registered `pq_pubkey` in `state`
pub fn isPqPubkeyRegisteredByOther(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    validator_index: ct.primitive.ValidatorIndex.Type,
    pq_pubkey: PqPubkey,
) !bool {
    try ensureRegistrantsSeeded(fork, io, epoch_cache, state);
    const allocator = epoch_cache.allocator;
    var candidates: std.ArrayListUnmanaged(u64) = .empty;
    defer candidates.deinit(allocator);
    try epoch_cache.pubkey_cache.pq_registrants.getRegistrants(allocator, io, pq_pubkey, &candidates);
    if (candidates.items.len == 0) return false;

    const positions = &epoch_cache.pq_registration_positions.?.instance;
    var registrations = try state.inner.get("validator_pq_registrations");
    for (candidates.items) |candidate| {
        if (candidate == validator_index) continue;
        const position = positions.get(candidate) orelse continue;
        var reg: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
        try registrations.getValue(undefined, position, &reg);
        if (reg.validator_index != candidate) return error.PqRegistrationPositionsOutOfSync;
        if (std.mem.eql(u8, reg.pq_data[0..36], &pq_pubkey)) return true;
    }
    return false;
}

/// Overwrite the registration of `validator_index` or append one
pub fn upsertValidatorPqRegistration(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    validator_index: ct.primitive.ValidatorIndex.Type,
    pq_data: [72]u8,
) !void {
    try ensureRegistrantsSeeded(fork, io, epoch_cache, state);
    const positions = try mutablePositions(fork, epoch_cache, state);
    try epoch_cache.pubkey_cache.pq_registrants.add(io, pq_data[0..36].*, validator_index);

    var registrations = try state.inner.get("validator_pq_registrations");
    const reg: ForkTypes(fork).ValidatorPQRegistration.Type = .{
        .validator_index = validator_index,
        .pq_data = pq_data,
    };
    if (positions.get(validator_index)) |position| {
        try registrations.setValue(position, &reg);
        return;
    }
    const position = try registrations.length();
    try registrations.pushValue(&reg);
    try positions.set(epoch_cache.allocator, validator_index, position);
    positions.registrations_len = position + 1;
}

pub fn removeValidatorPqRegistration(
    comptime fork: ForkSeq,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    validator_index: ct.primitive.ValidatorIndex.Type,
) !void {
    if (comptime fork.lt(.heze)) return;
    if ((try positionsRc(fork, epoch_cache, state)).instance.get(validator_index) == null) return;

    const positions = try mutablePositions(fork, epoch_cache, state);
    var registrations = try state.inner.get("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();

    const allocator = state.inner.allocator;
    var remaining: ForkTypes(fork).ValidatorPQRegistrations.Type = .empty;
    defer remaining.deinit(allocator);
    try remaining.ensureTotalCapacity(allocator, len - 1);

    var it = registrations.iteratorReadonly(0);
    for (0..len) |position| {
        const reg = try it.nextValue();
        if (reg.validator_index == validator_index) continue;
        const indexed_position = positions.get(reg.validator_index) orelse return error.PqRegistrationPositionsOutOfSync;
        if (indexed_position == position and remaining.items.len != position) {
            try positions.set(epoch_cache.allocator, reg.validator_index, remaining.items.len);
        }
        remaining.appendAssumeCapacity(reg);
    }
    try positions.set(epoch_cache.allocator, validator_index, null);
    positions.registrations_len = remaining.items.len;
    try state.inner.setValue("validator_pq_registrations", &remaining);
}

pub fn removeBuilderPqRegistration(
    comptime fork: ForkSeq,
    state: *BeaconState(fork),
    builder_pubkey: *const ct.primitive.BLSPubkey.Type,
) !void {
    if (comptime fork.lt(.heze)) return;

    var registrations = try state.inner.getReadonly("builder_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    if (len == 0) return;

    var found = false;
    var scan = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try scan.nextValue();
        if (std.mem.eql(u8, &reg.builder_pubkey, builder_pubkey)) {
            found = true;
            break;
        }
    }
    if (!found) return;

    const allocator = state.inner.allocator;
    var remaining: ForkTypes(fork).BuilderPQRegistrations.Type = .empty;
    defer remaining.deinit(allocator);
    try remaining.ensureTotalCapacity(allocator, len - 1);

    var it = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try it.nextValue();
        if (!std.mem.eql(u8, &reg.builder_pubkey, builder_pubkey)) {
            remaining.appendAssumeCapacity(reg);
        }
    }
    try state.inner.setValue("builder_pq_registrations", &remaining);
}

test {
    _ = @import("heze_test.zig");
}
