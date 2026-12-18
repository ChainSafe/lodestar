const std = @import("std");
const testing = std.testing;
const xmss = @import("root.zig");
const PublicKey = xmss.PublicKey;
const Signature = xmss.Signature;

const Fixture = struct {
    key: PublicKey,
    index: u32,
    message: xmss.Message,
    signature: Signature,

    fn verification(self: *const Fixture) xmss.Verification {
        return .{
            .public_key = &self.key,
            .message = &self.message,
            .signature = &self.signature,
        };
    }
};

// ethereum/lean-xmss 5856693ec1, evm/test/LeanXmss.t.sol and formal/Tests/Spec.lean
// give the index separately from the signature body.
fn fixtures(comptime count: usize, data: []const u8) ![count]Fixture {
    var result: [count]Fixture = undefined;
    var lines = std.mem.tokenizeScalar(u8, data, '\n');
    for (&result) |*fixture| {
        var fields = std.mem.tokenizeScalar(u8, lines.next().?, ' ');
        try decode(std.mem.asBytes(&fixture.key), fields.next().?);
        fixture.index = try std.fmt.parseInt(u32, fields.next().?, 10);
        try decode(&fixture.message, fields.next().?);
        const signature = std.mem.asBytes(&fixture.signature);
        std.mem.writeInt(u32, signature[0..4], fixture.index, .little);
        try decode(signature[4..], fields.next().?);
        try testing.expectEqual(null, fields.next());
    }
    try testing.expectEqual(null, lines.next());
    return result;
}

fn decode(out: []u8, hex: []const u8) !void {
    try testing.expectEqual(out.len * 2, hex.len);
    _ = try std.fmt.hexToBytes(out, hex);
}

const accepted = @embedFile("testdata/known_answer.hex");

// ethereum/consensus-specs 8c640e639b, tests/core/pyspec/eth_consensus_specs/utils/xmss_kat.json
test "pq-orbit indexed signature verifies as received" {
    var lines = std.mem.tokenizeScalar(u8, @embedFile("testdata/pq_orbit.hex"), '\n');
    var key_bytes: [40]u8 = undefined;
    var message: xmss.Message = undefined;
    var sig_bytes: [2264]u8 = undefined;
    try decode(&key_bytes, lines.next().?);
    try decode(&message, lines.next().?);
    try decode(&sig_bytes, lines.next().?);
    try testing.expectEqual(null, lines.next());

    const key = PublicKey.fromBytes(&key_bytes);
    const sig = Signature.fromBytes(&sig_bytes);
    try testing.expectEqual(2781052441, sig.leafIndex());
    try testing.expect(xmss.verify(key, &message, sig));
    const items = [_]xmss.Verification{.{ .public_key = key, .message = &message, .signature = sig }};
    var valid: [1]bool = undefined;
    try xmss.verifyMany(&items, &valid);
    try testing.expect(valid[0]);
}

test "signing matches the first admissible randomizer and verification accepts the next" {
    const cases = try fixtures(5, accepted);
    const max = std.math.maxInt(u32);
    for ([_]u8{ 9, 7 }, 0..) |seed_byte, i| {
        const seed: xmss.Seed = @splat(seed_byte);
        const leaves: xmss.LeafRange = if (i == 0)
            .{ .first = 0, .last = 1023 }
        else
            .{ .first = max - 1023, .last = max };
        var tree = try xmss.SigningTree.generatePruned(testing.allocator, testing.io, &seed, leaves, .none);
        defer tree.deinit(testing.allocator);
        const subtree = try tree.prepareSubtree(&seed, leaves.first);
        for (cases[2 * i ..][0..2]) |*case| {
            errdefer std.debug.print("leaf {d}\n", .{case.index});
            try testing.expectEqual(case.key, tree.public_key);
            const sig = try subtree.sign(&seed, case.index, &case.message);
            try testing.expectEqualSlices(u8, case.signature.asBytes(), sig.asBytes());
        }
    }
    const first = &cases[3];
    const second = &cases[4];
    try testing.expect(!std.mem.eql(u8, &first.signature.randomizer, &second.signature.randomizer));
    try testing.expect(xmss.verify(&first.key, &first.message, &second.signature));
}

test "single-bit changes to the key, message or signature fail" {
    var fixture = (try fixtures(5, accepted))[3];
    const key = PublicKey.fromBytes(fixture.key.asBytes());
    const sig = Signature.fromBytes(fixture.signature.asBytes());
    try testing.expect(xmss.verify(key, &fixture.message, sig));
    for (0..32) |bit| {
        errdefer std.debug.print("index bit {d}\n", .{bit});
        const mask = @as(u8, 1) << @intCast(bit % 8);
        fixture.signature.leaf_index[bit / 8] ^= mask;
        defer fixture.signature.leaf_index[bit / 8] ^= mask;
        try testing.expect(!xmss.verify(key, &fixture.message, sig));
    }
    for ([_][]u8{ std.mem.asBytes(&fixture.key), &fixture.message, std.mem.asBytes(&fixture.signature)[4..] }) |bytes| {
        for (bytes, 0..) |*byte, i| {
            errdefer std.debug.print("byte {d} of {d}\n", .{ i, bytes.len });
            byte.* ^= 1;
            defer byte.* ^= 1;
            try testing.expect(!xmss.verify(key, &fixture.message, sig));
        }
    }
}

test "matching chain openings and paths with digit sums 159 and 161 fail" {
    const cases = try fixtures(2, @embedFile("testdata/wrong_sum.hex"));
    const items = [_]xmss.Verification{ cases[0].verification(), cases[1].verification() };
    var valid: [items.len]bool = @splat(true);
    try xmss.verifyMany(&items, &valid);
    try testing.expectEqual([_]bool{ false, false }, valid);
    for (&cases, [_]u8{ 159, 161 }) |*case, sum| {
        errdefer std.debug.print("digit sum {d}\n", .{sum});
        try testing.expect(!xmss.verify(&case.key, &case.message, &case.signature));
    }
}

test "verifyMany preserves positions across rejected digests and partial batches" {
    const cases = try fixtures(5, accepted);
    const wrong_sum = try fixtures(2, @embedFile("testdata/wrong_sum.hex"));
    // The digest passes the sum check, but the path reaches a root one bit away.
    const wrong_root = (try fixtures(1, @embedFile("testdata/wrong_root.hex")))[0];
    var wrong_index = cases[0];
    wrong_index.signature.leaf_index[0] ^= 1;
    var bad_path = cases[1];
    bad_path.signature.path[31][0] ^= 1;
    var bad_chain = cases[2];
    bad_chain.signature.chains[79][0] ^= 1;

    var items: [41]xmss.Verification = undefined;
    var expected: [items.len]bool = undefined;
    for (&items, 0..) |*item, i| {
        const fixture, const ok = switch (i) {
            0, 8...15, 40 => .{ &wrong_sum[i % 2], false },
            19 => .{ &wrong_index, false },
            22 => .{ &bad_chain, false },
            31 => .{ &bad_path, false },
            39 => .{ &wrong_root, false },
            else => .{ &cases[i % cases.len], true },
        };
        item.* = fixture.verification();
        expected[i] = ok;
        errdefer std.debug.print("item {d}\n", .{i});
        try testing.expectEqual(ok, xmss.verify(item.public_key, item.message, item.signature));
    }
    var valid: [items.len]bool = @splat(true);
    try testing.expectError(error.LengthMismatch, xmss.verifyMany(&items, valid[1..]));
    try testing.expectEqual(@as([items.len]bool, @splat(true)), valid);
    for (0..items.len + 1) |n| {
        errdefer std.debug.print("batch length {d}\n", .{n});
        for (&valid, expected) |*result, ok| result.* = !ok;
        try xmss.verifyMany(items[0..n], valid[0..n]);
        try testing.expectEqualSlices(bool, expected[0..n], valid[0..n]);
    }
}
