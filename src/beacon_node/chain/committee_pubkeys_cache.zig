//! Committee pubkey aggregates, one entry per epoch shuffling.
//!
//! Entries are addressed by id so BLS worker threads, which cannot share JS
//! objects with the main thread, can use them through the same native state.
//!
//! Mainnet aggregate storage: 16 entries * 32 slots * 64 committees * 144 bytes
//! per projective public key = 4,718,592 bytes (4.5 MiB), excluding metadata.
//! Each cached or in-flight shuffling also owns 4 * active_validator_count bytes
//! of copied indices. The entry limit does not impose a fixed shuffling byte budget.
const std = @import("std");
const state_transition = @import("state_transition");
const CommitteePubkeys = state_transition.CommitteePubkeys;
const PubkeyCache = state_transition.PubkeyCache;
const bls = @import("bls");
const preset = @import("preset").preset;

pub const MAX_AGGREGATES = preset.SLOTS_PER_EPOCH * preset.MAX_COMMITTEES_PER_SLOT;

/// Budget four shufflings for each of four retained epochs, including in-flight work.
/// This is a shared budget, not a per-epoch limit. At capacity, verification falls back
/// to participant aggregation.
pub const MAX_ENTRIES = 16;

const EntryState = enum { free, computing, ready };

// Workers exclusively own entries being computed. The locked transition to ready
// publishes their data; readers and clear only access ready entries.
const CacheEntry = struct {
    state: EntryState,
    id: u32,
    committeePubkeys: ?CommitteePubkeys,
    storage: [MAX_AGGREGATES]bls.AggregatePublicKey,
};

pub const CommitteePubkeysCache = struct {
    lock: std.Io.RwLock,
    entries: [MAX_ENTRIES]CacheEntry,
    next_id: u32,

    pub fn init(self: *CommitteePubkeysCache) void {
        self.lock = .init;
        self.next_id = 1;
        for (&self.entries) |*entry| {
            entry.state = .free;
            entry.id = 0;
            entry.committeePubkeys = null;
        }
    }

    pub fn reserve(self: *CommitteePubkeysCache, io: std.Io) !usize {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        for (&self.entries, 0..) |*entry, i| {
            if (entry.state == .free) {
                entry.state = .computing;
                return i;
            }
        }
        return error.TooManyCommitteePubkeys;
    }

    pub fn unreserve(self: *CommitteePubkeysCache, io: std.Io, index: usize) void {
        self.lock.lockUncancelable(io);
        defer self.lock.unlock(io);
        const entry = &self.entries[index];
        if (entry.committeePubkeys) |*committeePubkeys| committeePubkeys.deinit();
        entry.committeePubkeys = null;
        entry.id = 0;
        entry.state = .free;
    }

    /// Aggregate storage of an entry the caller reserved.
    pub fn entryStorage(self: *CommitteePubkeysCache, index: usize) *[MAX_AGGREGATES]bls.AggregatePublicKey {
        std.debug.assert(self.entries[index].state == .computing);
        return &self.entries[index].storage;
    }

    /// Stores the computed aggregates of an entry the caller reserved, before `publish`.
    pub fn setEntry(self: *CommitteePubkeysCache, index: usize, committee_pubkeys: CommitteePubkeys) void {
        const entry = &self.entries[index];
        std.debug.assert(entry.state == .computing);
        std.debug.assert(entry.committeePubkeys == null);
        entry.committeePubkeys = committee_pubkeys;
    }

    pub fn publish(self: *CommitteePubkeysCache, io: std.Io, index: usize) !u32 {
        self.lock.lockUncancelable(io);
        defer self.lock.unlock(io);
        const entry = &self.entries[index];
        std.debug.assert(entry.state == .computing);
        var id = self.next_id;
        var attempts: usize = 0;
        while (id == 0 or self.hasId(id)) : (attempts += 1) {
            if (attempts == MAX_ENTRIES) return error.NoAvailableCommitteePubkeyId;
            id = if (id == std.math.maxInt(u32)) 1 else id + 1;
        }
        self.next_id = if (id == std.math.maxInt(u32)) 1 else id + 1;
        entry.id = id;
        entry.state = .ready;
        return id;
    }

    fn hasId(self: *const CommitteePubkeysCache, id: u32) bool {
        for (&self.entries) |*entry| {
            if (entry.state == .ready and entry.id == id) return true;
        }
        return false;
    }

    pub fn remove(self: *CommitteePubkeysCache, io: std.Io, id: u32) !bool {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        for (&self.entries) |*entry| {
            if (entry.state == .ready and entry.id == id) {
                entry.committeePubkeys.?.deinit();
                entry.committeePubkeys = null;
                entry.id = 0;
                entry.state = .free;
                return true;
            }
        }
        return false;
    }

    pub fn readyCount(self: *CommitteePubkeysCache, io: std.Io) usize {
        self.lock.lockSharedUncancelable(io);
        defer self.lock.unlockShared(io);
        var count: usize = 0;
        for (&self.entries) |*entry| count += @intFromBool(entry.state == .ready);
        return count;
    }

    pub fn aggregateParticipants(
        self: *CommitteePubkeysCache,
        io: std.Io,
        pubkey_cache: *const PubkeyCache,
        id: u32,
        slot: u64,
        committee_indices: []const u32,
        bits: []const u8,
        bit_len: usize,
    ) !?state_transition.CommitteeParticipants {
        self.lock.lockSharedUncancelable(io);
        defer self.lock.unlockShared(io);
        for (&self.entries) |*entry| {
            if (entry.state == .ready and entry.id == id) {
                return try entry.committeePubkeys.?.aggregateParticipants(io, pubkey_cache, slot, committee_indices, bits, bit_len);
            }
        }
        return null;
    }

    pub fn clear(self: *CommitteePubkeysCache, io: std.Io) void {
        self.lock.lockUncancelable(io);
        defer self.lock.unlock(io);
        for (&self.entries) |*entry| {
            if (entry.state == .ready) {
                entry.committeePubkeys.?.deinit();
                entry.committeePubkeys = null;
                entry.id = 0;
                entry.state = .free;
            }
        }
    }

    /// All compute tasks and readers must have stopped before this call.
    pub fn deinit(self: *CommitteePubkeysCache) void {
        for (&self.entries) |*entry| {
            if (entry.committeePubkeys) |*committeePubkeys| committeePubkeys.deinit();
        }
        self.init();
    }
};
