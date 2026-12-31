//! Writes the file laid out in `src/xmss_pool.zig`. Run by build.zig.
//!
//! The keys and digests are hashed here with std's Keccak, sharing no code
//! with `lean_xmss`, so that a bug there cannot shape the inputs it is
//! compared on. Only the `signed` records come from `lean_xmss`.

const std = @import("std");
const pool = @import("xmss_pool");
const xmss = @import("lean_xmss");
const Keccak256 = std.crypto.hash.sha3.Keccak256;
const Shake256 = std.crypto.hash.sha3.Shake256;
const Hash = pool.Hash;

/// The remaining keys get random leaf indices.
const leaf_indices = [_]u32{
    0,           1,           2,           3,
    0xffff_ffff, 0xffff_fffe, 0x8000_0000, 0x7fff_ffff,
    0x5555_5555, 0xaaaa_aaaa, 0x0000_ffff, 0x0001_0000,
    0x00ff_ffff, 0x0100_0000, 0xff00_0000, 0xffff_0000,
};

const signed_keys = [_]struct { log_leaves: u6, indices: []const u32 }{
    .{ .log_leaves = 0, .indices = &.{ 0, 0 } },
    .{ .log_leaves = 2, .indices = &.{ 0, 3 } },
    .{ .log_leaves = 10, .indices = &.{ 0, 77, 512, 1023 } },
};

/// Rows of `key message signature` in hex.
const vectors = [_][]const u8{
    @embedFile("known_answer.hex"),
    @embedFile("pq_orbit.hex"),
    @embedFile("wrong_root.hex"),
    @embedFile("wrong_sum.hex"),
};

const max_trials = 1 << 24;

fn keccak(input: []const u8) Hash {
    var out: [Keccak256.digest_length]u8 = undefined;
    Keccak256.hash(input, &out, .{});
    return out[0..@sizeOf(Hash)].*;
}

fn be32(value: u32) [4]u8 {
    var bytes: [4]u8 = undefined;
    std.mem.writeInt(u32, &bytes, value, .big);
    return bytes;
}

const Domain = enum(u8) { chain = 0, leaf = 1, parent = 2 };

fn address(domain: Domain, leaf_index: [4]u8, word2: u32, word3: u32) [22]u8 {
    const layer_and_tree: [9]u8 = @splat(0);
    return layer_and_tree ++ [1]u8{@backingInt(domain)} ++ leaf_index ++ be32(word2) ++ be32(word3);
}

/// The sum of the four base-4 digits of each byte value.
const byte_digit_sums = sums: {
    var sums: [256]u8 = undefined;
    for (&sums, 0..) |*sum, byte| sum.* = (byte >> 6) + (byte >> 4 & 3) + (byte >> 2 & 3) + (byte & 3);
    break :sums sums;
};

fn digitSum(digest: *const Hash) u32 {
    var sum: u32 = 0;
    for (digest) |byte| sum += byte_digit_sums[byte];
    return sum;
}

fn seeded(label: []const u8, index: usize) Shake256 {
    var random: Shake256 = .init(.{});
    random.update(label);
    random.update(&.{@intCast(index)});
    return random;
}

fn makeKey(random: *Shake256, leaf_index: u32, key: *pool.Key) void {
    random.squeeze(&key.parameter);
    key.leaf_index = be32(leaf_index);
    var ends: [pool.chain_count]Hash = undefined;
    for (&key.chains, &ends, 0..) |*chain, *end, i| {
        random.squeeze(&chain[0]);
        for (0..pool.max_digit) |step| {
            const chain_address = address(.chain, key.leaf_index, @intCast(i), @intCast(step));
            chain[step + 1] = keccak(&(key.parameter ++ chain_address ++ chain[step]));
        }
        end.* = chain[pool.max_digit];
    }
    var node = keccak(&(key.parameter ++ address(.leaf, key.leaf_index, 0, 0) ++ std.mem.asBytes(&ends).*));
    for (&key.path, 0..) |*sibling, height| {
        random.squeeze(sibling);
        const index = leaf_index >> @intCast(height);
        const children = if (index & 1 == 0) node ++ sibling.* else sibling.* ++ node;
        const parent_address = address(.parent, be32(0), @intCast(height + 1), index >> 1);
        node = keccak(&(key.parameter ++ parent_address ++ children));
    }
    key.root = node;
}

/// Counts a randomizer up from a random start until the digest has the kind's digit sum.
fn grind(
    random: *Shake256,
    key: *const pool.Key,
    index: usize,
    kind: pool.Digest.Kind,
    message: pool.Message,
) pool.Digest {
    var root = key.root;
    // Across the keys, every byte of the root is the differing one at least twice.
    if (kind == .wrong_root) root[index % root.len] ^= @as(u8, 1) << @intCast(index % 8);
    var start: Hash = undefined;
    random.squeeze(&start);
    var counter = std.mem.readInt(u160, &start, .big);
    var input = start ++ key.parameter ++ root ++ pool.frame ++ message ++ key.leaf_index;
    for (0..max_trials) |_| {
        const randomizer = input[0..@sizeOf(Hash)];
        std.mem.writeInt(u160, randomizer, counter, .big);
        const digest = keccak(&input);
        const sum = digitSum(&digest);
        const found = switch (kind) {
            .valid, .wrong_root => sum == pool.target_sum,
            .sum_159 => sum == 159,
            .sum_161 => sum == 161,
            .sum_above => sum > 161,
        };
        if (found) return .{
            .key = @intCast(index),
            .kind = kind,
            .root = root,
            .message = message,
            .randomizer = randomizer.*,
            .digest = digest,
        };
        counter +%= 1;
    }
    @panic("no digest with the wanted digit sum");
}

pub fn main(init: std.process.Init) !void {
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);
    if (args.len != 2) return error.ExpectedOutputPath;
    const out = try arena.create(pool.Pool);

    for (&out.keys, &out.digests, 0..) |*key, *digests, k| {
        var random = seeded("lodestar fuzz_xmss_verify key", k);
        var leaf_index: [4]u8 = undefined;
        random.squeeze(&leaf_index);
        makeKey(&random, if (k < leaf_indices.len) leaf_indices[k] else @bitCast(leaf_index), key);

        var messages: [3]pool.Message = undefined;
        for (&messages) |*message| random.squeeze(message);
        for (digests, pool.digest_kinds, [_]u2{ 0, 0, 1, 2, 0, 0, 0, 0 }) |*digest, kind, message| {
            digest.* = grind(&random, key, k, kind, messages[message]);
        }
    }

    var signed: usize = 0;
    for (signed_keys, 0..) |signed_key, k| {
        var random = seeded("lodestar fuzz_xmss_verify signer", k);
        var seed: xmss.Seed = undefined;
        random.squeeze(&seed);
        const subtree_root = try xmss.SigningTree.subtreeRoot(&seed, signed_key.log_leaves, 0);
        var tree = try xmss.SigningTree.fromSubtrees(init.gpa, &seed, signed_key.log_leaves, &.{subtree_root});
        defer tree.deinit(init.gpa);
        for (signed_key.indices) |index| {
            var message: xmss.Message = undefined;
            random.squeeze(&message);
            const signature = try tree.sign(&seed, index, &message);
            out.signed[signed] = tree.public_key.asBytes().* ++ message ++ signature.asBytes().*;
            signed += 1;
        }
    }
    std.debug.assert(signed == out.signed.len);

    var undecoded: []u8 = std.mem.asBytes(&out.vectors);
    for (vectors) |hex| {
        var fields = std.mem.tokenizeAny(u8, hex, " \n");
        while (fields.next()) |field| {
            const bytes = try std.fmt.hexToBytes(undecoded, field);
            undecoded = undecoded[bytes.len..];
        }
    }
    std.debug.assert(undecoded.len == 0);

    try std.Io.Dir.cwd().writeFile(init.io, .{ .sub_path = args[1], .data = std.mem.asBytes(out) });
}
