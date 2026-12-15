const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const pq_registration_cache = @import("../cache/pq_registration_cache.zig");
const PqRegistrationPositions = pq_registration_cache.PqRegistrationPositions;
const PqRegistrationPositionsRc = pq_registration_cache.PqRegistrationPositionsRc;
const PqRegistrationPositionsCache = pq_registration_cache.PqRegistrationPositionsCache;
const PqPubkey = pq_registration_cache.PqPubkey;
const PqPubkeyRegistrants = pq_registration_cache.PqPubkeyRegistrants;

fn positionsRc(comptime fork: ForkSeq, cache: *PqRegistrationPositionsCache, state: *BeaconState(fork)) !*PqRegistrationPositionsRc {
    var registrations = try state.inner.get("validator_pq_registrations");
    const len = try registrations.length();
    if (cache.rc) |rc| {
        // A clone drops uncommitted changes of its parent. Only a change of length is detected here, so a state must be
        // committed before it is cloned
        if (rc.instance.registrations_len == len) return rc;
        rc.unref();
        cache.rc = null;
    }

    try registrations.commit();
    const allocator = cache.allocator;
    var positions: PqRegistrationPositions = .{ .registrations_len = len };
    errdefer positions.deinit(allocator);
    try positions.positions.appendNTimes(allocator, 0, try state.validatorsCount());

    var it = registrations.iteratorReadonly(0);
    for (0..len) |position| {
        const reg = try it.nextValuePtr();
        if (positions.get(reg.validator_index) == null) {
            try positions.set(allocator, reg.validator_index, position);
        }
    }

    const rc = try PqRegistrationPositionsRc.create(allocator, positions);
    cache.rc = rc;
    return rc;
}

/// Another state may have allocated the returned positions, so grow them with the allocator of the returned `rc`
fn mutablePositionsRc(comptime fork: ForkSeq, cache: *PqRegistrationPositionsCache, state: *BeaconState(fork)) !*PqRegistrationPositionsRc {
    const rc = try positionsRc(fork, cache, state);
    if (rc.getMutIfUnique() != null) return rc;

    const allocator = cache.allocator;
    var copy = try rc.instance.clone(allocator);
    errdefer copy.deinit(allocator);
    const copy_rc = try PqRegistrationPositionsRc.create(allocator, copy);
    rc.unref();
    cache.rc = copy_rc;
    return copy_rc;
}

/// Caller must hold `registrants.lock` exclusively
fn addStateRegistrantsUnlocked(
    comptime fork: ForkSeq,
    registrants: *PqPubkeyRegistrants,
    positions: *PqRegistrationPositions,
    state: *BeaconState(fork),
) !void {
    if (positions.registrants_generation) |generation| {
        if (generation == registrants.generation) return;
    }

    var registrations = try state.inner.get("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    var it = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try it.nextValuePtr();
        // Consolidations have no PQ data
        if (reg.target_index != reg.validator_index) continue;
        try registrants.addUnlocked(reg.pq_data[0..40].*, reg.validator_index);
    }
    // Shared copies hold the same registrations, so the generation holds for all of them
    positions.registrants_generation = registrants.generation;
}

pub fn getValidatorPqRegistration(
    comptime fork: ForkSeq,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    validator_index: ct.primitive.ValidatorIndex.Type,
) !?ForkTypes(fork).ValidatorPQRegistration.Type {
    const position = (try positionsRc(fork, pq_registration_positions, state)).instance.get(validator_index) orelse return null;
    var registrations = try state.inner.get("validator_pq_registrations");
    var reg: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
    try registrations.getValue(undefined, position, &reg);
    if (reg.validator_index != validator_index) return error.PqRegistrationPositionsOutOfSync;
    return reg;
}

pub fn isPqPubkeyRegisteredByOther(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    validator_index: ct.primitive.ValidatorIndex.Type,
    pq_pubkey: PqPubkey,
) !bool {
    const positions = &(try positionsRc(fork, pq_registration_positions, state)).instance;
    const registrants = &epoch_cache.pubkey_cache.pq_registrants;
    const allocator = epoch_cache.allocator;
    var candidates: std.ArrayListUnmanaged(u64) = .empty;
    defer candidates.deinit(allocator);
    {
        // A clear between adding the registrations and the lookup would hide this state's registrants
        try registrants.lock.lock(io);
        defer registrants.lock.unlock(io);
        try addStateRegistrantsUnlocked(fork, registrants, positions, state);
        try registrants.getRegistrantsUnlocked(allocator, pq_pubkey, &candidates);
    }
    if (candidates.items.len == 0) return false;

    var registrations = try state.inner.get("validator_pq_registrations");
    for (candidates.items) |candidate| {
        if (candidate == validator_index) continue;
        const position = positions.get(candidate) orelse continue;
        var reg: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
        try registrations.getValue(undefined, position, &reg);
        if (reg.validator_index != candidate) return error.PqRegistrationPositionsOutOfSync;
        // Consolidations have no PQ data
        if (reg.target_index != candidate) continue;
        if (std.mem.eql(u8, reg.pq_data[0..40], &pq_pubkey)) return true;
    }
    return false;
}

pub fn upsertValidatorPqRegistration(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *EpochCache,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    registration: *const ForkTypes(fork).ValidatorPQRegistration.Type,
) !void {
    const validator_index = registration.validator_index;
    const positions_rc = try mutablePositionsRc(fork, pq_registration_positions, state);
    const positions = &positions_rc.instance;
    // Consolidations have no PQ data
    if (registration.target_index == validator_index) {
        const registrants = &epoch_cache.pubkey_cache.pq_registrants;
        try registrants.lock.lock(io);
        defer registrants.lock.unlock(io);
        try addStateRegistrantsUnlocked(fork, registrants, positions, state);
        // Overwritten keys stay until a clear. Adding the registrations again costs one pass over them,
        // which the additions since the last clear outnumber
        if (registrants.countUnlocked() > 2 * positions.registrations_len + preset.MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD) {
            registrants.clearUnlocked();
            try addStateRegistrantsUnlocked(fork, registrants, positions, state);
        }
        try registrants.addUnlocked(registration.pq_data[0..40].*, validator_index);
    }

    var registrations = try state.inner.get("validator_pq_registrations");
    if (positions.get(validator_index)) |position| {
        var existing: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
        try registrations.getValue(undefined, position, &existing);
        if (existing.validator_index != validator_index) return error.PqRegistrationPositionsOutOfSync;
        try registrations.setValue(position, registration);
        return;
    }
    const position = try registrations.length();
    try registrations.pushValue(registration);
    try positions.set(positions_rc.allocator, validator_index, position);
    positions.registrations_len = position + 1;
}

pub fn removeValidatorPqRegistration(
    comptime fork: ForkSeq,
    state: *BeaconState(fork),
    pq_registration_positions: *PqRegistrationPositionsCache,
    validator_index: ct.primitive.ValidatorIndex.Type,
) !void {
    if (comptime fork.lt(.heze)) return;
    const position = (try positionsRc(fork, pq_registration_positions, state)).instance.get(validator_index) orelse return;

    const positions_rc = try mutablePositionsRc(fork, pq_registration_positions, state);
    const positions = &positions_rc.instance;
    var registrations = try state.inner.get("validator_pq_registrations");
    var reg: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
    try registrations.getValue(undefined, position, &reg);
    if (reg.validator_index != validator_index) return error.PqRegistrationPositionsOutOfSync;

    const last_position = (try registrations.length()) - 1;
    if (position != last_position) {
        try registrations.getValue(undefined, last_position, &reg);
        try registrations.setValue(position, &reg);
        try positions.set(positions_rc.allocator, reg.validator_index, position);
    }
    try positions.set(positions_rc.allocator, validator_index, null);
    positions.registrations_len = last_position;

    if (last_position == 0) {
        const empty: ForkTypes(fork).ValidatorPQRegistrations.Type = .empty;
        try state.inner.setValue("validator_pq_registrations", &empty);
    } else {
        try state.inner.set("validator_pq_registrations", try registrations.sliceTo(last_position - 1));
    }
}

pub fn removeBuilderPqRegistration(
    comptime fork: ForkSeq,
    state: *BeaconState(fork),
    builder_pubkey: *const ct.primitive.BLSPubkey.Type,
) !void {
    if (comptime fork.lt(.heze)) return;

    var registrations = try state.inner.get("builder_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();

    var it = registrations.iteratorReadonly(0);
    const position = for (0..len) |i| {
        const reg = try it.nextValuePtr();
        if (std.mem.eql(u8, &reg.builder_pubkey, builder_pubkey)) break i;
    } else return;

    const last_position = len - 1;
    if (position != last_position) {
        var last: ForkTypes(fork).BuilderPQRegistration.Type = undefined;
        try registrations.getValue(undefined, last_position, &last);
        try registrations.setValue(position, &last);
    }

    if (last_position == 0) {
        const empty: ForkTypes(fork).BuilderPQRegistrations.Type = .empty;
        try state.inner.setValue("builder_pq_registrations", &empty);
    } else {
        try state.inner.set("builder_pq_registrations", try registrations.sliceTo(last_position - 1));
    }
}

test {
    _ = @import("heze_test.zig");
}
