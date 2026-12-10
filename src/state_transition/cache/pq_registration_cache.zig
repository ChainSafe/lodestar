//! Lookups over `validator_pq_registrations` that outlive a block.
//!
//! `PqRegistrationPositions` belongs to one state and is shared copy-on-write through `EpochCache`:
//! it holds the position of each validator's registration, so exits and overwrites find it without a scan.
//!
//! `PqPubkeyRegistrants` is shared by all states through `PubkeyCache` and is append-only: it holds every
//! validator that registered each PQ public key in a processed state. It is a superset of any one
//! state's registrations, so a uniqueness check confirms each candidate against that state's entry.
const std = @import("std");
const Allocator = std.mem.Allocator;
const RefCount = @import("../utils/ref_count.zig").RefCount;

const HashKey = [std.hash.SipHash64(1, 3).key_length]u8;

/// The first 36 bytes of a validator's `pq_data`, which no other validator may register
pub const PqPubkey = [36]u8;

const PqPubkeyContext = struct {
    hash_key: HashKey,

    pub fn hash(self: PqPubkeyContext, pq_pubkey: PqPubkey) u64 {
        return std.hash.SipHash64(1, 3).toInt(&pq_pubkey, &self.hash_key);
    }

    pub fn eql(_: PqPubkeyContext, a: PqPubkey, b: PqPubkey) bool {
        return std.mem.eql(u8, &a, &b);
    }
};

pub const PqPubkeyRegistrants = struct {
    const none = std.math.maxInt(u32);

    const Registrant = struct {
        validator_index: u64,
        next: u32,
    };

    allocator: Allocator,
    /// Index into `registrants` of the latest registrant of each PQ public key
    heads: std.HashMapUnmanaged(PqPubkey, u32, PqPubkeyContext, std.hash_map.default_max_load_percentage) = .empty,
    /// Linked lists of the registrants of each PQ public key
    registrants: std.ArrayListUnmanaged(Registrant) = .empty,
    context: PqPubkeyContext,
    /// Bumped by `clear`; positions seeded into an older generation are seeded again
    generation: u64 = 0,
    lock: std.Io.RwLock = .init,

    pub fn init(allocator: Allocator, io: std.Io) PqPubkeyRegistrants {
        var hash_key: HashKey = undefined;
        io.random(&hash_key);
        return .{ .allocator = allocator, .context = .{ .hash_key = hash_key } };
    }

    pub fn deinit(self: *PqPubkeyRegistrants) void {
        self.heads.deinit(self.allocator);
        self.registrants.deinit(self.allocator);
    }

    /// Test/reset API, see `PubkeyCache.clear`
    pub fn clear(self: *PqPubkeyRegistrants, io: std.Io) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        self.heads.clearRetainingCapacity();
        self.registrants.clearRetainingCapacity();
        self.generation += 1;
    }

    pub fn currentGeneration(self: *PqPubkeyRegistrants, io: std.Io) u64 {
        self.lock.lockSharedUncancelable(io);
        defer self.lock.unlockShared(io);
        return self.generation;
    }

    pub fn add(self: *PqPubkeyRegistrants, io: std.Io, pq_pubkey: PqPubkey, validator_index: u64) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        try self.addUnlocked(pq_pubkey, validator_index);
    }

    /// Caller must hold `lock` exclusively
    pub fn addUnlocked(self: *PqPubkeyRegistrants, pq_pubkey: PqPubkey, validator_index: u64) !void {
        try self.registrants.ensureUnusedCapacity(self.allocator, 1);
        const entry = try self.heads.getOrPutContext(self.allocator, pq_pubkey, self.context);
        var next: u32 = none;
        if (entry.found_existing) {
            next = entry.value_ptr.*;
            var cursor = next;
            while (cursor != none) {
                const registrant = self.registrants.items[cursor];
                if (registrant.validator_index == validator_index) return;
                cursor = registrant.next;
            }
        }
        if (self.registrants.items.len >= none) return error.TooManyPqRegistrants;
        entry.value_ptr.* = @intCast(self.registrants.items.len);
        self.registrants.appendAssumeCapacity(.{ .validator_index = validator_index, .next = next });
    }

    /// Append to `out` every validator that registered `pq_pubkey` in a processed state
    pub fn getRegistrants(
        self: *PqPubkeyRegistrants,
        allocator: Allocator,
        io: std.Io,
        pq_pubkey: PqPubkey,
        out: *std.ArrayListUnmanaged(u64),
    ) !void {
        self.lock.lockSharedUncancelable(io);
        defer self.lock.unlockShared(io);
        var cursor = self.heads.getContext(pq_pubkey, self.context) orelse return;
        while (cursor != none) {
            const registrant = self.registrants.items[cursor];
            try out.append(allocator, registrant.validator_index);
            cursor = registrant.next;
        }
    }
};

pub const PqRegistrationPositions = struct {
    /// Position plus one of each validator's registration in `validator_pq_registrations`, 0 when it has none
    positions: std.ArrayListUnmanaged(u32) = .empty,
    /// Generation of `PqPubkeyRegistrants` that holds every registration of this state, if seeded
    seeded_generation: ?u64 = null,
    /// Length of the registrations these positions describe; a state with another length rebuilds them
    registrations_len: usize = 0,

    pub fn deinit(self: *PqRegistrationPositions, allocator: Allocator) void {
        self.positions.deinit(allocator);
    }

    pub fn clone(self: *const PqRegistrationPositions, allocator: Allocator) !PqRegistrationPositions {
        return .{
            .positions = try self.positions.clone(allocator),
            .seeded_generation = self.seeded_generation,
            .registrations_len = self.registrations_len,
        };
    }

    pub fn get(self: *const PqRegistrationPositions, validator_index: u64) ?usize {
        if (validator_index >= self.positions.items.len) return null;
        const position = self.positions.items[@intCast(validator_index)];
        return if (position == 0) null else position - 1;
    }

    pub fn set(self: *PqRegistrationPositions, allocator: Allocator, validator_index: u64, position: ?usize) !void {
        const value: u32 = if (position) |p| std.math.cast(u32, p + 1) orelse return error.PqRegistrationPositionOverflow else 0;
        const index = std.math.cast(usize, validator_index) orelse return error.PqRegistrationPositionOverflow;
        if (index >= self.positions.items.len) {
            if (value == 0) return;
            try self.positions.appendNTimes(allocator, 0, index + 1 - self.positions.items.len);
        }
        self.positions.items[index] = value;
    }
};

pub const PqRegistrationPositionsRc = RefCount(PqRegistrationPositions);

test {
    _ = @import("pq_registration_cache_test.zig");
}
