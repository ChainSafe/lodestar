const std = @import("std");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const c = @import("constants");
const IndexedBuilderState = @import("indexed_builder_state.zig").IndexedBuilderState;

pub fn processBuilderPqRegistrationRequest(
    comptime fork: ForkSeq,
    allocator: Allocator,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).BuilderPQRegistrationRequest.Type,
    indexed_builder: *const IndexedBuilderState(fork),
) !void {
    const builder_index = indexed_builder.find(&request.builder_pubkey) orelse return;

    var builders = try state.inner.getReadonly("builders");
    var builder: ForkTypes(fork).Builder.Type = undefined;
    try builders.getValue(allocator, builder_index, &builder);

    if (builder.withdrawable_epoch != c.FAR_FUTURE_EPOCH) return;
    if (!std.mem.eql(u8, &builder.execution_address, &request.source_address)) return;

    var registrations = try state.inner.get("builder_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();

    var own_position: ?usize = null;
    var it = registrations.iteratorReadonly(0);
    for (0..len) |i| {
        const reg = try it.nextValuePtr();
        if (std.mem.eql(u8, &reg.pq_data, &request.pq_data)) return;
        if (own_position == null and std.mem.eql(u8, &reg.builder_pubkey, &request.builder_pubkey)) own_position = i;
    }

    const reg: ForkTypes(fork).BuilderPQRegistration.Type = .{
        .builder_pubkey = request.builder_pubkey,
        .pq_data = request.pq_data,
        .slot = try state.slot(),
    };
    if (own_position) |position| {
        try registrations.setValue(position, &reg);
    } else {
        try registrations.pushValue(&reg);
    }
}
