//! NAPI bindings for VRF trees and the verification of their proofs.
//!
//! A proof crosses the boundary as an array of `TREE_DEPTH + 1` values of `VALUE_SIZE` bytes,
//! the value of the SSZ `VRFProof`.
const std = @import("std");
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const AddonIdentity = @import("zapi_addon_identity");
const c = @import("constants");
const vrf = @import("vrf");

pub const SEED_SIZE: u32 = @sizeOf(vrf.Seed);
pub const VALUE_SIZE: u32 = c.VRF_VALUE_SIZE;
pub const TREE_DEPTH: u32 = c.VRF_TREE_DEPTH;
pub const MAX_RANGE_SLOTS: u32 = vrf.max_range_slots;
pub const INTEROP_FIRST_SLOT: u32 = vrf.interop_slot_range.first;
pub const INTEROP_LAST_SLOT: u32 = vrf.interop_slot_range.last;

// A tree outlives the task that builds it, and proves on any thread.
const allocator = std.heap.c_allocator;

fn fixed(comptime len: usize, bytes: js.Uint8Array, comptime err: anyerror) ![len]u8 {
    const slice = try bytes.toSlice();
    if (slice.len != len) return err;
    return slice[0..len].*;
}

fn slotRange(first_slot: js.Number, last_slot: js.Number) !vrf.SlotRange {
    const range: vrf.SlotRange = .{ .first = try first_slot.toU32Exact(), .last = try last_slot.toU32Exact() };
    if (range.first > range.last or range.last - range.first >= vrf.max_range_slots) return error.InvalidRange;
    return range;
}

/// Whether `proof` reveals the secret the leaf at index `slot` of the tree under `root` commits
/// to. Throws on a wrong length.
pub fn verify(root: js.Uint8Array, slot: js.Number, proof: js.Array) !js.Boolean {
    const tree_root = try fixed(VALUE_SIZE, root, error.InvalidRootLength);
    if (try proof.length() != c.VRF_TREE_DEPTH + 1) return error.InvalidProofLength;
    var values: vrf.Proof = undefined;
    for (&values, 0..) |*value, i| {
        const item = try (try proof.get(@intCast(i))).asUint8Array();
        value.* = try fixed(VALUE_SIZE, item, error.InvalidProofLength);
    }
    return js.Boolean.from(vrf.isValidProof(&tree_root, try slot.toSafeInteger(), &values));
}

/// The VRF seed of the interop validator with the 32-byte `bls_secret_key`.
pub fn interopSeed(bls_secret_key: js.Uint8Array) !js.Uint8Array {
    var secret_key = try fixed(32, bls_secret_key, error.InvalidSecretKeyLength);
    defer std.crypto.secureZero(u8, &secret_key);
    var seed = vrf.interopSeed(&secret_key);
    defer std.crypto.secureZero(u8, &seed);
    return js.Uint8Array.from(&seed);
}

const BuildTask = struct {
    seed: vrf.Seed,
    range: vrf.SlotRange,
    tree: ?vrf.Tree = null,

    pub fn compute(self: *BuildTask) !void {
        self.tree = try vrf.Tree.init(allocator, &self.seed, self.range);
    }

    pub fn resolve(self: *BuildTask, env: napi.Env) !napi.Value {
        const tree = self.tree.?;
        self.tree = null;
        // The instance owns `tree` from here, a failed materialization included.
        const instance = js.convertReturn(VrfTree, AddonIdentity, .{ .tree = tree }, env.env);
        if (instance == null) return error.MaterializeFailed;
        return .{ .env = env.env, .value = instance };
    }

    pub fn deinit(self: *BuildTask) void {
        std.crypto.secureZero(u8, &self.seed);
        if (self.tree) |*tree| tree.deinit();
    }
};

/// A VRF tree pruned to the slots `firstSlot..=lastSlot`, as leanVRF's. Instances come from the
/// static methods: one built with `new` holds no tree, and its methods throw `TreeNotLoaded`.
pub const VrfTree = struct {
    pub const js_meta = js.class(.{});

    tree: ?vrf.Tree = null,

    pub fn init() VrfTree {
        return .{};
    }

    pub fn deinit(self: *VrfTree) void {
        if (self.tree) |*tree| tree.deinit();
        self.tree = null;
    }

    /// The tree of `seed`, built while the JS thread waits: about two hashes per slot, spread
    /// over threads of its own.
    pub fn fromSeed(seed: js.Uint8Array, first_slot: js.Number, last_slot: js.Number) !VrfTree {
        const range = try slotRange(first_slot, last_slot);
        var tree_seed = try fixed(SEED_SIZE, seed, error.InvalidSeedLength);
        defer std.crypto.secureZero(u8, &tree_seed);
        return .{ .tree = try vrf.Tree.init(allocator, &tree_seed, range) };
    }

    /// Resolves with the tree of `seed`, built on the libuv pool and threads of its own.
    pub fn build(seed: js.Uint8Array, first_slot: js.Number, last_slot: js.Number) !js.Value {
        const range = try slotRange(first_slot, last_slot);
        var task: BuildTask = .{ .seed = try fixed(SEED_SIZE, seed, error.InvalidSeedLength), .range = range };
        // Wipes this copy of the seed: the spawned task holds its own.
        defer std.crypto.secureZero(u8, &task.seed);
        return js.spawn(BuildTask, task, "vrf.VrfTree.build");
    }

    /// The tree of `seed` with `tree_root` from leanVRF's cache of it, `toCache`'s bytes, without
    /// hashing its slots. Throws `InvalidCache` unless the cache leads to `tree_root` and opens its
    /// first and last slot, and `UnsupportedCacheHeight` for the cache of a range of at most
    /// `2^18` or more than `2^20` slots.
    pub fn fromCache(seed: js.Uint8Array, tree_root: js.Uint8Array, cache: js.Uint8Array) !VrfTree {
        var tree_seed = try fixed(SEED_SIZE, seed, error.InvalidSeedLength);
        defer std.crypto.secureZero(u8, &tree_seed);
        const root_value = try fixed(VALUE_SIZE, tree_root, error.InvalidRootLength);
        return .{ .tree = try vrf.Tree.fromCache(allocator, &tree_seed, &root_value, try cache.toSlice()) };
    }

    fn loaded(self: *const VrfTree) !*const vrf.Tree {
        return if (self.tree) |*tree| tree else error.TreeNotLoaded;
    }

    /// leanVRF's cache of the tree, which `fromCache` loads it from. It holds no secret. Throws
    /// `UnsupportedCacheHeight` for a tree over at most `2^18` or more than `2^20` slots.
    pub fn toCache(self: *const VrfTree) !js.Uint8Array {
        const tree = try self.loaded();
        const out = try js.Uint8Array.alloc(tree.cacheLen());
        try tree.writeCache(try out.toSlice());
        return out;
    }

    pub fn root(self: *const VrfTree) !js.Uint8Array {
        return js.Uint8Array.from(&(try self.loaded()).root);
    }

    pub fn firstSlot(self: *const VrfTree) !js.Number {
        return js.Number.from((try self.loaded()).range.first);
    }

    pub fn lastSlot(self: *const VrfTree) !js.Number {
        return js.Number.from((try self.loaded()).range.last);
    }

    /// The RANDAO reveal for `slot`: its secret, then the Merkle branch of its leaf. Throws
    /// `SlotOutOfRange` outside the tree's slots.
    pub fn proof(self: *const VrfTree, slot: js.Number) !js.Array {
        const values = try (try self.loaded()).proof(try slot.toSafeInteger());
        const out = js.Array.createWithLength(values.len);
        for (&values, 0..) |*value, i| try out.set(@intCast(i), js.Uint8Array.from(value));
        return out;
    }
};
