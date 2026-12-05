const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const ct = @import("consensus_types");

pub fn removeValidatorPqRegistration(
    comptime fork: ForkSeq,
    state: *BeaconState(fork),
    validator_index: ct.primitive.ValidatorIndex.Type,
) !void {
    if (comptime fork.lt(.heze)) return;

    var registrations = try state.inner.getReadonly("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    if (len == 0) return;

    var found = false;
    var scan = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try scan.nextValue();
        if (reg.validator_index == validator_index) {
            found = true;
            break;
        }
    }
    if (!found) return;

    const allocator = state.inner.allocator;
    var remaining: ForkTypes(fork).ValidatorPQRegistrations.Type = .empty;
    defer remaining.deinit(allocator);
    try remaining.ensureTotalCapacity(allocator, len - 1);

    var it = registrations.iteratorReadonly(0);
    for (0..len) |_| {
        const reg = try it.nextValue();
        if (reg.validator_index != validator_index) {
            remaining.appendAssumeCapacity(reg);
        }
    }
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
