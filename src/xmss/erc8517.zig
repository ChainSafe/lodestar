//! ERC-8517: the seeds of a validator's or builder's leanXMSS key and VRF tree, derived from a
//! root seed, usually the BIP-39 seed of a mnemonic, as the ethPandaOps genesis tool, Prysm and
//! Lighthouse derive them.
//!
//! The account seed of `m/5326/3600/<chain_id>/<role>/<account>` is a chain of hardened
//! HMAC-SHA512 steps from the master key domain, and the two key seeds are its HKDF-Expand
//! (SHA-256) with their own info strings.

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
};

/// The account seed at `m/5326/3600/<chain_id>/<role>/<account>` of `root_seed`.
pub fn accountSeed(root_seed: []const u8, chain_id: u64, role: Role, account: u64) Error!Seed {
    if (root_seed.len < 16 or root_seed.len > 64) return error.InvalidSeedLength;
    if (chain_id == 0 or chain_id >= hardened_offset) return error.InvalidChainId;
    if (account >= hardened_offset) return error.InvalidAccount;

    var node: [HmacSha512.mac_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &node);
    HmacSha512.create(&node, root_seed, master_key_domain);
    const path = [_]u32{ purpose, coin_type, @intCast(chain_id), @backingInt(role), @intCast(account) };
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

// ERC-8517's test cases, as Lighthouse's `erc8517_test_cases` (sigp/lighthouse `pq-fast`,
// crypto/eth2_keystore/tests/pq.rs): account seed, leanXMSS seed and VRF seed.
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
            .account_seed = "78897286a417216b2c8fed7023496767bff03e25ce194c3c8123ab1a93feaed1",
            .xmss_seed = "aa81fb7ad2abaadad451a643181480e0c96b3edbfd71a09aea5fe5032072227e",
            .vrf_seed = "e5048c4e07939596458c5b78ce63143c8ba44d228254ab5d8e8325349d740b42",
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .validator,
            .account = 1,
            .account_seed = "6f2f82f43e691d722ec3b2c3c6acd4e27e171089c32147e5b9287d18be9c34c1",
            .xmss_seed = "635f163bd9e56ed4bfd6728a222848d9b165dc239f14addaa92f0831549555bb",
            .vrf_seed = "8d3511f06d95a8e1a6ec04693bb5ad23c6315981472872529f70ef95795f528b",
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 1,
            .role = .builder,
            .account = 0,
            .account_seed = "c7e588290de2bacb01c12a2fdab2e5cb7d92d3eaa0ca7dd4964cc5dadc0004c6",
            .xmss_seed = "00d635c0a0c0ff0790158dde24c629ccfdf0e91ee5d3d871fc902a470b68c203",
            .vrf_seed = null,
        },
        .{
            .root_seed = &mnemonic_seed,
            .chain_id = 560_048,
            .role = .validator,
            .account = 0,
            .account_seed = "0c605f1757ec93579bd21b36fc405485831805b12c83f7192a6d8e2e2288f029",
            .xmss_seed = "0e3230b57757ab5f11b934431ddf1e487ef36d66bbd334b00aec0e70f95345ea",
            .vrf_seed = "170aed89e7a5927d5d51f4879f26c35f20fc09fdc4d921bae4e9decd336b8e53",
        },
        .{
            .root_seed = &other_seed,
            .chain_id = 2_147_483_647,
            .role = .validator,
            .account = 2_147_483_647,
            .account_seed = "467efb6bfc0ee03abf8895395464b3b44600de04dd19d1454ca105ddccc3d0c6",
            .xmss_seed = "3379ba16de185155bdb07f291453a6bd7892c2ec2bd18ee4133d849a38b29ca6",
            .vrf_seed = "44c79c2244df1d8e6b4b30393e223681ed1e6f60c8d74640a63dcd7841b49ca6",
        },
    };
    for (cases) |case| {
        const account_seed = try accountSeed(case.root_seed, case.chain_id, case.role, case.account);
        try std.testing.expectEqualStrings(case.account_seed, &std.fmt.bytesToHex(account_seed, .lower));
        try std.testing.expectEqualStrings(case.xmss_seed, &std.fmt.bytesToHex(xmssSeed(&account_seed), .lower));
        if (case.vrf_seed) |vrf_seed| {
            try std.testing.expectEqualStrings(vrf_seed, &std.fmt.bytesToHex(vrfSeed(&account_seed), .lower));
        }
    }

    try std.testing.expectError(error.InvalidSeedLength, accountSeed(mnemonic_seed[0..15], 1, .validator, 0));
    try std.testing.expectError(error.InvalidChainId, accountSeed(&mnemonic_seed, 0, .validator, 0));
    try std.testing.expectError(error.InvalidChainId, accountSeed(&mnemonic_seed, 1 << 31, .validator, 0));
    try std.testing.expectError(error.InvalidAccount, accountSeed(&mnemonic_seed, 1, .validator, 1 << 31));
}
