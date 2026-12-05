const std = @import("std");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const BeaconState = @import("fork_types").BeaconState;
const ForkTypes = @import("fork_types").ForkTypes;
const EpochCache = @import("../cache/epoch_cache.zig").EpochCache;
const c = @import("constants");
const hasCompoundingWithdrawalCredential = @import("../utils/electra.zig").hasCompoundingWithdrawalCredential;

pub const Bytes32HashContext = struct {
    hash_key: [16]u8,

    pub fn hash(self: Bytes32HashContext, key: [32]u8) u32 {
        return @truncate(std.hash.SipHash64(1, 3).toInt(&key, &self.hash_key));
    }

    pub fn eql(_: Bytes32HashContext, lhs: [32]u8, rhs: [32]u8, _: usize) bool {
        return std.mem.eql(u8, &lhs, &rhs);
    }
};

/// Block-scoped index over `state.validator_pq_registrations` for O(1) prefix uniqueness and overwrite lookups.
/// Valid only while `state.validator_pq_registrations` is mutated exclusively via `upsert`.
pub fn IndexedValidatorPqRegistrations(comptime fork: ForkSeq) type {
    return struct {
        const Self = @This();

        allocator: Allocator,
        state: *BeaconState(fork),
        context: Bytes32HashContext,
        pq_pubkey_counts: std.array_hash_map.Custom([32]u8, usize, Bytes32HashContext, true) = .empty,
        index_by_validator: std.AutoHashMapUnmanaged(u64, usize) = .empty,

        pub fn init(allocator: Allocator, io: std.Io, state: *BeaconState(fork)) !Self {
            var self: Self = .{
                .allocator = allocator,
                .state = state,
                .context = .{ .hash_key = undefined },
            };
            errdefer self.deinit();
            io.random(&self.context.hash_key);

            var registrations = try state.inner.get("validator_pq_registrations");
            try registrations.commit();
            const len = try registrations.length();
            try self.pq_pubkey_counts.ensureTotalCapacityContext(allocator, len, self.context);
            try self.index_by_validator.ensureTotalCapacity(allocator, @intCast(len));

            var it = registrations.iteratorReadonly(0);
            for (0..len) |index| {
                const reg = try it.nextValue();
                const pq_pubkey: [32]u8 = reg.pq_data[0..32].*;
                const entry = self.pq_pubkey_counts.getOrPutAssumeCapacityContext(pq_pubkey, self.context);
                if (entry.found_existing) {
                    entry.value_ptr.* += 1;
                } else {
                    entry.value_ptr.* = 1;
                }
                _ = self.index_by_validator.getOrPutValue(allocator, reg.validator_index, index) catch unreachable;
            }
            return self;
        }

        pub fn deinit(self: *Self) void {
            self.pq_pubkey_counts.deinit(self.allocator);
            self.index_by_validator.deinit(self.allocator);
        }

        pub fn hasPqPubkey(self: *const Self, pq_pubkey: [32]u8) bool {
            return self.pq_pubkey_counts.containsContext(pq_pubkey, self.context);
        }

        pub fn upsert(self: *Self, validator_index: u64, pq_data: [64]u8) !void {
            const new_pq_pubkey: [32]u8 = pq_data[0..32].*;
            try self.pq_pubkey_counts.ensureUnusedCapacityContext(self.allocator, 1, self.context);
            var registrations = try self.state.inner.get("validator_pq_registrations");

            if (self.index_by_validator.get(validator_index)) |existing_index| {
                var existing: ForkTypes(fork).ValidatorPQRegistration.Type = undefined;
                try registrations.getValue(undefined, existing_index, &existing);
                const old_pq_pubkey: [32]u8 = existing.pq_data[0..32].*;
                existing.pq_data = pq_data;
                try registrations.setValue(existing_index, &existing);

                if (self.pq_pubkey_counts.getPtrContext(old_pq_pubkey, self.context)) |count| {
                    if (count.* <= 1) {
                        _ = self.pq_pubkey_counts.swapRemoveContext(old_pq_pubkey, self.context);
                    } else {
                        count.* -= 1;
                    }
                }
                const entry = self.pq_pubkey_counts.getOrPutAssumeCapacityContext(new_pq_pubkey, self.context);
                if (entry.found_existing) {
                    entry.value_ptr.* += 1;
                } else {
                    entry.value_ptr.* = 1;
                }
                return;
            }

            try self.index_by_validator.ensureUnusedCapacity(self.allocator, 1);
            const new_index = try registrations.length();
            const reg: ForkTypes(fork).ValidatorPQRegistration.Type = .{
                .validator_index = validator_index,
                .pq_data = pq_data,
            };
            try registrations.pushValue(&reg);
            self.index_by_validator.putAssumeCapacity(validator_index, new_index);
            const entry = self.pq_pubkey_counts.getOrPutAssumeCapacityContext(new_pq_pubkey, self.context);
            if (entry.found_existing) {
                entry.value_ptr.* += 1;
            } else {
                entry.value_ptr.* = 1;
            }
        }
    };
}

pub fn processValidatorPqRegistrationRequest(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).ValidatorPQRegistrationRequest.Type,
) !void {
    try processValidatorPqRegistrationRequestWithIndex(fork, io, epoch_cache, state, request, null);
}

pub fn processValidatorPqRegistrationRequestWithIndex(
    comptime fork: ForkSeq,
    io: std.Io,
    epoch_cache: *const EpochCache,
    state: *BeaconState(fork),
    request: *const ForkTypes(fork).ValidatorPQRegistrationRequest.Type,
    indexed: ?*IndexedValidatorPqRegistrations(fork),
) !void {
    const validator_index = epoch_cache.pubkey_cache.get(io, request.validator_pubkey) orelse return;
    if (validator_index >= try state.validatorsCount()) return;

    var validators = try state.validators();
    var validator = try validators.get(@intCast(validator_index));
    if (try validator.get("exit_epoch") != c.FAR_FUTURE_EPOCH) return;

    const withdrawal_credentials = try validator.getFieldRoot("withdrawal_credentials");
    if (!hasCompoundingWithdrawalCredential(withdrawal_credentials)) return;
    if (!std.mem.eql(u8, withdrawal_credentials[12..], &request.source_address)) return;

    const pq_pubkey: [32]u8 = request.pq_data[0..32].*;
    if (indexed) |cache| {
        if (cache.hasPqPubkey(pq_pubkey)) return;
        try cache.upsert(validator_index, request.pq_data);
        return;
    }

    var registrations = try state.inner.get("validator_pq_registrations");
    try registrations.commit();
    const len = try registrations.length();
    var existing_index: ?usize = null;
    var it = registrations.iteratorReadonly(0);
    for (0..len) |index| {
        const reg = try it.nextValue();
        if (std.mem.eql(u8, reg.pq_data[0..32], &pq_pubkey)) return;
        if (existing_index == null and reg.validator_index == validator_index) {
            existing_index = index;
        }
    }

    if (existing_index) |index| {
        const updated: ForkTypes(fork).ValidatorPQRegistration.Type = .{
            .validator_index = validator_index,
            .pq_data = request.pq_data,
        };
        try registrations.setValue(index, &updated);
        return;
    }

    const added: ForkTypes(fork).ValidatorPQRegistration.Type = .{
        .validator_index = validator_index,
        .pq_data = request.pq_data,
    };
    try registrations.pushValue(&added);
}

test {
    _ = @import("process_pq_registration_requests_test.zig");
}
