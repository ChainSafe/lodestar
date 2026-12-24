const std = @import("std");
const testing = std.testing;
const xmss = @import("root.zig");
const wots = @import("wots.zig");
const PublicKey = xmss.PublicKey;
const Signature = xmss.Signature;

const Fixture = struct {
    key: PublicKey,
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

// ethereum/lean-xmss-specs 1ae569807d. Each row is a public key, message
// and complete signature from formal/Tests/Spec.lean. The last two valid
// rows are key1_3 and second_randomizer from evm/test/LeanXmss.t.sol.
fn fixtures(comptime count: usize, data: []const u8) ![count]Fixture {
    var result: [count]Fixture = undefined;
    var lines = std.mem.tokenizeScalar(u8, data, '\n');
    for (&result) |*fixture| {
        var fields = std.mem.tokenizeScalar(u8, lines.next().?, ' ');
        try decode(std.mem.asBytes(&fixture.key), fields.next().?);
        try decode(&fixture.message, fields.next().?);
        try decode(std.mem.asBytes(&fixture.signature), fields.next().?);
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

test "signatures match the Lean vectors below and at the cache height" {
    const cases = try fixtures(6, accepted);
    var seed: xmss.Seed = undefined;
    for (&seed, 0..) |*byte, i| byte.* = @intCast(0x80 + i);
    // The upstream vectors reuse this seed across key sizes for testing only.
    for (cases[0..2], [_]u6{ 2, 10 }, [_]u32{ 3, 235 }) |*case, log_leaves, index| {
        errdefer std.debug.print("leaf {d} of 2^{d}\n", .{ index, log_leaves });
        var tree = try xmss.SigningTree.generate(testing.allocator, testing.io, &seed, log_leaves, .none);
        defer tree.deinit(testing.allocator);
        try testing.expectEqual(case.key, tree.public_key);
        const sig = try tree.sign(&seed, index, &case.message);
        try testing.expectEqualSlices(u8, case.signature.asBytes(), sig.asBytes());
        try testing.expectError(error.LeafOutOfRange, tree.sign(&seed, @as(u32, 1) << @intCast(log_leaves), &case.message));
    }
}

test "verification reads the big-endian index independently of the key size" {
    const cases = try fixtures(6, accepted);
    for (cases[2..4], [_]u32{ 0x04030201, std.math.maxInt(u32) }) |*case, index| {
        errdefer std.debug.print("leaf {x}\n", .{index});
        const key = PublicKey.fromBytes(case.key.asBytes());
        var sig = Signature.fromBytes(case.signature.asBytes()).*;
        try testing.expectEqual(index, sig.leafIndex());
        try testing.expect(xmss.verify(key, &case.message, &sig));
        if (index != @byteSwap(index)) {
            std.mem.reverse(u8, &sig.leaf_index);
            try testing.expect(!xmss.verify(key, &case.message, &sig));
        }
    }
}

test "verification accepts a second admissible randomizer" {
    const cases = try fixtures(6, accepted);
    const first = &cases[4];
    const second = &cases[5];
    try testing.expect(!std.mem.eql(u8, &first.signature.randomizer, &second.signature.randomizer));
    try testing.expect(xmss.verify(&first.key, &first.message, &second.signature));
}

// ethereum/consensus-specs 10d58b5662, tests/core/pyspec/eth_consensus_specs/utils/xmss_kat.json
test "pq-orbit signatures fail even after reordering the public key and index" {
    var lines = std.mem.tokenizeScalar(u8, @embedFile("testdata/pq_orbit.hex"), '\n');
    var key: PublicKey = undefined;
    var message: xmss.Message = undefined;
    var sig: Signature = undefined;
    try decode(std.mem.asBytes(&key), lines.next().?);
    try decode(&message, lines.next().?);
    try decode(std.mem.asBytes(&sig), lines.next().?);
    try testing.expectEqual(null, lines.next());
    try testing.expect(!xmss.verify(&key, &message, &sig));

    std.mem.swap(xmss.Hash, &key.root, &key.parameter);
    std.mem.reverse(u8, &sig.leaf_index);
    try testing.expectEqual(2781052441, sig.leafIndex());
    try testing.expect(!xmss.verify(&key, &message, &sig));
}

test "the first signature chain uses the most significant base-4 digit" {
    var digest: xmss.Hash = @splat(0xaa);
    digest[0] = 0b00_01_10_11;
    digest[digest.len - 1] = 0b10_10_11_11;
    var expected: [xmss.chain_count]u2 = @splat(2);
    expected[0..4].* = .{ 0, 1, 2, 3 };
    expected[expected.len - 2 ..].* = .{ 3, 3 };
    try testing.expectEqual(expected, wots.codeword(&digest).?);

    digest[0] = 0b00_01_10_10;
    try testing.expectEqual(null, wots.codeword(&digest));
    digest[0] = 0b01_01_10_11;
    try testing.expectEqual(null, wots.codeword(&digest));
}

test "single-bit changes to the key, message or signature fail" {
    var fixture = (try fixtures(6, accepted))[2];
    const key = PublicKey.fromBytes(fixture.key.asBytes());
    const sig = Signature.fromBytes(fixture.signature.asBytes());
    try testing.expect(xmss.verify(key, &fixture.message, sig));
    inline for (.{ "key", "message", "signature" }) |field| {
        const bytes = std.mem.asBytes(&@field(fixture, field));
        for (0..bytes.len * 8) |bit| {
            errdefer std.debug.print("{s} bit {d}\n", .{ field, bit });
            const mask = @as(u8, 1) << @intCast(bit % 8);
            bytes[bit / 8] ^= mask;
            defer bytes[bit / 8] ^= mask;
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
    const cases = try fixtures(6, accepted);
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
