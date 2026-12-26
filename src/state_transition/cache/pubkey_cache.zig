//! Lock-protected, append-only cache for validator BLS public keys.
//!
//! The cache maps each validator index to a compressed public key and its
//! uncompressed affine form. It provides:
//! 1. Lookup by validator index or compressed public key.
//! 2. Aggregation by validator index.
//! 3. Bulk synchronization from a validator list.
//!
//! # Safety
//!
//! Decoding rejects malformed compressed encodings and off-curve points. It
//! does not reject cryptographically invalid keys.
//!
//! Before cache insertion, each population path must establish these properties:
//!
//! 1. An append caller must reject cryptographically invalid keys.
//! 2. Bulk synchronization must use state whose validator additions passed
//!    deposit proof-of-possession validation.
//! 3. Snapshot installation must use a file produced from such a cache and
//!    protected from untrusted modification.

const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const bls = @import("bls");
const getBit = @import("bit_array").getBit;
const types = @import("consensus_types");
const Validator = types.phase0.Validator.Type;
const pq_registration_cache = @import("./pq_registration_cache.zig");
const PqPubkey = types.primitive.PQPubkey.Type;
const PqPubkeyContext = pq_registration_cache.PqPubkeyContext;
const PqPubkeyRegistrants = pq_registration_cache.PqPubkeyRegistrants;
const izar = @import("../utils/izar.zig");

const HashKey = [std.hash.SipHash64(1, 3).key_length]u8;
pub const uncompress_batch_size = 1000;

fn uncompressBatch(
    validators: []const *const Validator,
    prepared: []bls.PublicKey,
    batch_error: *?bls.BlstError,
) void {
    std.debug.assert(validators.len == prepared.len);
    std.debug.assert(validators.len <= uncompress_batch_size);

    for (validators, prepared) |validator, *affine| {
        affine.* = bls.PublicKey.uncompress(&validator.pubkey) catch |err| {
            batch_error.* = err;
            return;
        };
    }
}

/// `ordinal` counts the validator indices that a key was seen at
const XmssIndexKey = struct { pubkey: PqPubkey, ordinal: u32 };

const XmssIndexContext = struct {
    hash_key: HashKey,

    pub fn hash(self: XmssIndexContext, key: XmssIndexKey) u64 {
        const pubkey_context: PqPubkeyContext = .{ .hash_key = self.hash_key };
        return pubkey_context.hash(key.pubkey) +% key.ordinal;
    }

    pub fn eql(_: XmssIndexContext, a: XmssIndexKey, b: XmssIndexKey) bool {
        return a.ordinal == b.ordinal and std.mem.eql(u8, &a.pubkey, &b.pubkey);
    }
};

const XmssIndexMap = std.HashMapUnmanaged(XmssIndexKey, u32, XmssIndexContext, std.hash_map.default_max_load_percentage);

/// Keyed hashing prevents an untrusted set of compressed pubkeys from forcing
/// pathological probe chains in the reverse lookup.
pub const PubkeyHashContext = struct {
    hash_key: HashKey,

    pub fn hash(self: PubkeyHashContext, pubkey: [48]u8) u32 {
        return @truncate(std.hash.SipHash64(1, 3).toInt(&pubkey, &self.hash_key));
    }

    pub fn eql(
        _: PubkeyHashContext,
        lhs: [48]u8,
        rhs: [48]u8,
        _: usize,
    ) bool {
        return std.mem.eql(u8, &lhs, &rhs);
    }
};

/// The dense entry index is the validator index. Production code only appends,
/// so insertion order permanently supplies both lookup directions:
/// compressed pubkey -> validator index and validator index -> affine pubkey.
pub const PubkeyMap = std.array_hash_map.Custom(
    [48]u8,
    bls.PublicKey,
    PubkeyHashContext,
    true,
);

// Bound capacity by both the map's u32 index space and the largest dense
// allocation that can grow without overflowing usize.
const dense_capacity_limit =
    std.math.maxInt(usize) / PubkeyMap.DataList.capacityInBytes(1);
pub const max_capacity: usize = @min(
    @as(usize, std.math.maxInt(u32)),
    dense_capacity_limit / 2,
);

/// Append-only pubkey cache.
///
/// Shared by all states, so it only holds validators that have the same index on every branch.
/// Look up validators that may not be activated yet through `EpochCache`, which reads the state.
///
/// ArrayHashMap storage may move when it grows, so every access is protected by
/// the cache-owned read/write lock. Readers copy values out before releasing
/// the shared lock; no pointer into the map escapes. Production mutations only
/// append (and occasionally grow). `clear` exists for tests/API compatibility
/// and retains all allocated capacity.
pub const PubkeyCache = struct {
    allocator: std.mem.Allocator,
    entries: PubkeyMap,
    hash_key: HashKey,
    /// Guards movable map storage and serializes cache allocator use.
    lock: std.Io.RwLock,
    /// Validators that registered each PQ public key, shared by all states like `entries`
    pq_registrants: PqPubkeyRegistrants,
    /// Every index at which a validator of an Izar state holds each XMSS public key. Until the Izar fork epoch is
    /// finalized, branches can disagree on the key of an index and on the index of a key, so each index must be
    /// confirmed against the record of the state, see `findXmssValidatorIndex`
    xmss_indices: XmssIndexMap,
    /// The XMSS public key of each validator index that can sign in Izar, null for the others. The upgrade can give an
    /// index a key that signs on one branch, and on another a derived key whose validator it exits. Only the former is
    /// kept, so the entry is the key of every branch where the validator is active. Signers that may not be active,
    /// such as those of slashings, must take their key from the state
    xmss_pubkeys: std.ArrayList(?PqPubkey),

    pub fn init(allocator: std.mem.Allocator, io: std.Io) PubkeyCache {
        var hash_key: HashKey = undefined;
        io.random(&hash_key);
        return .{
            .allocator = allocator,
            .entries = .empty,
            .hash_key = hash_key,
            .lock = .init,
            .pq_registrants = .init(allocator, io),
            .xmss_indices = .empty,
            .xmss_pubkeys = .empty,
        };
    }

    pub fn initCapacity(
        allocator: std.mem.Allocator,
        io: std.Io,
        initial_capacity: usize,
    ) !PubkeyCache {
        try validateCapacity(initial_capacity);

        var self = init(allocator, io);
        errdefer self.deinit();
        try self.ensureTotalCapacityExactUnlocked(initial_capacity);
        return self;
    }

    /// The owner must exclude concurrent users before destroying the cache.
    pub fn deinit(self: *PubkeyCache) void {
        self.entries.deinit(self.allocator);
        self.pq_registrants.deinit();
        self.xmss_indices.deinit(self.allocator);
        self.xmss_pubkeys.deinit(self.allocator);
        self.* = undefined;
    }

    pub fn hashContext(self: *const PubkeyCache) PubkeyHashContext {
        return .{ .hash_key = self.hash_key };
    }

    /// Reserve exactly `new_capacity` entries when growing dense storage.
    /// Existing larger capacity is retained.
    pub fn ensureTotalCapacity(
        self: *PubkeyCache,
        io: std.Io,
        new_capacity: usize,
    ) !void {
        try validateCapacity(new_capacity);
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        try self.ensureTotalCapacityExactUnlocked(new_capacity);
    }

    /// Test/reset API. Production operation is append-only and does not call
    /// this method. Capacity is retained to avoid turning reset into a resize.
    pub fn clear(self: *PubkeyCache, io: std.Io) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        self.entries.clearRetainingCapacity();
        self.xmss_indices.clearRetainingCapacity();
        self.xmss_pubkeys.clearRetainingCapacity();
        try self.pq_registrants.clear(io);
    }

    pub fn count(self: *const PubkeyCache, io: std.Io) u32 {
        self.lockShared(io);
        defer self.unlockShared(io);
        return @intCast(self.entries.count());
    }

    pub fn capacity(self: *const PubkeyCache, io: std.Io) usize {
        self.lockShared(io);
        defer self.unlockShared(io);
        return self.entries.capacity();
    }

    /// Get the validator index for a compressed pubkey, if cached.
    pub fn get(self: *const PubkeyCache, io: std.Io, pubkey: [48]u8) ?u64 {
        self.lockShared(io);
        defer self.unlockShared(io);
        const index = self.entries.getIndexContext(pubkey, self.hashContext()) orelse
            return null;
        return @intCast(index);
    }

    /// Add the XMSS public keys of all validators of an Izar state.
    pub fn addXmssPubkeys(self: *PubkeyCache, io: std.Io, validators: []const *const types.izar.Validator.Type, izar_fork_epoch: u64) !void {
        try validateCapacity(validators.len);
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        try self.xmss_indices.ensureTotalCapacityContext(self.allocator, @intCast(validators.len), .{ .hash_key = self.hash_key });
        const known = self.xmss_pubkeys.items.len;
        if (known < validators.len) try self.xmss_pubkeys.appendNTimes(self.allocator, null, validators.len - known);
        for (validators, 0..) |validator, index| {
            try self.addXmssIndexUnlocked(&validator.pubkey, @intCast(index));
            // The upgrade exits every validator with a derived key, except a slashed one
            if (validator.exit_epoch <= izar_fork_epoch or self.isDerivedXmssPubkeyUnlocked(index, &validator.pubkey)) continue;
            self.xmss_pubkeys.items[index] = validator.pubkey;
        }
    }

    /// Add the XMSS public key of a validator created after the upgrade, which can sign.
    pub fn addXmssPubkey(self: *PubkeyCache, io: std.Io, pubkey: PqPubkey, index: u64) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        if (index > self.xmss_pubkeys.items.len) return error.InvalidIndexToAppend;
        try self.addXmssIndexUnlocked(&pubkey, @intCast(index));
        if (index == self.xmss_pubkeys.items.len) {
            try self.xmss_pubkeys.append(self.allocator, pubkey);
        } else {
            self.xmss_pubkeys.items[@intCast(index)] = pubkey;
        }
    }

    fn addXmssIndexUnlocked(self: *PubkeyCache, pubkey: *const PqPubkey, index: u32) !void {
        var key: XmssIndexKey = .{ .pubkey = pubkey.*, .ordinal = 0 };
        while (true) : (key.ordinal += 1) {
            const entry = try self.xmss_indices.getOrPutContext(self.allocator, key, .{ .hash_key = self.hash_key });
            if (!entry.found_existing) entry.value_ptr.* = index;
            if (entry.value_ptr.* == index) return;
        }
    }

    fn isDerivedXmssPubkeyUnlocked(self: *const PubkeyCache, index: usize, pubkey: *const PqPubkey) bool {
        if (!izar.isLegacyDigestShape(pubkey) or index >= self.entries.count()) return false;
        return std.mem.eql(u8, &izar.computeLegacyXmssPubkey(&self.entries.keys()[index]), pubkey);
    }

    /// The `ordinal`-th index that `pubkey` was seen at, null after the last one. It may be the index of another branch.
    pub fn getXmss(self: *const PubkeyCache, io: std.Io, pubkey: PqPubkey, ordinal: u32) ?u64 {
        self.lockShared(io);
        defer self.unlockShared(io);
        return self.xmss_indices.getContext(.{ .pubkey = pubkey, .ordinal = ordinal }, .{ .hash_key = self.hash_key }) orelse return null;
    }

    /// Number of validator indices whose XMSS public key was loaded, including those that `getXmssPubkey` has no key for
    pub fn xmssCount(self: *const PubkeyCache, io: std.Io) u32 {
        self.lockShared(io);
        defer self.unlockShared(io);
        return @intCast(self.xmss_pubkeys.items.len);
    }

    pub fn getXmssPubkey(self: *const PubkeyCache, io: std.Io, index: u64) ?PqPubkey {
        self.lockShared(io);
        defer self.unlockShared(io);
        return if (index < self.xmss_pubkeys.items.len) self.xmss_pubkeys.items[@intCast(index)] else null;
    }

    /// Get the affine pubkey for a validator index. A value is returned so no
    /// pointer into movable map storage escapes the shared lock.
    pub fn getPubkey(
        self: *const PubkeyCache,
        io: std.Io,
        index: u64,
    ) ?bls.PublicKey {
        self.lockShared(io);
        defer self.unlockShared(io);
        if (index >= self.entries.count()) return null;
        return self.entries.values()[@intCast(index)];
    }

    /// Get the compressed pubkey bytes for a validator index. A value is
    /// returned so no pointer into movable map storage escapes the shared
    /// lock.
    pub fn getPubkeyBytes(
        self: *const PubkeyCache,
        io: std.Io,
        index: u64,
    ) ?[48]u8 {
        self.lockShared(io);
        defer self.unlockShared(io);
        if (index >= self.entries.count()) return null;
        return self.entries.keys()[@intCast(index)];
    }

    /// Copy affine pubkeys for a batch of validator indices while holding one
    /// shared lock. The output is left unchanged when an index is invalid.
    pub fn getPubkeys(
        self: *const PubkeyCache,
        io: std.Io,
        indices: []const u64,
        out: []bls.PublicKey,
    ) !void {
        self.getParticipantPubkeys(io, indices, out, null) catch |err| switch (err) {
            error.PubkeyNotFound => return error.InvalidIndex,
            else => return err,
        };
    }

    pub fn getParticipantPubkeys(
        self: *const PubkeyCache,
        io: std.Io,
        indices: []const u64,
        out: []bls.PublicKey,
        diag: ?*Diagnostics,
    ) !void {
        if (indices.len != out.len) try Diagnostics.fail(diag, error.InvalidLength, "indices={d} output_len={d}", .{ indices.len, out.len });

        self.lockShared(io);
        defer self.unlockShared(io);

        const values = self.entries.values();
        for (indices, 0..) |index, position| {
            if (index >= values.len) try Diagnostics.fail(
                diag,
                error.PubkeyNotFound,
                "validator_index={d} cached_validators={d} position={d}",
                .{ index, values.len, position },
            );
        }
        for (indices, out) |index, *pubkey| {
            pubkey.* = values[@intCast(index)];
        }
    }

    /// Resolve a batch of compressed pubkeys to validator indices while
    /// holding one shared lock.
    pub fn getValidatorIndices(
        self: *const PubkeyCache,
        io: std.Io,
        pubkeys: []const [48]u8,
        out: []u64,
    ) !void {
        if (pubkeys.len != out.len) return error.InvalidLength;

        self.lockShared(io);
        defer self.unlockShared(io);

        const context = self.hashContext();
        for (pubkeys, out) |pubkey, *index| {
            index.* = @intCast(self.entries.getIndexContext(pubkey, context) orelse
                return error.PubkeyNotFound);
        }
    }

    /// Aggregate the pubkeys at the requested validator indices.
    pub fn aggregate(
        self: *const PubkeyCache,
        io: std.Io,
        indices: []const u64,
    ) !bls.PublicKey {
        return self.aggregateIndices(io, u64, indices);
    }

    /// Aggregate the pubkeys at indices of the requested integer type.
    pub fn aggregateIndices(
        self: *const PubkeyCache,
        io: std.Io,
        comptime Index: type,
        indices: []const Index,
    ) !bls.PublicKey {
        if (indices.len == 0) return error.InvalidLength;

        self.lockShared(io);
        defer self.unlockShared(io);

        const values = self.entries.values();
        var aggregate_pubkey: bls.AggregatePublicKey = .{};
        var adder = bls.AggregatePublicKey.BatchAdder.init(&aggregate_pubkey);
        for (indices) |index| {
            if (index >= values.len) return error.InvalidIndex;
            adder.add(&values[@intCast(index)]);
        }
        adder.finish();
        return aggregate_pubkey.toPublicKey();
    }

    /// Add the pubkeys at `indices` to `sum`.
    pub fn sumIndices(
        self: *const PubkeyCache,
        io: std.Io,
        indices: []const u32,
        sum: *bls.AggregatePublicKey,
    ) !void {
        self.lockShared(io);
        defer self.unlockShared(io);

        const values = self.entries.values();
        var adder = bls.AggregatePublicKey.BatchAdder.init(sum);
        for (indices) |index| {
            if (index >= values.len) return error.InvalidIndex;
            adder.add(&values[index]);
        }
        adder.finish();
    }

    /// Add to `sum` the pubkeys of the `members` whose bit at `bit_offset + i`
    /// in `bits` equals `participating`. `bits` must cover every member.
    pub fn sumMembersByBit(
        self: *const PubkeyCache,
        io: std.Io,
        members: []const u32,
        bits: []const u8,
        bit_offset: usize,
        participating: bool,
        sum: *bls.AggregatePublicKey,
    ) !void {
        std.debug.assert(bit_offset + members.len <= bits.len * 8);

        self.lockShared(io);
        defer self.unlockShared(io);

        const values = self.entries.values();
        var adder = bls.AggregatePublicKey.BatchAdder.init(sum);
        for (members, bit_offset..) |index, bit| {
            const is_set = getBit(bits, bit);
            if (is_set != participating) continue;
            if (index >= values.len) return error.InvalidIndex;
            adder.add(&values[index]);
        }
        adder.finish();
    }

    /// Append a compressed pubkey at the next validator index. Supplying an
    /// already-cached index is an idempotent consistency check.
    pub fn append(
        self: *PubkeyCache,
        io: std.Io,
        pubkey: [48]u8,
        index: u64,
    ) !void {
        return self.appendWithDiagnostics(io, pubkey, index, null);
    }

    pub fn appendWithDiagnostics(
        self: *PubkeyCache,
        io: std.Io,
        pubkey: [48]u8,
        index: u64,
        diag: ?*Diagnostics,
    ) !void {
        errdefer Diagnostics.fallback(diag, "operation=append_validator_pubkey validator_index={d} pubkey=0x{x}", .{ index, &pubkey });
        const affine = try bls.PublicKey.uncompress(&pubkey);

        try self.lock.lock(io);
        defer self.lock.unlock(io);

        const current_len = self.entries.count();
        if (index < current_len) {
            if (!std.mem.eql(
                u8,
                &self.entries.keys()[@intCast(index)],
                &pubkey,
            )) try Diagnostics.fail(
                diag,
                error.ConflictingPubkey,
                "validator_index={d} expected=0x{x} actual=0x{x}",
                .{ index, &self.entries.keys()[@intCast(index)], &pubkey },
            );
            return;
        }
        if (index > current_len) try Diagnostics.fail(diag, error.InvalidIndexToAppend, "expected={d} actual={d}", .{ current_len, index });
        if (self.entries.getIndexContext(pubkey, self.hashContext())) |existing_index| {
            try Diagnostics.fail(diag, error.DuplicatePubkey, "existing_index={d} new_index={d} pubkey=0x{x}", .{ existing_index, index, &pubkey });
        }

        try validateCapacity(current_len + 1);
        try self.ensureTotalCapacityAmortizedUnlocked(current_len + 1);
        self.entries.putAssumeCapacityNoClobberContext(
            pubkey,
            affine,
            self.hashContext(),
        );
    }

    /// Populate the cache from the missing suffix of a validator list. Existing
    /// entries are trusted as the application's unforkable singleton history.
    pub fn syncPubkeys(
        self: *PubkeyCache,
        allocator: std.mem.Allocator,
        io: std.Io,
        validators: []const *const Validator,
    ) !void {
        try validateCapacity(validators.len);

        self.lockShared(io);
        const already_synced = validators.len <= self.entries.count();
        self.unlockShared(io);
        if (already_synced) return;

        try self.lock.lock(io);
        defer self.lock.unlock(io);

        const old_len = self.entries.count();
        if (validators.len <= old_len) return;

        const suffix = validators[old_len..];
        const prepared = try allocator.alloc(bls.PublicKey, suffix.len);
        defer allocator.free(prepared);

        const batch_count = (suffix.len - 1) / uncompress_batch_size + 1;
        const batch_errors = try allocator.alloc(?bls.BlstError, batch_count);
        defer allocator.free(batch_errors);
        @memset(batch_errors, null);

        var group: std.Io.Group = .init;
        errdefer group.cancel(io);
        // `async` bounds worker growth and runs excess batches on the caller.
        for (batch_errors, 0..) |*batch_error, batch_index| {
            const batch_start = batch_index * uncompress_batch_size;
            const batch_end = @min(batch_start + uncompress_batch_size, suffix.len);
            group.async(io, uncompressBatch, .{
                suffix[batch_start..batch_end],
                prepared[batch_start..batch_end],
                batch_error,
            });
        }
        try group.await(io);

        for (batch_errors) |batch_error| {
            if (batch_error) |err| return err;
        }

        try self.ensureTotalCapacityAmortizedUnlocked(validators.len);

        const context = self.hashContext();
        for (suffix, prepared) |validator, affine| {
            const result = self.entries.getOrPutAssumeCapacityContext(
                validator.pubkey,
                context,
            );
            if (result.found_existing) {
                self.entries.shrinkRetainingCapacityContext(old_len, context);
                return error.DuplicatePubkey;
            }
            result.value_ptr.* = affine;
        }
    }

    fn validateCapacity(requested_capacity: usize) !void {
        if (requested_capacity > max_capacity) return error.CapacityOverflow;
    }

    fn ensureTotalCapacityAmortizedUnlocked(
        self: *PubkeyCache,
        new_capacity: usize,
    ) !void {
        try self.entries.ensureTotalCapacityContext(
            self.allocator,
            new_capacity,
            self.hashContext(),
        );
    }

    fn ensureTotalCapacityExactUnlocked(
        self: *PubkeyCache,
        new_capacity: usize,
    ) !void {
        if (new_capacity <= self.entries.capacity()) return;
        if (new_capacity > self.entries.entries.capacity) {
            try self.entries.entries.setCapacity(self.allocator, new_capacity);
        }
        try self.entries.ensureTotalCapacityContext(
            self.allocator,
            new_capacity,
            self.hashContext(),
        );
    }

    fn lockShared(self: *const PubkeyCache, io: std.Io) void {
        @constCast(&self.lock).lockSharedUncancelable(io);
    }

    fn unlockShared(self: *const PubkeyCache, io: std.Io) void {
        @constCast(&self.lock).unlockShared(io);
    }
};

test {
    _ = @import("pubkey_cache_test.zig");
}
