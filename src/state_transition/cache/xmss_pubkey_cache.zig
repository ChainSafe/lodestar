//! One XMSS validator registry per chain, shared across states and workers.
//! The first key seen at each index stays in the dense registry. Across Izar
//! upgrades a validator can also have a second key. Both identify a candidate
//! index, while duty lookups prefer the registered key in either upgrade order.
//! Callers supply trusted records and establish eligibility separately.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const SipHash = std.hash.SipHash64(1, 3);
const Pubkey = [40]u8;

const HashContext = struct {
    key: [SipHash.key_length]u8,

    pub fn hash(self: HashContext, pubkey: Pubkey) u32 {
        return @truncate(SipHash.toInt(&pubkey, &self.key));
    }

    pub fn eql(_: HashContext, a: Pubkey, b: Pubkey, _: usize) bool {
        return std.mem.eql(u8, &a, &b);
    }
};

// Insertion order supplies the validator index. No second copy of each key is needed.
const Map = std.array_hash_map.Custom(Pubkey, void, HashContext, true);
const Alternates = std.array_hash_map.Custom(Pubkey, u32, HashContext, true);
const Preferred = enum { primary, alternate };
const max_capacity = @min(std.math.maxInt(u32), std.math.maxInt(usize) / Alternates.DataList.capacityInBytes(1) / 2);

pub const XmssPubkeyCache = struct {
    pub const Key = Pubkey;

    allocator: Allocator,
    context: HashContext,
    entries: Map = .empty,
    // The two sparse maps append and roll back together. Their insertion
    // positions match, so no pointers into growable storage are retained.
    exceptions: std.array_hash_map.Auto(u32, Preferred) = .empty,
    alternates: Alternates = .empty,
    lock: Io.RwLock = .init,

    pub fn init(allocator: Allocator, io: Io) XmssPubkeyCache {
        var context: HashContext = undefined;
        io.random(&context.key);
        return .{ .allocator = allocator, .context = context };
    }

    /// The owner must exclude concurrent users before destroying the cache.
    pub fn deinit(self: *XmssPubkeyCache) void {
        self.entries.deinit(self.allocator);
        self.exceptions.deinit(self.allocator);
        self.alternates.deinit(self.allocator);
        self.* = undefined;
    }

    pub fn count(self: *const XmssPubkeyCache, io: Io) u32 {
        self.lockShared(io);
        defer self.unlockShared(io);
        return @intCast(self.entries.count());
    }

    pub fn capacity(self: *const XmssPubkeyCache, io: Io) usize {
        self.lockShared(io);
        defer self.unlockShared(io);
        return self.entries.capacity();
    }

    pub fn ensureTotalCapacity(self: *XmssPubkeyCache, io: Io, requested: usize) !void {
        if (requested > max_capacity) return error.CapacityOverflow;
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        if (requested <= self.entries.capacity()) return;
        if (requested > self.entries.entries.capacity) {
            try self.entries.entries.setCapacity(self.allocator, requested);
        }
        try self.entries.ensureTotalCapacityContext(self.allocator, requested, self.context);
    }

    /// Test-only reset. Stop all users first.
    pub fn clear(self: *XmssPubkeyCache, io: Io) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        self.entries.clearRetainingCapacity();
        self.exceptions.clearRetainingCapacity();
        self.alternates.clearRetainingCapacity();
    }

    /// Check both the index and the exact key against the queried state's registry.
    pub fn get(self: *const XmssPubkeyCache, io: Io, pubkey: Pubkey) ?u64 {
        self.lockShared(io);
        defer self.unlockShared(io);
        if (self.entries.getIndexContext(pubkey, self.context)) |index| return index;
        if (self.alternates.count() == 0) return null;
        return self.alternates.getContext(pubkey, self.context) orelse return null;
    }

    /// Returns the preferred duty key. Use the state's exact key for slashings.
    pub fn getPubkey(self: *const XmssPubkeyCache, io: Io, index: u64) ?Pubkey {
        self.lockShared(io);
        defer self.unlockShared(io);
        if (index >= self.entries.count()) return null;
        return self.preferredKeyUnlocked(@intCast(index));
    }

    /// Copy in input order under one lock. Leave output untouched on error.
    pub fn getPubkeys(self: *const XmssPubkeyCache, io: Io, indices: []const u64, out: []Pubkey) !void {
        if (indices.len != out.len) return error.InvalidLength;
        self.lockShared(io);
        defer self.unlockShared(io);
        const keys = self.entries.keys();
        for (indices) |index| {
            if (index >= keys.len) return error.InvalidIndex;
        }
        for (indices, out) |index, *key| key.* = self.preferredKeyUnlocked(@intCast(index));
    }

    fn preferredKeyUnlocked(self: *const XmssPubkeyCache, index: u32) Pubkey {
        const primary = &self.entries.keys()[index];
        if (self.exceptions.count() == 0) return primary.*;
        const slot = self.exceptions.getIndex(index) orelse return primary.*;
        return switch (self.exceptions.values()[slot]) {
            .primary => primary.*,
            .alternate => self.alternates.keys()[slot],
        };
    }

    fn matchesUnlocked(self: *const XmssPubkeyCache, index: u32, pubkey: Pubkey) bool {
        return std.mem.eql(u8, &self.entries.keys()[index], &pubkey) or
            self.alternates.getContext(pubkey, self.context) == index;
    }

    pub fn append(self: *XmssPubkeyCache, io: Io, pubkey: Pubkey, index: u64) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        const len = self.entries.count();
        if (index < len) {
            if (!self.matchesUnlocked(@intCast(index), pubkey)) return error.ConflictingPubkey;
            return;
        }
        if (index > len) return error.InvalidIndexToAppend;
        try self.appendUnlocked(&.{pubkey});
    }

    /// Trust the common prefix of a complete registry, including historical states.
    pub fn syncPubkeys(self: *XmssPubkeyCache, io: Io, keys: []const Pubkey) !void {
        const start = self.count(io);
        if (keys.len <= start) return;
        try self.syncSuffix(io, start, keys[start..]);
    }

    /// The caller copied the suffix starting at a previously observed count.
    /// Another writer may have filled part of that suffix during the copy.
    pub fn syncSuffix(self: *XmssPubkeyCache, io: Io, start: u32, keys: []const Pubkey) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);
        const len = self.entries.count();
        if (start > len) return error.InvalidIndexToAppend;
        const overlap = @min(len - start, keys.len);
        for (keys[0..overlap], start..) |incoming, index| {
            if (!self.matchesUnlocked(@intCast(index), incoming)) return error.ConflictingPubkey;
        }
        try self.appendUnlocked(keys[overlap..]);
    }

    /// Supply the trusted pre-upgrade validators and the results of that same
    /// Izar upgrade, in index order. Records or pointers to records must have
    /// a pubkey field of [48]u8 before and [40]u8 after the upgrade.
    /// Branches must share the BLS registry and agree on any registered key.
    /// Only this operation may introduce a second key at an existing index.
    /// Scratch space is proportional to the number of new exceptions.
    pub fn syncIzarUpgrade(
        self: *XmssPubkeyCache,
        allocator: Allocator,
        io: Io,
        pre: anytype,
        post: anytype,
    ) !void {
        if (pre.len != post.len) return error.InvalidLength;
        if (post.len > max_capacity) return error.CapacityOverflow;
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        const old_len = self.entries.count();
        const Change = struct { index: u32, preferred: Preferred };
        var changes: std.ArrayList(Change) = .empty;
        defer changes.deinit(allocator);
        for (0..@min(old_len, post.len)) |i| {
            const index: u32 = @intCast(i);
            const incoming: Pubkey = post[i].pubkey;
            if (self.matchesUnlocked(index, incoming)) continue;
            if (self.exceptions.contains(index)) return error.ConflictingPubkey;

            // Izar's legacy XMSS domain is 0. The zero padding alone does
            // not distinguish a registered key from a derived one.
            const bls: *const [48]u8 = &pre[i].pubkey;
            var legacy: Pubkey = @splat(0);
            std.crypto.hash.sha3.Keccak256.hash(bls ++ [_]u8{0}, legacy[0..32], .{});
            const preferred: Preferred = if (std.mem.eql(u8, &self.entries.keys()[index], &legacy))
                .alternate
            else if (std.mem.eql(u8, &incoming, &legacy))
                .primary
            else
                return error.ConflictingPubkey;
            try changes.append(allocator, .{ .index = index, .preferred = preferred });
        }

        const old_count = self.exceptions.count();
        try self.exceptions.ensureUnusedCapacity(self.allocator, changes.items.len);
        try self.alternates.ensureUnusedCapacityContext(self.allocator, changes.items.len, self.context);
        errdefer {
            self.exceptions.shrinkRetainingCapacity(old_count);
            self.alternates.shrinkRetainingCapacityContext(old_count, self.context);
        }
        for (changes.items) |change| {
            const key = post[change.index].pubkey;
            if (self.entries.containsContext(key, self.context)) return error.DuplicatePubkey;
            const result = self.alternates.getOrPutAssumeCapacityContext(key, self.context);
            if (result.found_existing) return error.DuplicatePubkey;
            std.debug.assert(result.index == self.exceptions.count());
            result.value_ptr.* = change.index;
            self.exceptions.putAssumeCapacityNoClobber(change.index, change.preferred);
        }

        if (post.len <= old_len) return;
        try self.entries.ensureTotalCapacityContext(self.allocator, post.len, self.context);
        errdefer self.entries.shrinkRetainingCapacityContext(old_len, self.context);
        for (old_len..post.len) |i| try self.insertAssumeCapacityUnlocked(post[i].pubkey);
    }

    fn appendUnlocked(self: *XmssPubkeyCache, keys: []const Pubkey) !void {
        if (keys.len == 0) return;
        const old_len = self.entries.count();
        if (keys.len > max_capacity - old_len) return error.CapacityOverflow;
        try self.entries.ensureTotalCapacityContext(self.allocator, old_len + keys.len, self.context);
        errdefer self.entries.shrinkRetainingCapacityContext(old_len, self.context);
        for (keys) |key| try self.insertAssumeCapacityUnlocked(key);
    }

    fn insertAssumeCapacityUnlocked(self: *XmssPubkeyCache, key: Pubkey) !void {
        if (self.alternates.count() != 0 and self.alternates.containsContext(key, self.context))
            return error.DuplicatePubkey;
        if (self.entries.getOrPutAssumeCapacityContext(key, self.context).found_existing)
            return error.DuplicatePubkey;
    }

    fn lockShared(self: *const XmssPubkeyCache, io: Io) void {
        @constCast(&self.lock).lockSharedUncancelable(io);
    }

    fn unlockShared(self: *const XmssPubkeyCache, io: Io) void {
        @constCast(&self.lock).unlockShared(io);
    }
};

test {
    _ = @import("xmss_pubkey_cache_test.zig");
}
