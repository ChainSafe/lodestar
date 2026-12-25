//! One append-only XMSS validator registry per chain, shared across states and workers.
//! Callers supply trusted registry entries. Membership establishes neither ownership
//! nor eligibility. A branch with different keys at existing indices needs separate
//! resolution before it can use this cache for indexed verification.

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
const max_capacity = @min(std.math.maxInt(u32), std.math.maxInt(usize) / Map.DataList.capacityInBytes(1) / 2);

pub const XmssPubkeyCache = struct {
    pub const Key = Pubkey;

    allocator: Allocator,
    context: HashContext,
    entries: Map = .empty,
    lock: Io.RwLock = .init,

    pub fn init(allocator: Allocator, io: Io) XmssPubkeyCache {
        var context: HashContext = undefined;
        io.random(&context.key);
        return .{ .allocator = allocator, .context = context };
    }

    /// The owner must exclude concurrent users before destroying the cache.
    pub fn deinit(self: *XmssPubkeyCache) void {
        self.entries.deinit(self.allocator);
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
    }

    /// Check the returned candidate against the queried state's registry.
    pub fn get(self: *const XmssPubkeyCache, io: Io, pubkey: Pubkey) ?u64 {
        self.lockShared(io);
        defer self.unlockShared(io);
        return self.entries.getIndexContext(pubkey, self.context);
    }

    pub fn getPubkey(self: *const XmssPubkeyCache, io: Io, index: u64) ?Pubkey {
        self.lockShared(io);
        defer self.unlockShared(io);
        if (index >= self.entries.count()) return null;
        return self.entries.keys()[@intCast(index)];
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
        for (indices, out) |index, *key| key.* = keys[@intCast(index)];
    }

    pub fn append(self: *XmssPubkeyCache, io: Io, pubkey: Pubkey, index: u64) !void {
        try self.lock.lock(io);
        defer self.lock.unlock(io);

        const len = self.entries.count();
        if (index < len) {
            if (!std.mem.eql(u8, &self.entries.keys()[@intCast(index)], &pubkey)) return error.ConflictingPubkey;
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
        for (self.entries.keys()[start..][0..overlap], keys[0..overlap]) |*cached, *incoming| {
            if (!std.mem.eql(u8, cached, incoming)) return error.ConflictingPubkey;
        }
        try self.appendUnlocked(keys[overlap..]);
    }

    fn appendUnlocked(self: *XmssPubkeyCache, keys: []const Pubkey) !void {
        if (keys.len == 0) return;
        const old_len = self.entries.count();
        if (keys.len > max_capacity - old_len) return error.CapacityOverflow;
        try self.entries.ensureTotalCapacityContext(self.allocator, old_len + keys.len, self.context);
        errdefer self.entries.shrinkRetainingCapacityContext(old_len, self.context);
        for (keys) |key| {
            if (self.entries.getOrPutAssumeCapacityContext(key, self.context).found_existing)
                return error.DuplicatePubkey;
        }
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
