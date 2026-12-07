const std = @import("std");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const c = @import("constants");
const PubkeyHashContext = @import("../cache/pubkey_cache.zig").PubkeyHashContext;
const findBuilderIndexByPubkey = @import("../utils/gloas.zig").findBuilderIndexByPubkey;
const IndexedBuilderState = @import("indexed_builder_state.zig").IndexedBuilderState;
const Bytes32HashContext = @import("process_validator_pq_registration_request.zig").Bytes32HashContext;

/// Block-scoped index over `state.builder_pq_registrations` for O(1) uniqueness and overwrite lookups.
/// Valid only while `state.builder_pq_registrations` is mutated exclusively via `upsert`.
pub fn IndexedBuilderPqRegistrations(comptime fork: ForkSeq) type {
    return struct {
        const Self = @This();

        allocator: Allocator,
        state: *BeaconState(fork),
        pq_context: Bytes32HashContext,
        pubkey_context: PubkeyHashContext,
        pq_data_counts: std.array_hash_map.Custom([32]u8, usize, Bytes32HashContext, true) = .empty,
        index_by_builder: std.array_hash_map.Custom([48]u8, usize, PubkeyHashContext, true) = .empty,

        pub fn init(allocator: Allocator, io: std.Io, state: *BeaconState(fork)) !Self {
            var self: Self = .{
                .allocator = allocator,
                .state = state,
                .pq_context = .{ .hash_key = undefined },
                .pubkey_context = .{ .hash_key = undefined },
            };
            errdefer self.deinit();
            io.random(&self.pq_context.hash_key);
            io.random(&self.pubkey_context.hash_key);

            var registrations = try state.inner.get("builder_pq_registrations");
            try registrations.commit();
            const len = try registrations.length();
            try self.pq_data_counts.ensureTotalCapacityContext(allocator, len, self.pq_context);
            try self.index_by_builder.ensureTotalCapacityContext(allocator, len, self.pubkey_context);

            var it = registrations.iteratorReadonly(0);
            for (0..len) |index| {
                const reg = try it.nextValue();
                const pq_entry = self.pq_data_counts.getOrPutAssumeCapacityContext(reg.pq_data, self.pq_context);
                if (pq_entry.found_existing) {
                    pq_entry.value_ptr.* += 1;
                } else {
                    pq_entry.value_ptr.* = 1;
                }
                const builder_entry = self.index_by_builder.getOrPutAssumeCapacityContext(reg.builder_pubkey, self.pubkey_context);
                if (!builder_entry.found_existing) {
                    builder_entry.value_ptr.* = index;
                }
            }
            return self;
        }

        pub fn deinit(self: *Self) void {
            self.pq_data_counts.deinit(self.allocator);
            self.index_by_builder.deinit(self.allocator);
        }

        pub fn hasPqData(self: *const Self, pq_data: [32]u8) bool {
            return self.pq_data_counts.containsContext(pq_data, self.pq_context);
        }

        pub fn upsert(self: *Self, builder_pubkey: [48]u8, pq_data: [32]u8) !void {
            try self.pq_data_counts.ensureUnusedCapacityContext(self.allocator, 1, self.pq_context);
            var registrations = try self.state.inner.get("builder_pq_registrations");

            if (self.index_by_builder.getContext(builder_pubkey, self.pubkey_context)) |existing_index| {
                var existing: ForkTypes(fork).BuilderPQRegistration.Type = undefined;
                try registrations.getValue(undefined, existing_index, &existing);
                const old_pq_data = existing.pq_data;
                existing.pq_data = pq_data;
                try registrations.setValue(existing_index, &existing);

                if (self.pq_data_counts.getPtrContext(old_pq_data, self.pq_context)) |count| {
                    if (count.* <= 1) {
                        _ = self.pq_data_counts.swapRemoveContext(old_pq_data, self.pq_context);
                    } else {
                        count.* -= 1;
                    }
                }
                const entry = self.pq_data_counts.getOrPutAssumeCapacityContext(pq_data, self.pq_context);
                if (entry.found_existing) {
                    entry.value_ptr.* += 1;
                } else {
                    entry.value_ptr.* = 1;
                }
                return;
            }

            try self.index_by_builder.ensureUnusedCapacityContext(self.allocator, 1, self.pubkey_context);
            const new_index = try registrations.length();
            const reg: ForkTypes(fork).BuilderPQRegistration.Type = .{
                .builder_pubkey = builder_pubkey,
                .pq_data = pq_data,
            };
            try registrations.pushValue(&reg);
            self.index_by_builder.putAssumeCapacityContext(builder_pubkey, new_index, self.pubkey_context);
            const entry = self.pq_data_counts.getOrPutAssumeCapacityContext(pq_data, self.pq_context);
            if (entry.found_existing) {
                entry.value_ptr.* += 1;
            } else {
                entry.value_ptr.* = 1;
            }
        }
    };
}

pub fn processBuilderPqRegistrationRequest(
    comptime fork: ForkSeq,
    allocator: Allocator,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).BuilderPQRegistrationRequest.Type,
) !void {
    try processBuilderPqRegistrationRequestWithIndex(fork, allocator, state, request, null, null);
}

pub fn processBuilderPqRegistrationRequestWithIndex(
    comptime fork: ForkSeq,
    allocator: Allocator,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).BuilderPQRegistrationRequest.Type,
    indexed_builder: ?*const IndexedBuilderState(fork),
    indexed_pq: ?*IndexedBuilderPqRegistrations(fork),
) !void {
    const maybe_builder_index = if (indexed_builder) |cache|
        cache.find(&request.builder_pubkey)
    else
        try findBuilderIndexByPubkey(fork, allocator, state, &request.builder_pubkey);
    const builder_index = maybe_builder_index orelse return;

    var builders = try state.inner.getReadonly("builders");
    var builder: ForkTypes(fork).Builder.Type = undefined;
    try builders.getValue(allocator, builder_index, &builder);

    if (builder.withdrawable_epoch != c.FAR_FUTURE_EPOCH) return;
    if (!std.mem.eql(u8, &builder.execution_address, &request.source_address)) return;

    if (indexed_pq) |cache| {
        if (cache.hasPqData(request.pq_data)) return;
        try cache.upsert(request.builder_pubkey, request.pq_data);
        return;
    }

    var registrations = try state.inner.get("builder_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    var existing_index: ?usize = null;
    var it = registrations.iteratorReadonly(0);
    for (0..len) |index| {
        const reg = try it.nextValue();
        if (std.mem.eql(u8, &reg.pq_data, &request.pq_data)) return;
        if (existing_index == null and std.mem.eql(u8, &reg.builder_pubkey, &request.builder_pubkey)) {
            existing_index = index;
        }
    }

    if (existing_index) |index| {
        const updated: ForkTypes(fork).BuilderPQRegistration.Type = .{
            .builder_pubkey = request.builder_pubkey,
            .pq_data = request.pq_data,
        };
        try registrations.setValue(index, &updated);
        return;
    }

    const added: ForkTypes(fork).BuilderPQRegistration.Type = .{
        .builder_pubkey = request.builder_pubkey,
        .pq_data = request.pq_data,
    };
    try registrations.pushValue(&added);
}
