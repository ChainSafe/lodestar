const std = @import("std");
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const Hash = params.Hash;
const Digits = params.Digits;
const Chains = params.Chains;

pub fn codeword(digest: *const Hash) ?Digits {
    // The low bit of each base-4 digit contributes one, the high bit two.
    const low: u160 = std.math.maxInt(u160) / 3;
    const bits = std.mem.readInt(u160, digest, .big);
    if (@popCount(bits & low) + 2 * @popCount(bits & ~low) != params.target_sum) return null;

    var digits: Digits = undefined;
    for (&digits, 0..) |*digit, i| {
        digit.* = @truncate(digest[i / 4] >> @intCast(6 - 2 * (i % 4)));
    }
    return digits;
}

const Trial = struct { randomizer: Hash, digits: Digits };

/// The signer takes the first success, even when the 160-bit counter wraps.
fn grind(input: *const layout.DigestInput, limit: u64) error{NoCodeword}!Trial {
    const batch = 64;
    std.debug.assert(limit <= 1 << 32);
    const base = std.mem.readInt(u160, &input.randomizer, .big);
    var inputs: [batch]layout.DigestInput = @splat(input.*);
    defer std.crypto.secureZero(u8, std.mem.asBytes(&inputs));

    var offset: u64 = 0;
    while (offset < limit) : (offset += batch) {
        const count: usize = @intCast(@min(batch, limit - offset));
        for (inputs[0..count], 0..) |*trial, i| {
            std.mem.writeInt(u160, &trial.randomizer, base +% (offset + i), .big);
        }
        var digests: [batch]Hash = undefined;
        hash.many(layout.DigestInput, inputs[0..count], digests[0..count]);
        for (digests[0..count], 0..) |*digest, i| {
            if (codeword(digest)) |digits| {
                return .{ .randomizer = inputs[i].randomizer, .digits = digits };
            }
        }
    }
    return error.NoCodeword;
}

/// Each round advances every chain whose interval [from, to) includes the step.
fn walk(parameter: *const Hash, index: u32, values: *Chains, from: *const Digits, to: *const Digits) void {
    var inputs: [params.chain_count]layout.ChainInput = undefined;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&inputs));
    var outputs: [params.chain_count]Hash = undefined;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&outputs));
    var active: [params.chain_count]u8 = undefined;
    for (0..params.max_digit) |step| {
        var count: usize = 0;
        for (values, 0..) |value, i| {
            if (step < from[i] or step >= to[i]) continue;
            active[count] = @intCast(i);
            inputs[count] = .{
                .parameter = parameter.*,
                .address = layout.address(.chain, index, @intCast(i), @intCast(step)),
                .value = value,
            };
            count += 1;
        }
        if (count == 0) continue;
        hash.many(layout.ChainInput, inputs[0..count], outputs[0..count]);
        for (active[0..count], outputs[0..count]) |chain, value| values[chain] = value;
    }
}

const starts: Digits = @splat(0);
const ends: Digits = @splat(params.max_digit);
const leaf_batch_size = 8;

fn chainStarts(parameter: *const Hash, seed: *const params.Seed, first: u32, out: []Chains) void {
    var inputs: [leaf_batch_size]layout.SeedInput = undefined;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&inputs));
    for (inputs[0..out.len], 0..) |*input, i| {
        const index = first + @as(u32, @intCast(i));
        input.* = .{
            .prefix = parameter.*,
            .address = layout.address(.starts, index, 0, 0),
            .seed = seed.*,
        };
    }
    hash.expandMany(Chains, inputs[0..out.len], out);
}

// On entry, `chain_ends[i]` holds chain i at step `from[i]`.
fn finishLeafInput(parameter: *const Hash, index: u32, from: *const Digits, input: *layout.LeafInput) void {
    input.parameter = parameter.*;
    input.address = layout.address(.leaf, index, 0, 0);
    walk(parameter, index, &input.chain_ends, from, &ends);
}

/// Writes consecutive leaves starting at `first`. The last index must fit in u32.
pub fn leaves(parameter: *const Hash, seed: *const params.Seed, first: u32, out: []Hash) void {
    std.debug.assert(out.len == 0 or out.len - 1 <= std.math.maxInt(u32) - first);
    var values: [leaf_batch_size]Chains = undefined;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&values));
    var inputs: [leaf_batch_size]layout.LeafInput = undefined;
    defer std.crypto.secureZero(u8, std.mem.asBytes(&inputs));

    var offset: usize = 0;
    while (offset < out.len) {
        const n = @min(leaf_batch_size, out.len - offset);
        const base = first + @as(u32, @intCast(offset));
        chainStarts(parameter, seed, base, values[0..n]);
        for (inputs[0..n], values[0..n], 0..) |*input, *chains, i| {
            input.chain_ends = chains.*;
            finishLeafInput(parameter, base + @as(u32, @intCast(i)), &starts, input);
        }
        hash.many(layout.LeafInput, inputs[0..n], out[offset..][0..n]);
        offset += n;
    }
}

/// The caller must check the digest's digit sum with `codeword` first.
pub fn leafInputFromSig(
    parameter: *const Hash,
    index: u32,
    digits: *const Digits,
    values: *const Chains,
    out: *layout.LeafInput,
) void {
    out.chain_ends = values.*;
    finishLeafInput(parameter, index, digits, out);
}

pub fn sign(
    key: *const layout.PublicKey,
    seed: *const params.Seed,
    prf: *const [32]u8,
    index: u32,
    message: *const params.Message,
    randomizer: *Hash,
    chains: *Chains,
) error{NoCodeword}!void {
    var input: layout.RandomizerInput = .{
        .prf = prf.*,
        .parameter = key.parameter,
        .message = message.*,
        .leaf_index = layout.be32(index),
    };
    defer std.crypto.secureZero(u8, std.mem.asBytes(&input));
    var digest_input = layout.DigestInput.init(key, index, message, hash.one(layout.RandomizerInput, &input));
    defer std.crypto.secureZero(u8, &digest_input.randomizer);
    const trial = try grind(&digest_input, 1 << 32);
    randomizer.* = trial.randomizer;
    const output: *[1]Chains = chains;
    chainStarts(&key.parameter, seed, index, output);
    walk(&key.parameter, index, chains, &starts, &trial.digits);
}

test "grinding wraps and takes the first admissible randomizer within the limit" {
    const key: layout.PublicKey = .{ .parameter = @splat(0), .root = @splat(0) };
    var input = layout.DigestInput.init(&key, 0, &@splat(0), @splat(0));
    std.mem.writeInt(u160, &input.randomizer, std.math.maxInt(u160) - 10, .big);
    try std.testing.expectError(error.NoCodeword, grind(&input, 17299));
    const trial = try grind(&input, 17300);
    try std.testing.expectEqual(0x4388, std.mem.readInt(u160, &trial.randomizer, .big));
}
