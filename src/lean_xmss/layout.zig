//! Serialization and hashing use the raw bytes of these structs.
//! `extern` preserves field order. The size checks below guard against padding.

const std = @import("std");
const params = @import("params.zig");
const Hash = params.Hash;
const Message = params.Message;

pub const PublicKey = extern struct {
    root: Hash,
    /// The public parameter `P` prefixes every chain, leaf and parent hash.
    parameter: Hash,

    pub fn fromBytes(bytes: *const [40]u8) *const PublicKey {
        return std.mem.bytesAsValue(PublicKey, bytes);
    }

    pub fn asBytes(key: *const PublicKey) *const [40]u8 {
        return std.mem.asBytes(key);
    }
};

pub const Signature = extern struct {
    /// Little-endian on the wire. Hash inputs encode the same index big-endian.
    leaf_index: [4]u8,
    randomizer: Hash,
    /// Each base-4 digit of the digest selects a step in the corresponding
    /// chain. The most significant digit selects the value in `chains[0]`.
    chains: params.Chains,
    /// `path[h]` is the sibling at height `h`, with the leaves at height 0.
    path: [params.tree_height]Hash,

    pub fn leafIndex(sig: *const Signature) u32 {
        return std.mem.readInt(u32, &sig.leaf_index, .little);
    }

    pub fn fromBytes(bytes: *const [2264]u8) *const Signature {
        return std.mem.bytesAsValue(Signature, bytes);
    }

    pub fn asBytes(sig: *const Signature) *const [2264]u8 {
        return std.mem.asBytes(sig);
    }
};

pub fn be32(value: u32) [4]u8 {
    var bytes: [4]u8 = undefined;
    std.mem.writeInt(u32, &bytes, value, .big);
    return bytes;
}

const Domain = enum(u8) {
    chain = 0,
    leaf = 1,
    parent = 2,
    starts = 5,
    surrogate = 8,
    keys = 9,
};

pub const Address = [22]u8;

pub fn address(domain: Domain, leaf_index: u32, word2: u32, word3: u32) Address {
    const layer_and_tree: [9]u8 = @splat(0);
    return layer_and_tree ++ [1]u8{@backingInt(domain)} ++ be32(leaf_index) ++ be32(word2) ++ be32(word3);
}

pub const SeedInput = extern struct {
    /// For `.keys`, the prefix includes the key's original leaf range,
    /// even when preparing a single subtree. Other domains use `P`.
    prefix: Hash,
    address: Address,
    seed: params.Seed,
};

pub const SigningMaterial = extern struct {
    parameter: Hash,
    /// Secret key used to derive the initial randomizer. Clear after use.
    prf: [32]u8,
};

pub const RandomizerInput = extern struct {
    prf: [32]u8,
    parameter: Hash,
    framing: [params.frame.len]u8 = params.frame,
    message: Message,
    leaf_index: [4]u8,
};

/// The digest uses `parameter || root`, reversing the public key's wire order.
pub const DigestInput = extern struct {
    randomizer: Hash,
    parameter: Hash,
    root: Hash,
    framing: [params.frame.len]u8 = params.frame,
    message: Message,
    leaf_index: [4]u8,

    pub fn init(key: *const PublicKey, index: u32, message: *const Message, randomizer: Hash) DigestInput {
        return .{
            .randomizer = randomizer,
            .parameter = key.parameter,
            .root = key.root,
            .message = message.*,
            .leaf_index = be32(index),
        };
    }
};

/// To advance a chain from step `j` to `j + 1`, use `j` in the address.
pub const ChainInput = extern struct {
    parameter: Hash,
    address: Address,
    value: Hash,
};

pub const LeafInput = extern struct {
    parameter: Hash,
    address: Address,
    /// Before hashing, `chain_ends[i]` must hold the final value of chain `i`.
    chain_ends: params.Chains,
};

/// Use the parent's height and index in the address. Put the left child first.
pub const ParentInput = extern struct {
    parameter: Hash,
    address: Address,
    children: [2]Hash,
};

comptime {
    const assert = std.debug.assert;
    assert(@sizeOf(PublicKey) == 40 and @alignOf(PublicKey) == 1);
    assert(@sizeOf(Signature) == 2264 and @alignOf(Signature) == 1);
    assert(@sizeOf(SeedInput) == 74);
    assert(@sizeOf(SigningMaterial) == 52);
    assert(@sizeOf(RandomizerInput) == 116);
    assert(@sizeOf(DigestInput) == 124);
    assert(@sizeOf(ChainInput) == 62);
    assert(@sizeOf(LeafInput) == 1642);
    assert(@sizeOf(ParentInput) == 82);
}
