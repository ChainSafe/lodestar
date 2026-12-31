//! NAPI bindings for leanXMSS keys, signatures and their verification.
//!
//! Key generation, `sign` and `verifyBatch` run on the libuv pool: generating a key hashes all of
//! its leaves, on up to one thread per CPU, and the first signature in a subtree of `2^13` leaves
//! hashes that subtree.
const std = @import("std");
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const AddonIdentity = @import("zapi_addon_identity");
const c = @import("constants");
const xmss = @import("xmss");

pub const SEED_SIZE: u32 = @sizeOf(xmss.Seed);
pub const PUBKEY_SIZE: u32 = c.XMSS_PUBKEY_SIZE;
pub const MESSAGE_SIZE: u32 = c.XMSS_MESSAGE_SIZE;
pub const SIGNATURE_SIZE: u32 = c.XMSS_SIGNATURE_SIZE;
/// Sets one `verifyBatch` takes at most. A block carries up to 1024 signatures.
pub const MAX_BATCH_SIZE: u32 = 4096;
pub const INTEROP_FIRST_LEAF: u32 = xmss.interop_leaf_range.first;
pub const INTEROP_LAST_LEAF: u32 = xmss.interop_leaf_range.last;

fn fixed(comptime len: usize, bytes: js.Uint8Array, comptime err: anyerror) ![len]u8 {
    const slice = try bytes.toSlice();
    if (slice.len != len) return err;
    return slice[0..len].*;
}

/// A key shared by its JS object and the tasks signing with it, so that collecting the object
/// never frees a key a worker thread is signing with. Counted on the JS thread only.
const SharedKey = struct {
    key: xmss.SecretKey,
    refs: usize = 1,

    fn retain(self: *SharedKey) void {
        self.refs += 1;
    }

    fn release(self: *SharedKey) void {
        self.refs -= 1;
        if (self.refs != 0) return;
        self.key.deinit();
        js.allocator().destroy(self);
    }
};

/// Wraps `key` in a JS `XmssSecretKey`, which owns it from here, a failed materialization
/// included.
fn wrapKey(env: napi.Env, key: xmss.SecretKey) !napi.Value {
    var owned = key;
    const shared = js.allocator().create(SharedKey) catch |err| {
        owned.deinit();
        return err;
    };
    shared.* = .{ .key = owned };
    const instance = js.convertReturn(XmssSecretKey, AddonIdentity, .{ .shared = shared }, env.env);
    if (instance == null) return error.MaterializeFailed;
    return .{ .env = env.env, .value = instance };
}

const GenerateTask = struct {
    seed: xmss.Seed,
    first_leaf: xmss.LeafIndex,
    last_leaf: xmss.LeafIndex,
    key: ?xmss.SecretKey = null,

    pub fn compute(self: *GenerateTask) !void {
        self.key = try xmss.SecretKey.generatePruned(&self.seed, self.first_leaf, self.last_leaf);
    }

    pub fn resolve(self: *GenerateTask, env: napi.Env) !napi.Value {
        const key = self.key.?;
        self.key = null;
        return wrapKey(env, key);
    }

    pub fn deinit(self: *GenerateTask) void {
        std.crypto.secureZero(u8, &self.seed);
        if (self.key) |*key| key.deinit();
    }
};

const SignTask = struct {
    shared: *SharedKey,
    message: xmss.Message,
    leaf_index: xmss.LeafIndex,
    signature: xmss.Signature = undefined,

    pub fn compute(self: *SignTask) !void {
        self.signature = try self.shared.key.sign(&self.message, self.leaf_index);
    }

    pub fn resolve(self: *SignTask, _: napi.Env) !js.OwnedUint8Array {
        return .fromSlice(js.allocator(), &self.signature);
    }

    pub fn deinit(self: *SignTask) void {
        self.shared.release();
    }
};

/// A leanXMSS secret key over a range of leaves. Instances come from the static methods: one
/// built with `new` holds no key, and its methods throw `KeyNotLoaded`.
pub const XmssSecretKey = struct {
    pub const js_meta = js.class(.{});

    shared: ?*SharedKey = null,

    pub fn init() XmssSecretKey {
        return .{};
    }

    pub fn deinit(self: *XmssSecretKey) void {
        if (self.shared) |shared| shared.release();
        self.shared = null;
    }

    fn spawnGenerate(seed: *const xmss.Seed, first_leaf: xmss.LeafIndex, last_leaf: xmss.LeafIndex) !js.Value {
        if (first_leaf > last_leaf) return error.EmptyLeafRange;
        if (first_leaf != 0 or !std.math.isPowerOfTwo(@as(u64, last_leaf) + 1)) return error.UnsupportedLeafRange;
        var task: GenerateTask = .{ .seed = seed.*, .first_leaf = first_leaf, .last_leaf = last_leaf };
        // Wipes this copy of the seed: the spawned task holds its own.
        defer std.crypto.secureZero(u8, &task.seed);
        return js.spawn(GenerateTask, task, "xmss.XmssSecretKey.generate");
    }

    /// Resolves with the key of `seed` over the leaves `first_leaf..=last_leaf`.
    pub fn generate(seed: js.Uint8Array, first_leaf: js.Number, last_leaf: js.Number) !js.Value {
        var key_seed = try fixed(SEED_SIZE, seed, error.InvalidSeedLength);
        defer std.crypto.secureZero(u8, &key_seed);
        return spawnGenerate(&key_seed, try first_leaf.toU32Exact(), try last_leaf.toU32Exact());
    }

    /// Resolves with the XMSS key of the interop validator with the 32-byte `bls_secret_key`.
    pub fn generateInterop(bls_secret_key: js.Uint8Array) !js.Value {
        var secret_key = try fixed(32, bls_secret_key, error.InvalidSecretKeyLength);
        defer std.crypto.secureZero(u8, &secret_key);
        var key_seed = xmss.interopSeed(&secret_key);
        defer std.crypto.secureZero(u8, &key_seed);
        return spawnGenerate(&key_seed, xmss.interop_leaf_range.first, xmss.interop_leaf_range.last);
    }

    /// The key of `seed` from the bytes of `toCache`, without generating it again. Throws
    /// `InvalidCache` unless they are the cache of the key of `seed` with `public_key`.
    pub fn fromCache(seed: js.Uint8Array, public_key: js.Uint8Array, cache: js.Uint8Array) !XmssSecretKey {
        var key_seed = try fixed(SEED_SIZE, seed, error.InvalidSeedLength);
        defer std.crypto.secureZero(u8, &key_seed);
        const pubkey = try fixed(PUBKEY_SIZE, public_key, error.InvalidPublicKeyLength);
        var key = try xmss.SecretKey.fromCache(&key_seed, &pubkey, try cache.toSlice());
        errdefer key.deinit();
        const shared = try js.allocator().create(SharedKey);
        shared.* = .{ .key = key };
        return .{ .shared = shared };
    }

    fn sharedKey(self: *const XmssSecretKey) !*SharedKey {
        return self.shared orelse error.KeyNotLoaded;
    }

    pub fn publicKey(self: *const XmssSecretKey) !js.Uint8Array {
        return js.Uint8Array.from(&(try self.sharedKey()).key.publicKey());
    }

    pub fn firstLeaf(self: *const XmssSecretKey) !js.Number {
        return js.Number.from((try self.sharedKey()).key.leafRange().first);
    }

    pub fn lastLeaf(self: *const XmssSecretKey) !js.Number {
        return js.Number.from((try self.sharedKey()).key.leafRange().last);
    }

    /// The bytes `fromCache` loads the key from. They hold no secret.
    pub fn toCache(self: *const XmssSecretKey) !js.Uint8Array {
        const key = (try self.sharedKey()).key;
        const out = try js.Uint8Array.alloc(key.cacheLen());
        try key.writeCache(try out.toSlice());
        return out;
    }

    /// Resolves with the signature of `message` at `leaf_index`. NEVER sign two different
    /// messages at one leaf.
    pub fn sign(self: *const XmssSecretKey, message: js.Uint8Array, leaf_index: js.Number) !js.Value {
        const shared = try self.sharedKey();
        const task: SignTask = .{
            .shared = shared,
            .message = try fixed(MESSAGE_SIZE, message, error.InvalidMessageLength),
            .leaf_index = try leaf_index.toU32Exact(),
        };
        if (!shared.key.leafRange().contains(task.leaf_index)) return error.LeafOutOfRange;
        shared.retain();
        errdefer shared.release();
        return js.spawn(SignTask, task, "xmss.XmssSecretKey.sign");
    }

    /// `sign` on the JS thread.
    pub fn signSync(self: *const XmssSecretKey, message: js.Uint8Array, leaf_index: js.Number) !js.Uint8Array {
        const shared = try self.sharedKey();
        const signed = try fixed(MESSAGE_SIZE, message, error.InvalidMessageLength);
        return js.Uint8Array.from(&try shared.key.sign(&signed, try leaf_index.toU32Exact()));
    }
};

/// Whether `signature` is `public_key`'s signature of `message`. Throws on a wrong length.
pub fn verify(public_key: js.Uint8Array, message: js.Uint8Array, signature: js.Uint8Array) !js.Boolean {
    const key = try fixed(PUBKEY_SIZE, public_key, error.InvalidPublicKeyLength);
    const signed = try fixed(MESSAGE_SIZE, message, error.InvalidMessageLength);
    const bytes = try signature.toSlice();
    if (bytes.len != SIGNATURE_SIZE) return error.InvalidSignatureLength;
    return js.Boolean.from(xmss.verify(&key, &signed, bytes[0..SIGNATURE_SIZE]));
}

const SetInput = struct {
    publicKey: js.Uint8Array,
    message: js.Uint8Array,
    signature: js.Uint8Array,
};

const OwnedSet = struct {
    public_key: xmss.PublicKey,
    message: xmss.Message,
    signature: xmss.Signature,
};

const VerifyBatchTask = struct {
    owned: []OwnedSet,
    sets: []xmss.SignatureSet,
    valid: bool = false,

    pub fn compute(self: *VerifyBatchTask) !void {
        self.valid = xmss.verifyBatch(self.sets);
    }

    pub fn resolve(self: *VerifyBatchTask, _: napi.Env) js.Boolean {
        return js.Boolean.from(self.valid);
    }

    pub fn deinit(self: *VerifyBatchTask) void {
        js.allocator().free(self.owned);
        js.allocator().free(self.sets);
    }
};

/// Resolves with whether every one of `sets`, `{publicKey, message, signature}`, verifies, on
/// threads of its own. True for no sets. Throws on a wrong length or more than `MAX_BATCH_SIZE`
/// sets.
pub fn verifyBatch(sets: js.Array) !js.Value {
    const count = try sets.length();
    if (count > MAX_BATCH_SIZE) return error.TooManySets;
    const allocator = js.allocator();
    const owned = try allocator.alloc(OwnedSet, count);
    errdefer allocator.free(owned);
    const pointers = try allocator.alloc(xmss.SignatureSet, count);
    errdefer allocator.free(pointers);

    for (owned, pointers, 0..) |*set, *pointer, i| {
        const input = try (try (try sets.get(@intCast(i))).asObject(SetInput)).get();
        set.public_key = try fixed(PUBKEY_SIZE, input.publicKey, error.InvalidPublicKeyLength);
        set.message = try fixed(MESSAGE_SIZE, input.message, error.InvalidMessageLength);
        const signature = try input.signature.toSlice();
        if (signature.len != SIGNATURE_SIZE) return error.InvalidSignatureLength;
        @memcpy(&set.signature, signature);
        pointer.* = .{ .pubkey = &set.public_key, .message = &set.message, .signature = &set.signature };
    }
    return js.spawn(VerifyBatchTask, .{ .owned = owned, .sets = pointers }, "xmss.verifyBatch");
}

/// The XMSS seed of the interop validator with the 32-byte `bls_secret_key`.
pub fn interopSeed(bls_secret_key: js.Uint8Array) !js.Uint8Array {
    var secret_key = try fixed(32, bls_secret_key, error.InvalidSecretKeyLength);
    defer std.crypto.secureZero(u8, &secret_key);
    var seed = xmss.interopSeed(&secret_key);
    defer std.crypto.secureZero(u8, &seed);
    return js.Uint8Array.from(&seed);
}

/// ERC-8517's roles: the `role` of `accountSeed`.
pub const PqRole = enum(u32) {
    validator = @backingInt(xmss.erc8517.Role.validator),
    builder = @backingInt(xmss.erc8517.Role.builder),
};

/// The ERC-8517 account seed at `m/5326/3600/<chain_id>/<role>/<account>/<generation>` of
/// `root_seed`, usually the BIP-39 seed of a mnemonic.
pub fn accountSeed(root_seed: js.Uint8Array, chain_id: js.Number, role: js.Number, account: js.Number, generation: js.Number) !js.Uint8Array {
    const pq_role: xmss.erc8517.Role = switch (try role.toU32Exact()) {
        @backingInt(PqRole.validator) => .validator,
        @backingInt(PqRole.builder) => .builder,
        else => return error.InvalidRole,
    };
    var seed = try xmss.erc8517.accountSeed(
        try root_seed.toSlice(),
        try chain_id.toSafeInteger(),
        pq_role,
        try account.toSafeInteger(),
        try generation.toSafeInteger(),
    );
    defer std.crypto.secureZero(u8, &seed);
    return js.Uint8Array.from(&seed);
}

/// The seed of the leanXMSS key of the ERC-8517 `account_seed`.
pub fn xmssSeedOfAccount(account_seed: js.Uint8Array) !js.Uint8Array {
    var account = try fixed(SEED_SIZE, account_seed, error.InvalidSeedLength);
    defer std.crypto.secureZero(u8, &account);
    var seed = xmss.erc8517.xmssSeed(&account);
    defer std.crypto.secureZero(u8, &seed);
    return js.Uint8Array.from(&seed);
}

/// The seed of the VRF tree of the ERC-8517 `account_seed`.
pub fn vrfSeedOfAccount(account_seed: js.Uint8Array) !js.Uint8Array {
    var account = try fixed(SEED_SIZE, account_seed, error.InvalidSeedLength);
    defer std.crypto.secureZero(u8, &account);
    var seed = xmss.erc8517.vrfSeed(&account);
    defer std.crypto.secureZero(u8, &seed);
    return js.Uint8Array.from(&seed);
}
