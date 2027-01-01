const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const xmss = @import("lean_xmss");
const Store = @import("Store.zig");
const TreeCache = @import("TreeCache.zig");

const State = struct {
    store: Store,
    seed: xmss.Seed,
    subtree: xmss.Subtree,
    mutex: Io.Mutex = .init,

    fn prepareSubtree(self: *const State, io: Io, index: u32) !xmss.Subtree {
        const file = try self.store.openTree(io);
        defer file.close(io);
        const cache: TreeCache = .{ .io = io, .file = file, .leaves = self.subtree.key_leaves };
        return xmss.Subtree.fromCache(&self.seed, &self.store.key, index, &cache);
    }
};

/// A signer locks one key's directory and reserves up to 1,024 leaves
/// at a time. After `deinit` or a crash, the next signer skips any unused
/// leaves in the last reservation.
///
/// The caller can erase the seed as soon as `open` returns.
/// The signer keeps its own copy in memory and wipes it in `deinit`.
pub const Signer = opaque {
    /// Supply a trusted public key. Opening prepares the first available
    /// leaf's subtree without reserving any leaves. Returns
    /// `error.KeyExhausted` if none remain.
    ///
    /// `error.KeyNotFound` means the key directory is absent. Missing or
    /// corrupt history returns `error.InvalidSignerState`.
    /// `error.WrongSeed` means the seed does not match the key at any size.
    /// On `error.MissingTreeCache` or `error.InvalidCache`, call
    /// `installTreeCache` with the correct tree before retrying.
    pub fn open(
        allocator: Allocator,
        io: Io,
        parent: Io.Dir,
        seed: *const xmss.Seed,
        key: *const xmss.PublicKey,
    ) !*Signer {
        const state = try allocator.create(State);
        errdefer allocator.destroy(state);
        var store = try Store.open(allocator, io, parent, key);
        errdefer store.close(allocator, io);
        const file = try store.openTree(io);
        defer file.close(io);
        const cache = try TreeCache.readHeader(io, file);
        // A shortened range could make nextLeaf report exhaustion before fromCache checks it.
        try xmss.Subtree.validateCacheRange(seed, key, cache.leaves);
        const index = try store.nextLeaf(cache.leaves);
        const subtree = try xmss.Subtree.fromCache(seed, key, index, &cache);
        state.* = .{
            .store = store,
            .seed = seed.*,
            .subtree = subtree,
        };
        return @ptrCast(state);
    }

    /// The caller must stop new calls and wait for outstanding calls to finish
    /// before `deinit`. Pass the allocator used for `open`.
    pub fn deinit(self: *Signer, allocator: Allocator, io: Io) void {
        const state: *State = @ptrCast(@alignCast(self));
        std.crypto.secureZero(u8, &state.seed);
        state.store.close(allocator, io);
        allocator.destroy(state);
    }

    pub fn publicKey(self: *const Signer) xmss.PublicKey {
        const state: *const State = @ptrCast(@alignCast(self));
        return state.store.key;
    }

    /// Includes unused leaves in this signer's current reservation.
    /// Closing the signer forfeits those leaves.
    pub fn remainingLeaves(self: *Signer, io: Io) !u64 {
        const state: *State = @ptrCast(@alignCast(self));
        try state.mutex.lock(io);
        defer state.mutex.unlock(io);
        return state.store.remainingLeaves(state.subtree.key_leaves);
    }

    /// Calls are serialized and require no allocator.
    /// Subtree preparation can be retried without consuming a leaf.
    /// Once signing begins, the leaf is spent even if signing fails.
    ///
    /// After an I/O error, close the signer, fix the storage issue and
    /// reopen it. The same error can come from reading the cache or
    /// saving a reservation. A failed save may have replaced `state`,
    /// so subsequent calls to `sign` and `remainingLeaves` return
    /// `error.SignerStateUnknown` until the signer is reopened.
    pub fn sign(self: *Signer, io: Io, message: *const xmss.Message) !xmss.Signature {
        const state: *State = @ptrCast(@alignCast(self));
        try state.mutex.lock(io);
        defer state.mutex.unlock(io);

        const leaves = state.subtree.key_leaves;
        const next = try state.store.nextLeaf(leaves);
        if (!state.subtree.leaves.contains(next)) {
            state.subtree = try state.prepareSubtree(io, next);
        }

        const index = try state.store.takeLeaf(io, leaves);
        std.debug.assert(index == next);
        return state.subtree.sign(&state.seed, index, message);
    }
};

test {
    _ = @import("signer_test.zig");
}
