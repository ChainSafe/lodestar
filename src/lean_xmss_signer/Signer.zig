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
/// The caller can erase the seed as soon as `create` or `open` returns.
/// The signer keeps its own copy in memory and wipes it in `deinit`.
pub const Signer = opaque {
    /// Use only for a key that has never signed. Pass the allocator used
    /// to build `tree`. Only a successful call frees the tree's storage.
    pub fn create(
        allocator: Allocator,
        io: Io,
        parent: Io.Dir,
        seed: *const xmss.Seed,
        tree: *xmss.SigningTree,
    ) !*Signer {
        const state = try allocator.create(State);
        errdefer allocator.destroy(state);
        const subtree = try tree.prepareSubtree(seed, tree.leaves.first);
        const store = try Store.create(allocator, io, parent, tree);
        state.* = .{
            .store = store,
            .seed = seed.*,
            .subtree = subtree,
        };
        tree.deinit(allocator);
        return @ptrCast(state);
    }

    /// Supply a trusted public key. Opening prepares the first available
    /// leaf's subtree without reserving any leaves. Returns
    /// `error.KeyExhausted` if none remain.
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
        const index = try store.nextLeaf(cache.leaves);
        const subtree = try xmss.Subtree.fromCache(seed, key, index, &cache);
        state.* = .{
            .store = store,
            .seed = seed.*,
            .subtree = subtree,
        };
        return @ptrCast(state);
    }

    /// Wait for all calls on this signer to finish. Pass the same allocator
    /// used for `create` or `open`.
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
    /// A failure during subtree preparation or signing consumes the leaf.
    /// If saving a reservation fails, subsequent calls return
    /// `error.SignerStateUnknown`. Close and reopen the signer to resume.
    pub fn sign(self: *Signer, io: Io, message: *const xmss.Message) !xmss.Signature {
        const state: *State = @ptrCast(@alignCast(self));
        try state.mutex.lock(io);
        defer state.mutex.unlock(io);

        const index = try state.store.takeLeaf(io, state.subtree.key_leaves);
        if (!state.subtree.leaves.contains(index)) {
            state.subtree = try state.prepareSubtree(io, index);
        }
        return state.subtree.sign(&state.seed, index, message);
    }
};

test {
    _ = @import("Signer_test.zig");
}
