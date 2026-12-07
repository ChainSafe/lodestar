//! Gossip seen caches of one target epoch, shared by every worker: validators with an accepted
//! attestation, and the aggregation bits accepted per attestation data and committees.
//!
//! Workers mark and insert concurrently. `create`, `ref` and `unref` belong to the chain thread,
//! which keeps a reference for every published context that can reach the caches.

const std = @import("std");

const SeenCaches = @This();

allocator: std.mem.Allocator,
epoch: u64,
attesters: []std.atomic.Value(u64),
aggregates: [shard_count]Shard = @splat(.{}),
accepted_aggregates: std.atomic.Value(u64) = .init(0),
refs: u32 = 1,

const shard_count = 16;

const Shard = struct {
    mutex: std.Io.Mutex = .init,
    accepted: std.AutoHashMapUnmanaged(AggregateKey, std.ArrayList([]u8)) = .empty,
};

pub const AggregateKey = struct {
    data_root: [32]u8,
    /// Bit i set for committee i.
    committees: u64,
};

/// `allocator` must be thread safe: workers insert aggregates concurrently.
pub fn create(allocator: std.mem.Allocator, epoch: u64, validator_capacity: usize) !*SeenCaches {
    const attesters = try allocator.alloc(std.atomic.Value(u64), std.math.divCeil(usize, validator_capacity, 64) catch unreachable);
    errdefer allocator.free(attesters);
    @memset(attesters, .init(0));

    const self = try allocator.create(SeenCaches);
    self.* = .{ .allocator = allocator, .epoch = epoch, .attesters = attesters };
    return self;
}

pub fn ref(self: *SeenCaches) *SeenCaches {
    self.refs += 1;
    return self;
}

pub fn unref(self: *SeenCaches) void {
    std.debug.assert(self.refs > 0);
    self.refs -= 1;
    if (self.refs > 0) return;
    for (&self.aggregates) |*shard| {
        var it = shard.accepted.valueIterator();
        while (it.next()) |list| {
            for (list.items) |bits| self.allocator.free(bits);
            list.deinit(self.allocator);
        }
        shard.accepted.deinit(self.allocator);
    }
    self.allocator.free(self.attesters);
    self.allocator.destroy(self);
}

/// Marks `validator_index` as seen and returns whether this call was the first to do so.
pub fn markAttester(self: *SeenCaches, validator_index: u64) error{ValidatorIndexOutOfRange}!bool {
    if (validator_index / 64 >= self.attesters.len) return error.ValidatorIndexOutOfRange;
    const mask = @as(u64, 1) << @intCast(validator_index % 64);
    return self.attesters[@intCast(validator_index / 64)].fetchOr(mask, .monotonic) & mask == 0;
}

pub fn isAttesterSeen(self: *const SeenCaches, validator_index: u64) bool {
    if (validator_index / 64 >= self.attesters.len) return false;
    const mask = @as(u64, 1) << @intCast(validator_index % 64);
    return self.attesters[@intCast(validator_index / 64)].load(.monotonic) & mask != 0;
}

/// Records an aggregate whose signature already verified, unless one accepted earlier for the
/// same key covers its bits. Returns its acceptance number within this cache, or null when it is
/// already covered. Check and insert are one critical section, or two workers verifying the same
/// aggregate would both accept it.
pub fn acceptAggregate(self: *SeenCaches, io: std.Io, key: AggregateKey, bits: []const u8) !?u64 {
    const shard = &self.aggregates[@intCast(std.hash.Wyhash.hash(0, std.mem.asBytes(&key)) % shard_count)];
    shard.mutex.lockUncancelable(io);
    defer shard.mutex.unlock(io);

    const entry = try shard.accepted.getOrPut(self.allocator, key);
    if (!entry.found_existing) entry.value_ptr.* = .empty;
    for (entry.value_ptr.items) |accepted| {
        if (covers(accepted, bits)) return null;
    }

    try entry.value_ptr.ensureUnusedCapacity(self.allocator, 1);
    const copy = try self.allocator.dupe(u8, bits);
    entry.value_ptr.appendAssumeCapacity(copy);
    return self.accepted_aggregates.fetchAdd(1, .monotonic);
}

/// Whether every bit set in `bits` is set in `superset`, for bit lists over the same committees.
pub fn covers(superset: []const u8, bits: []const u8) bool {
    if (superset.len != bits.len) return false;
    for (superset, bits) |a, b| {
        if (a & b != b) return false;
    }
    return true;
}

test {
    _ = @import("seen_caches_test.zig");
}
