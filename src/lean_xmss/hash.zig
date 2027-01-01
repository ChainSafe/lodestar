const std = @import("std");
const keccak = @import("keccak");
const layout = @import("layout.zig");
const params = @import("params.zig");
const Hash = params.Hash;
const Seed = params.Seed;

pub fn one(comptime Input: type, input: *const Input) Hash {
    var result: Hash = undefined;
    keccak.keccak256(@sizeOf(Input), std.mem.asBytes(input), @sizeOf(Hash), &result);
    return result;
}

pub fn many(comptime Input: type, inputs: []const Input, outputs: []Hash) void {
    keccak.keccak256Many(@sizeOf(Input), @ptrCast(inputs), @sizeOf(Hash), outputs) catch
        @panic("leanXMSS hash batch length mismatch");
}

pub fn expandMany(comptime Output: type, inputs: []const layout.SeedInput, outputs: []Output) void {
    keccak.shake256Many(@sizeOf(layout.SeedInput), @ptrCast(inputs), @sizeOf(Output), @ptrCast(outputs)) catch
        @panic("leanXMSS hash batch length mismatch");
}

fn expand(prefix: *const Hash, addr: layout.Address, seed: *const Seed, comptime len: usize, out: *[len]u8) void {
    var input: layout.SeedInput = .{ .prefix = prefix.*, .address = addr, .seed = seed.* };
    defer std.crypto.secureZero(u8, std.mem.asBytes(&input));
    keccak.shake256(@sizeOf(layout.SeedInput), std.mem.asBytes(&input), len, out);
}

fn derive(seed: *const Seed, last: u32, comptime len: usize, out: *[len]u8) void {
    const tag = "leanXMSS".* ++ layout.be32(0) ++ layout.be32(0) ++ layout.be32(last);
    expand(&tag, layout.address(.keys, 0, 0, 0), seed, len, out);
}

/// P is the prefix of the SHAKE256 output P || SK.prf.
pub fn deriveParameter(seed: *const Seed, last: u32) Hash {
    var parameter: Hash = undefined;
    derive(seed, last, parameter.len, &parameter);
    return parameter;
}

pub fn deriveSigningMaterial(seed: *const Seed, last: u32, out: *layout.SigningMaterial) void {
    derive(seed, last, @sizeOf(layout.SigningMaterial), std.mem.asBytes(out));
}

pub fn surrogate(parameter: *const Hash, seed: *const Seed, height: u32) Hash {
    var node: Hash = undefined;
    expand(parameter, layout.address(.surrogate, 0, height, 1), seed, node.len, &node);
    return node;
}
