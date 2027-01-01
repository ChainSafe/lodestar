//! ERC-8517: the seeds of a validator's or builder's leanXMSS key and VRF tree, derived from a
//! root seed, usually the BIP-39 seed of a mnemonic, as the ethPandaOps genesis tool, Prysm and
//! Lighthouse derive them.
//!
//! The account seed of `m/5326/3600/<chain_id>/<role>/<account>/<generation>` is a chain of
//! hardened HMAC-SHA512 steps from the master key domain, and the two key seeds are its
//! HKDF-Expand (SHA-256) with their own info strings. The first keys of an account are those of
//! generation 0.

const std = @import("std");
const HmacSha512 = std.crypto.auth.hmac.sha2.HmacSha512;
const HmacSha256 = std.crypto.auth.hmac.sha2.HmacSha256;

pub const Seed = [32]u8;

pub const Role = enum(u32) {
    validator = 0,
    builder = 1,
};

const master_key_domain = "Ethereum PQ seed";
const purpose = 5326;
const coin_type = 3600;
const hardened_offset: u32 = 1 << 31;

pub const Error = error{
    /// A root seed shorter than 16 or longer than 64 bytes.
    InvalidSeedLength,
    /// A chain ID of zero or from `2^31` on.
    InvalidChainId,
    /// An account from `2^31` on.
    InvalidAccount,
    /// A generation from `2^31` on.
    InvalidGeneration,
};

/// The account seed at `m/5326/3600/<chain_id>/<role>/<account>/<generation>` of `root_seed`.
pub fn accountSeed(root_seed: []const u8, chain_id: u64, role: Role, account: u64, generation: u64) Error!Seed {
    if (root_seed.len < 16 or root_seed.len > 64) return error.InvalidSeedLength;
    if (chain_id == 0 or chain_id >= hardened_offset) return error.InvalidChainId;
    if (account >= hardened_offset) return error.InvalidAccount;
    if (generation >= hardened_offset) return error.InvalidGeneration;

    var node: [HmacSha512.mac_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &node);
    HmacSha512.create(&node, root_seed, master_key_domain);
    const path = [_]u32{ purpose, coin_type, @intCast(chain_id), @backingInt(role), @intCast(account), @intCast(generation) };
    for (path) |index| {
        var data: [1 + 32 + 4]u8 = undefined;
        defer std.crypto.secureZero(u8, &data);
        data[0] = 0;
        data[1..33].* = node[0..32].*;
        std.mem.writeInt(u32, data[33..37], index + hardened_offset, .big);
        var child: [HmacSha512.mac_length]u8 = undefined;
        HmacSha512.create(&child, &data, node[32..64]);
        node = child;
        std.crypto.secureZero(u8, &child);
    }
    return node[0..32].*;
}

/// The seed of the leanXMSS key of `account_seed`.
pub fn xmssSeed(account_seed: *const Seed) Seed {
    return expand(account_seed, "leanXMSS key");
}

/// The seed of the VRF tree of `account_seed`. A builder has none.
pub fn vrfSeed(account_seed: *const Seed) Seed {
    return expand(account_seed, "VRF key");
}

/// HKDF-Expand to 32 bytes, its first output block.
fn expand(prk: *const Seed, comptime info: []const u8) Seed {
    var out: Seed = undefined;
    HmacSha256.create(&out, info ++ [_]u8{1}, prk);
    return out;
}

// https://github.com/ethereum/ERCs/blob/7bfb4399/ERCS/erc-8517.md#test-cases
test "the seeds of ERC-8517's test cases" {
    const hex = struct {
        fn decode(comptime len: usize, comptime string: []const u8) [len]u8 {
            var out: [len]u8 = undefined;
            _ = std.fmt.hexToBytes(&out, string) catch unreachable;
            return out;
        }
    }.decode;
    const mnemonic_seed = hex(64, "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04");
    const other_seed = hex(32, "3141592653589793238462643383279502884197169399375105820974944592");
    const Case = struct {
        root_seed: []const u8,
        chain_id: u64,
        role: Role,
        account: u64,
        generation: u64,
        account_seed: []const u8,
        xmss_seed: []const u8,
        vrf_seed: ?[]const u8,
    };
    const cases = [_]Case{
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .validator,
            .account = 0,
            .generation = 0,
            .account_seed = "ee1d40066f53bd0d20a88ab57c1280de92664310e9d761cbbdaeca74a4f423ee",
            .xmss_seed = "ba3b36677abd2e43ea745ce0e5edb213f30ed7d9e57d12af13108bfca66f4143",
            .vrf_seed = "e1519a65ee50baa9d450c011348cc35676a172de941b5f38b627e104001ede12",
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .validator,
            .account = 1,
            .generation = 0,
            .account_seed = "608358cb660b25413ae950b20d1b48a247e48b4639cb367d9d7e0864949217ac",
            .xmss_seed = "c8d90e161986b65ba4006bde8028cdb6d6e4a48fa7d5deaea918a41024d93da4",
            .vrf_seed = "0456e2076e24bd7881540204d23594b8531e75fdbcd63e03013b56b90efc3149",
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .builder,
            .account = 0,
            .generation = 0,
            .account_seed = "470b58a1f4c83393bb23a1624580572e97498ee71db90638020242ba5e32dfb8",
            .xmss_seed = "52789e0af71ff8a311bb238c676102c07041405c3459462593751183b1914791",
            .vrf_seed = null,
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 560_048,
            .role = .validator,
            .account = 0,
            .generation = 0,
            .account_seed = "18a45e80de0890e3fd960d7c292d99d1f1e47c2f718ca3519a3882765a58374e",
            .xmss_seed = "77b9c9d51131b2838a1925b1a96b13a8d4365ab2d7422d2ce09cad8b0164101a",
            .vrf_seed = "895afc24e4eb57281c848149244f667446b10ad73f327e0eb5e60471563b4fed",
        },
        .{
            .root_seed = &other_seed,
            .chain_id = 2_147_483_647,
            .role = .validator,
            .account = 2_147_483_647,
            .generation = 2_147_483_647,
            .account_seed = "ee80d82949019113c4bac1dc6179d02ab0dcf2c2a57cf22a7e34af531d97097e",
            .xmss_seed = "a25e5720b4f13345f1dff03ef8ecb7498fe88160f0789260a253b24464345d24",
            .vrf_seed = "835f93ded2fcbf3503f479e018dcaa9a0746e637696a2c2b9530131665701239",
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .validator,
            .account = 0,
            .generation = 1,
            .account_seed = "43068227ffb4a0eccf2aa741137bcfce1def34d269be0061751daabdf7e4572e",
            .xmss_seed = "8d256532b45f1ce581becdb15f4f91c2044bc79d2414d8a0326bdc337c4c51cc",
            .vrf_seed = "b233521492f5a56d01591f0b6ed089747049dd5eee459c581a55858051ee273d",
        },
    };
    for (cases) |case| {
        const account_seed = try accountSeed(case.root_seed, case.chain_id, case.role, case.account, case.generation);
        try std.testing.expectEqualStrings(case.account_seed, &std.fmt.bytesToHex(account_seed, .lower));
        try std.testing.expectEqualStrings(case.xmss_seed, &std.fmt.bytesToHex(xmssSeed(&account_seed), .lower));
        if (case.vrf_seed) |vrf_seed| {
            try std.testing.expectEqualStrings(vrf_seed, &std.fmt.bytesToHex(vrfSeed(&account_seed), .lower));
        }
    }

    try std.testing.expectError(error.InvalidSeedLength, accountSeed(mnemonic_seed[0..15], 1, .validator, 0, 0));
    try std.testing.expectError(error.InvalidChainId, accountSeed(&mnemonic_seed, 0, .validator, 0, 0));
    try std.testing.expectError(error.InvalidChainId, accountSeed(&mnemonic_seed, 1 << 31, .validator, 0, 0));
    try std.testing.expectError(error.InvalidAccount, accountSeed(&mnemonic_seed, 1, .validator, 1 << 31, 0));
    try std.testing.expectError(error.InvalidGeneration, accountSeed(&mnemonic_seed, 1, .validator, 0, 1 << 31));
}
