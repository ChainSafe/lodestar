//! leanXMSS, the stateful hash-based signature scheme of the PQ consensus spec, from leanVM's
//! `lean_xmss` crate over the Rust crate in `rust/leanvm`, which `build.zig` builds with cargo
//! and links into this module. The `leanvm` module aggregates these signatures into proofs.
//!
//! A key signs once at each of its leaves. Signing two different messages at one leaf breaks the
//! key, and nothing here records which leaves were used: the caller owns the leaf schedule.
//!
//! The spec's key has a leaf for each of `2^32` indices, which takes hours to generate.
//! `SecretKey.generatePruned` builds a key over a range of leaves, which signs inside it only.
//! The range is part of the key: keys of one seed over different ranges have different public
//! keys. A signature carries the leaf it was made at, and `verify` checks it at that leaf.

const std = @import("std");
const c = @import("constants");
const options = @import("xmss_options");
pub const erc8517 = @import("erc8517.zig");
/// Rust's global allocator in `rust/leanvm`, which this module links: whatever leanVM allocates, keys, signatures
/// and proofs alike.
pub const leanvm_allocator = @import("leanvm_allocator.zig");

comptime {
    if (!options.lean_xmss_available) @compileError("rust/leanvm is not built for this target, see build.zig");
    @export(&leanvm_allocator.alloc, .{ .name = "lodestar_leanvm_alloc" });
    @export(&leanvm_allocator.free, .{ .name = "lodestar_leanvm_free" });
}

pub const Seed = [32]u8;
/// A public key: its public parameter `P`, then the root of its Merkle tree.
pub const PublicKey = [c.XMSS_PUBKEY_SIZE]u8;
pub const Message = [c.XMSS_MESSAGE_SIZE]u8;
pub const Signature = [c.XMSS_SIGNATURE_SIZE]u8;
pub const LeafIndex = u32;

pub const Error = error{
    /// A key needs at least one leaf.
    EmptyLeafRange,
    LeafOutOfRange,
    /// Bytes that are not the cache of the key with the seed and public key given.
    InvalidCache,
    /// leanVM panicked: when signing, only if no randomizer gives an admissible encoding, which
    /// has negligible probability.
    Internal,
};

const Status = enum(i32) {
    ok,
    empty_range,
    leaf_out_of_range,
    invalid_cache,
    panic,
    _,
};

fn check(status: Status) Error!void {
    return switch (status) {
        .ok => {},
        .empty_range => error.EmptyLeafRange,
        .leaf_out_of_range => error.LeafOutOfRange,
        .invalid_cache => error.InvalidCache,
        .panic, _ => error.Internal,
    };
}

/// `rust/leanvm/src/xmss.rs`, which nothing checks these declarations against. The crate
/// asserts that leanVM's sizes are those of `constants`.
const ffi = struct {
    const Key = opaque {};

    extern fn lodestar_xmss_key_generate(seed: *const Seed, first_leaf: LeafIndex, last_leaf: LeafIndex, out_key: **Key) Status;
    extern fn lodestar_xmss_key_from_cache(
        seed: *const Seed,
        public_key: *const PublicKey,
        cache: [*]const u8,
        cache_len: usize,
        out_key: **Key,
    ) Status;
    extern fn lodestar_xmss_key_free(key: *Key) void;
    extern fn lodestar_xmss_key_public_key(key: *const Key, out_public_key: *PublicKey) void;
    extern fn lodestar_xmss_key_leaf_range(key: *const Key, out_first_leaf: *LeafIndex, out_last_leaf: *LeafIndex) void;
    extern fn lodestar_xmss_key_cache_len(key: *const Key) usize;
    /// Fails with `invalid_cache` unless `out_len` is `lodestar_xmss_key_cache_len`.
    extern fn lodestar_xmss_key_cache_write(key: *const Key, out: [*]u8, out_len: usize) Status;
    extern fn lodestar_xmss_sign(key: *const Key, message: *const Message, leaf_index: LeafIndex, out_signature: *Signature) Status;
    extern fn lodestar_xmss_verify(public_key: *const PublicKey, message: *const Message, signature: *const Signature) bool;
};

/// Whether `signature` is `pubkey`'s signature of `message` at the leaf `signature` carries
/// (the spec's `xmss_verify`).
pub fn verify(
    pubkey: *const [c.XMSS_PUBKEY_SIZE]u8,
    message: *const [c.XMSS_MESSAGE_SIZE]u8,
    signature: *const [c.XMSS_SIGNATURE_SIZE]u8,
) bool {
    return ffi.lodestar_xmss_verify(pubkey, message, signature);
}

/// The leaf `signature` claims to be made at: its first four bytes, big-endian.
pub fn signatureLeafIndex(signature: *const Signature) LeafIndex {
    return std.mem.readInt(LeafIndex, signature[0..4], .big);
}

pub const LeafRange = struct {
    first: LeafIndex,
    last: LeafIndex,

    pub fn contains(self: LeafRange, leaf_index: LeafIndex) bool {
        return self.first <= leaf_index and leaf_index <= self.last;
    }
};

/// A key expanded from its seed for signing: the upper levels of the Merkle tree over its
/// leaves. `sign` recomputes the lower ones, a subtree of 1024 leaves, for every signature.
///
/// The methods may run on several threads at once. `deinit` must not overlap any of them.
pub const SecretKey = struct {
    key: *ffi.Key,

    /// Expands `seed` into the key over the leaves `first_leaf..=last_leaf`. Hashes every one-time
    /// key of the range once, on the calling thread. `seed` is all of the key's secret.
    pub fn generatePruned(seed: *const Seed, first_leaf: LeafIndex, last_leaf: LeafIndex) Error!SecretKey {
        var key: *ffi.Key = undefined;
        try check(ffi.lodestar_xmss_key_generate(seed, first_leaf, last_leaf, &key));
        return .{ .key = key };
    }

    /// The key of `seed` from the bytes of `cache`, without hashing its one-time keys again.
    /// Fails with `error.InvalidCache` unless they are the cache of the key of `seed` whose
    /// public key is `public_key`. The caller knows the public key from elsewhere: the cache
    /// is neither secret nor authenticated.
    pub fn fromCache(seed: *const Seed, public_key: *const PublicKey, cache_bytes: []const u8) Error!SecretKey {
        var key: *ffi.Key = undefined;
        try check(ffi.lodestar_xmss_key_from_cache(seed, public_key, cache_bytes.ptr, cache_bytes.len, &key));
        return .{ .key = key };
    }

    pub fn deinit(self: *SecretKey) void {
        ffi.lodestar_xmss_key_free(self.key);
        self.* = undefined;
    }

    pub fn publicKey(self: SecretKey) PublicKey {
        var out: PublicKey = undefined;
        ffi.lodestar_xmss_key_public_key(self.key, &out);
        return out;
    }

    pub fn leafRange(self: SecretKey) LeafRange {
        var range: LeafRange = undefined;
        ffi.lodestar_xmss_key_leaf_range(self.key, &range.first, &range.last);
        return range;
    }

    /// The length of `writeCache`'s bytes.
    pub fn cacheLen(self: SecretKey) usize {
        return ffi.lodestar_xmss_key_cache_len(self.key);
    }

    /// Writes the bytes `fromCache` loads the key from into `out`, which is `cacheLen` bytes: the
    /// ends of the leaf range as little-endian `u32`, then one level of the Merkle tree. They
    /// hold no secret.
    pub fn writeCache(self: SecretKey, out: []u8) Error!void {
        try check(ffi.lodestar_xmss_key_cache_write(self.key, out.ptr, out.len));
    }

    /// `writeCache` into memory the caller owns.
    pub fn cache(self: SecretKey, allocator: std.mem.Allocator) (Error || std.mem.Allocator.Error)![]u8 {
        const out = try allocator.alloc(u8, self.cacheLen());
        errdefer allocator.free(out);
        try self.writeCache(out);
        return out;
    }

    /// Signs `message` at `leaf_index` (the spec's `xmss_sign`). Deterministic.
    ///
    /// NEVER sign two different messages at one leaf: that reveals enough to forge.
    pub fn sign(self: SecretKey, message: *const Message, leaf_index: LeafIndex) Error!Signature {
        var out: Signature = undefined;
        try check(ffi.lodestar_xmss_sign(self.key, message, leaf_index, &out));
        return out;
    }
};

pub const SignatureSet = struct {
    pubkey: *const PublicKey,
    message: *const Message,
    signature: *const Signature,
};

/// Threads `verifyBatch` runs on at most, the calling one included.
pub const max_batch_threads = 16;
/// A thread verifies at least this many sets, as spawning one costs about as much as a
/// verification.
const min_sets_per_thread = 4;

/// Whether every set verifies, as `verify`. True for no sets. Spreads the sets over up to one
/// thread per CPU and stops at the first that does not verify.
pub fn verifyBatch(sets: []const SignatureSet) bool {
    return verifyBatchOnThreads(sets, std.Thread.getCpuCount() catch 1);
}

/// `verifyBatch` on up to `threads` threads, the calling one included, and at most
/// `max_batch_threads`. Verifies on the calling thread alone if no thread can be spawned.
pub fn verifyBatchOnThreads(sets: []const SignatureSet, threads: usize) bool {
    const thread_count = @min(@max(threads, 1), max_batch_threads, std.math.divCeil(usize, sets.len, min_sets_per_thread) catch unreachable);
    var batch: Batch = .{ .sets = sets };
    var workers: [max_batch_threads - 1]std.Thread = undefined;
    var spawned: usize = 0;
    while (spawned + 1 < thread_count) : (spawned += 1) {
        workers[spawned] = std.Thread.spawn(.{ .stack_size = 1 << 20 }, Batch.run, .{&batch}) catch break;
    }
    batch.run();
    for (workers[0..spawned]) |worker| worker.join();
    return !batch.invalid.load(.acquire);
}

const Batch = struct {
    sets: []const SignatureSet,
    next: std.atomic.Value(usize) = .init(0),
    invalid: std.atomic.Value(bool) = .init(false),

    fn run(self: *Batch) void {
        while (!self.invalid.load(.monotonic)) {
            const index = self.next.fetchAdd(1, .monotonic);
            if (index >= self.sets.len) return;
            const set = self.sets[index];
            if (!verify(set.pubkey, set.message, set.signature)) {
                self.invalid.store(true, .release);
                return;
            }
        }
    }
};

/// The leaves of the XMSS key of an interop validator: leaf 0, which signs the registration of
/// the key, and one for each of the `2^15 - 1` messages it signs after. As Lighthouse's
/// `genesis::INTEROP_XMSS_LEAVES`: a genesis state and the signers of its validators must
/// agree on them, as the public key depends on them.
pub const interop_leaf_range: LeafRange = .{ .first = 0, .last = (1 << 15) - 1 };

/// The XMSS seed of an interop validator, `sha256("leanxmss-seed" || bls_secret_key)`, with the
/// secret key in its 32-byte big-endian encoding.
pub fn interopSeed(bls_secret_key: *const [32]u8) Seed {
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    hasher.update("leanxmss-seed");
    hasher.update(bls_secret_key);
    return hasher.finalResult();
}

/// The XMSS key of the interop validator with `bls_secret_key`, over `interop_leaf_range`.
pub fn generateInterop(bls_secret_key: *const [32]u8) Error!SecretKey {
    var seed = interopSeed(bls_secret_key);
    defer std.crypto.secureZero(u8, &seed);
    return SecretKey.generatePruned(&seed, interop_leaf_range.first, interop_leaf_range.last);
}

test {
    _ = @import("erc8517.zig");
    _ = @import("leanvm_allocator.zig");
    _ = @import("root_test.zig");
}
