const std = @import("std");
const hash = @import("hash.zig");
const layout = @import("layout.zig");
const params = @import("params.zig");
const tree = @import("tree.zig");
const wots = @import("wots.zig");
const Hash = params.Hash;

pub const Verification = struct {
    public_key: *const layout.PublicKey,
    message: *const params.Message,
    signature: *const layout.Signature,
};

pub fn verify(
    key: *const layout.PublicKey,
    message: *const params.Message,
    sig: *const layout.Signature,
) bool {
    const index = sig.leafIndex();
    const input = layout.DigestInput.init(key, index, message, sig.randomizer);
    const digest = hash.one(layout.DigestInput, &input);
    const digits = wots.codeword(&digest) orelse return false;

    var leaf_input: layout.LeafInput = undefined;
    wots.leafInputFromSig(&key.parameter, index, &digits, &sig.chains, &leaf_input);
    const leaf = hash.one(layout.LeafInput, &leaf_input);
    const root = tree.rootFromPath(&key.parameter, index, leaf, &sig.path);
    return std.mem.eql(u8, &root, &key.root);
}

const batch_size = 8;

/// Writes one result per item in input order. The result slice must not overlap the inputs.
/// If the lengths differ, returns `error.LengthMismatch` without changing `valid`.
pub fn verifyMany(items: []const Verification, valid: []bool) error{LengthMismatch}!void {
    if (items.len != valid.len) return error.LengthMismatch;

    // Rejected digests can leave room for inputs from the next batch.
    var leaf_inputs: [batch_size]layout.LeafInput = undefined;
    var positions: [batch_size]usize = undefined;
    var count: usize = 0;
    var offset: usize = 0;
    while (offset < items.len) {
        const n = @min(batch_size, items.len - offset);
        const batch = items[offset..][0..n];
        var inputs: [batch_size]layout.DigestInput = undefined;
        var digests: [batch_size]Hash = undefined;
        for (batch, inputs[0..n]) |item, *input| {
            input.* = .init(item.public_key, item.signature.leafIndex(), item.message, item.signature.randomizer);
        }
        hash.many(layout.DigestInput, inputs[0..n], digests[0..n]);

        for (batch, digests[0..n], offset..) |item, *digest, i| {
            const digits = wots.codeword(digest) orelse {
                valid[i] = false;
                continue;
            };
            positions[count] = i;
            wots.leafInputFromSig(
                &item.public_key.parameter,
                item.signature.leafIndex(),
                &digits,
                &item.signature.chains,
                &leaf_inputs[count],
            );
            count += 1;
            if (count == batch_size) {
                verifyPaths(items, &positions, &leaf_inputs, valid);
                count = 0;
            }
        }
        offset += n;
    }
    if (count != 0) verifyPaths(items, positions[0..count], leaf_inputs[0..count], valid);
}

fn verifyPaths(
    items: []const Verification,
    positions: []const usize,
    leaf_inputs: []const layout.LeafInput,
    valid: []bool,
) void {
    var buffer: [batch_size]Hash = undefined;
    const nodes = buffer[0..positions.len];
    hash.many(layout.LeafInput, leaf_inputs, nodes);
    for (0..params.tree_height) |height| {
        var inputs: [batch_size]layout.ParentInput = undefined;
        for (positions, nodes, inputs[0..nodes.len]) |i, node, *input| {
            const item = items[i];
            const sibling = item.signature.path[height];
            input.* = tree.pathParentInput(&item.public_key.parameter, item.signature.leafIndex(), height, node, sibling);
        }
        hash.many(layout.ParentInput, inputs[0..nodes.len], nodes);
    }
    for (positions, nodes) |i, *node| {
        valid[i] = std.mem.eql(u8, node, &items[i].public_key.root);
    }
}
