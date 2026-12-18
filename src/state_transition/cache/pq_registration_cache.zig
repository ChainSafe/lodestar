//! Lookups over `validator_pq_registrations` that outlive a block.
//!
//! `PqRegistrationPositions` belongs to one state and is shared copy-on-write through `CachedBeaconState`:
//! it holds the position of each validator's registration, so exits and overwrites find it without a scan.
//!
//! `PqPubkeyRegistrants` is shared by all states through `PubkeyCache`: it holds every validator that
//! registered each PQ public key in a state processed since the last clear. Each state adds all of its
//! registrations once per generation before using it, so it is a superset of that state's registrations
//! and a uniqueness check confirms each candidate against the state's entry. Consolidations have no PQ
//! public key and are not added.
const std = @import("std");
const Allocator = std.mem.Allocator;
const PqPubkey = @import("consensus_types").primitive.PQPubkey.Type;
const RefCount = @import("../utils/ref_count.zig").RefCount;

pub const HashKey = [std.hash.SipHash64(1, 3).key_length]u8;

pub const PqPubkeyContext = struct {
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
    /// Bumped by `clear`; a state whose registrations were added in an older generation adds them again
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

    pub fn clear(self: *PqPubkeyRegistrants, io: std.Io) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        self.clearUnlocked();
    }

    /// Drop every registrant and start a new generation, so each state adds its registrations again.
    /// Caller must hold `lock` exclusively
    pub fn clearUnlocked(self: *PqPubkeyRegistrants) void {
        self.heads.clearAndFree(self.allocator);
        self.registrants.clearAndFree(self.allocator);
        self.generation += 1;
    }

    /// Number of (PQ public key, validator) entries. Caller must hold `lock`
    pub fn countUnlocked(self: *const PqPubkeyRegistrants) usize {
        return self.registrants.items.len;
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

    /// Append to `out` every validator that registered `pq_pubkey` in a processed state. Caller must hold `lock`
    pub fn getRegistrantsUnlocked(
        self: *PqPubkeyRegistrants,
        allocator: Allocator,
        pq_pubkey: PqPubkey,
        out: *std.ArrayListUnmanaged(u64),
    ) !void {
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
    positions: []u32,
    /// Generation of `PqPubkeyRegistrants` that holds every PQ public key of this state, null until they are added
    registrants_generation: ?u64 = null,
    /// Length of the registrations these positions describe; a state with another length rebuilds them
    registrations_len: usize = 0,

    pub fn init(allocator: Allocator, validator_count: usize, registrations_len: usize) !PqRegistrationPositions {
        const positions = try allocator.alloc(u32, validator_count);
        @memset(positions, 0);
        return .{ .positions = positions, .registrations_len = registrations_len };
    }

    pub fn deinit(self: *PqRegistrationPositions, allocator: Allocator) void {
        allocator.free(self.positions);
    }

    pub fn clone(self: *const PqRegistrationPositions, allocator: Allocator, validator_count: usize) !PqRegistrationPositions {
        // The validator registry is append-only
        std.debug.assert(validator_count >= self.positions.len);
        var copy = try init(allocator, validator_count, self.registrations_len);
        @memcpy(copy.positions[0..self.positions.len], self.positions);
        copy.registrants_generation = self.registrants_generation;
        return copy;
    }

    pub fn get(self: *const PqRegistrationPositions, validator_index: u64) ?usize {
        if (validator_index >= self.positions.len) return null;
        const position = self.positions[@intCast(validator_index)];
        return if (position == 0) null else position - 1;
    }

    pub fn set(self: *PqRegistrationPositions, validator_index: u64, position: ?usize) !void {
        const value: u32 = if (position) |p| std.math.cast(u32, p + 1) orelse return error.PqRegistrationPositionOverflow else 0;
        if (validator_index >= self.positions.len) return error.PqRegistrationPositionOverflow;
        self.positions[@intCast(validator_index)] = value;
    }
};

pub const PqRegistrationPositionsRc = RefCount(PqRegistrationPositions);

/// Positions of one state's validator PQ registrations, built on first use and shared by clones until one changes them
pub const PqRegistrationPositionsCache = struct {
    allocator: Allocator,
    rc: ?*PqRegistrationPositionsRc = null,

    pub fn clone(self: *const PqRegistrationPositionsCache, allocator: Allocator) PqRegistrationPositionsCache {
        return .{ .allocator = allocator, .rc = if (self.rc) |rc| rc.ref() else null };
    }

    pub fn deinit(self: *PqRegistrationPositionsCache) void {
        if (self.rc) |rc| rc.unref();
        self.* = undefined;
    }
};

test {
    _ = @import("pq_registration_cache_test.zig");
}
