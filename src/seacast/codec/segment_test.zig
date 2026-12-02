const std = @import("std");
const testing = std.testing;

const Bytes32 = @import("../types.zig").Bytes32;
const merkle = @import("merkle.zig");
const profile = @import("profile.zig");
const reed_solomon = @import("reed_solomon.zig");
const segment = @import("segment.zig");
const Descriptor = segment.Descriptor;
const Group = segment.Group;
const snappy = @import("snappy.zig");
const support = @import("test_support.zig");

const gpa = testing.allocator;
const unit = segment.unit;

/// Room for the groups of bodies of up to eight units.
const small: segment.Limits = .{ .data_bytes = 12 * unit, .parity_bytes = 12 * unit };

/// A publisher's group of `body`, and a receiver's beside it.
const Pair = struct {
    built: Group,
    read: Group,

    fn init(limits: segment.Limits) !Pair {
        var built = try Group.init(gpa, limits);
        errdefer built.deinit(gpa);
        return .{ .built = built, .read = try Group.init(gpa, limits) };
    }

    fn deinit(self: *Pair) void {
        self.read.deinit(gpa);
        self.built.deinit(gpa);
    }

    fn build(self: *Pair, body: []const u8) !void {
        try self.built.beginEncode(body);
        try testing.expectEqual(segment.Step.complete, self.built.run());
        try testing.expect(self.built.descriptor.isValid());
    }

    /// Puts the chunks `indices` of the group built, each with the digest
    /// level 1 proves for it or with none.
    fn give(self: *Pair, indices: []const u32, with_digests: bool) !void {
        try self.read.beginDecode(&self.built.descriptor);
        for (indices) |index| {
            const digest = self.built.leaf(index);
            try self.read.put(index, self.built.chunk(index), if (with_digests) &digest else null);
        }
    }

    /// The group read is the group built, chunk for chunk and proof for
    /// proof, and its body is `body`.
    fn expectSame(self: *Pair, body: []const u8, out: []u8) !void {
        try testing.expect(self.read.isComplete());
        try testing.expectEqual(@as(?usize, body.len), self.read.bodyLen());
        try testing.expectEqual(@as(?usize, body.len), self.read.bodyInto(out));
        try testing.expectEqualSlices(u8, body, out[0..body.len]);
        var a: merkle.Proof = undefined;
        var b: merkle.Proof = undefined;
        for (0..self.built.n) |i| {
            const index: u32 = @intCast(i);
            try testing.expectEqualSlices(u8, self.built.chunk(index), self.read.chunk(index));
            try testing.expectEqualSlices(u8, &self.built.leaf(index), &self.read.leaf(index));
            try testing.expectEqualSlices(u8, std.mem.sliceAsBytes(self.built.proof(index, &a)), std.mem.sliceAsBytes(self.read.proof(index, &b)));
        }
    }
};

fn sequence(out: []u32, from: u32) []const u32 {
    for (out, 0..) |*index, i| index.* = from + @as(u32, @intCast(i));
    return out;
}

test "a descriptor is 51 bytes, field by field" {
    var root: Bytes32 = undefined;
    for (&root, 0..) |*byte, i| byte.* = @intCast(0xa0 + i);
    const d: Descriptor = .{
        .version = 2,
        .hash_id = 0,
        .encoding = 1,
        .count = 0x0403_0201,
        .segment_size = 0x0807_0605,
        .total_length = 0x100f_0e0d_0c0b_0a09,
        .root = root,
    };
    const bytes = d.serialize();
    try testing.expectEqual(@as(usize, 51), bytes.len);
    try testing.expectEqualSlices(u8, &.{ 2, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16 }, bytes[0..19]);
    try testing.expectEqualSlices(u8, &root, bytes[19..]);
    try testing.expectEqualDeep(d, Descriptor.deserialize(&bytes));

    // `group_id(d) = sha256(0x02 || serialize(d))`.
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    hasher.update(&.{0x02});
    hasher.update(&bytes);
    var expected: Bytes32 = undefined;
    hasher.final(&expected);
    try testing.expectEqualSlices(u8, &expected, &segment.groupId(&d));
}

test "a descriptor is valid within the limits and no field overflows the checks" {
    const coded: Descriptor = .{ .version = 2, .encoding = 1, .count = 10, .segment_size = 1000, .total_length = 4500 };
    try testing.expect(coded.isValid());
    try testing.expectEqual(@as(u32, 5), coded.k());
    try testing.expectEqual(@as(u64, 500), coded.segmentLength(4));
    try testing.expectEqual(@as(u64, 1000), coded.segmentLength(3));
    try testing.expectEqual(@as(u64, 1000), coded.segmentLength(9));
    try testing.expectEqual(@as(usize, 4), coded.proofLen());

    const Edit = struct {
        fn with(base: Descriptor, comptime field: []const u8, value: anytype) Descriptor {
            var edited = base;
            @field(edited, field) = value;
            return edited;
        }
    };
    try testing.expect(!Edit.with(coded, "hash_id", 1).isValid());
    try testing.expect(!Edit.with(coded, "encoding", 2).isValid());
    try testing.expect(Edit.with(coded, "encoding", 0).isValid());
    try testing.expect(!Edit.with(coded, "version", 0).isValid());
    try testing.expect(!Edit.with(coded, "version", 3).isValid());
    try testing.expect(!Edit.with(coded, "count", 9).isValid());
    try testing.expect(!Edit.with(coded, "count", 11).isValid());
    try testing.expect(!Edit.with(coded, "count", 5).isValid());
    try testing.expect(!Edit.with(coded, "segment_size", 0).isValid());
    try testing.expect(!Edit.with(coded, "total_length", 0).isValid());
    try testing.expect(!Edit.with(coded, "total_length", 4000).isValid());
    try testing.expect(!Edit.with(coded, "total_length", 5001).isValid());
    try testing.expect(Edit.with(coded, "total_length", 5000).isValid());
    try testing.expect(!Edit.with(coded, "segment_size", segment.max_segment_size + 1).isValid());

    // A segment of the most bytes, and of one more.
    const one: Descriptor = .{ .version = 2, .encoding = 1, .count = 2, .segment_size = segment.max_segment_size, .total_length = segment.max_segment_size };
    try testing.expect(one.isValid());
    try testing.expect(!Edit.with(Edit.with(one, "segment_size", segment.max_segment_size + 1), "total_length", segment.max_segment_size + 1).isValid());
    try testing.expect(!Edit.with(Edit.with(one, "segment_size", std.math.maxInt(u32)), "total_length", std.math.maxInt(u32)).isValid());

    // The widest coded group, and one chunk more.
    const widest: Descriptor = .{ .version = 2, .encoding = 1, .count = 256, .segment_size = segment.max_segment_size, .total_length = 128 * segment.max_segment_size };
    try testing.expect(widest.isValid());
    const wider: Descriptor = .{ .version = 2, .encoding = 1, .count = 258, .segment_size = unit, .total_length = 129 * unit };
    try testing.expect(!wider.isValid());

    const plain: Descriptor = .{ .version = 1, .encoding = 1, .count = segment.max_plain_chunks, .segment_size = 7, .total_length = 7 * segment.max_plain_chunks };
    try testing.expect(plain.isValid());
    try testing.expect(!Edit.with(plain, "total_length", 7 * segment.max_plain_chunks + 1).isValid());
    try testing.expect(!Edit.with(Edit.with(plain, "total_length", 7 * segment.max_plain_chunks + 1), "count", segment.max_plain_chunks + 1).isValid());

    const extremes = [_]Descriptor{
        .{ .version = 1, .count = 1, .segment_size = 1, .total_length = std.math.maxInt(u64) },
        .{ .version = 1, .count = 1, .segment_size = 1, .total_length = (1 << 32) + 1 },
        .{ .version = 1, .count = std.math.maxInt(u32), .segment_size = segment.max_segment_size, .total_length = std.math.maxInt(u64) },
        .{ .version = 1, .count = std.math.maxInt(u32), .segment_size = 1, .total_length = std.math.maxInt(u32) },
        .{ .version = 2, .encoding = 1, .count = 0, .segment_size = 3, .total_length = 3 * (1 << 31) },
        .{ .version = 2, .encoding = 1, .count = 2, .segment_size = segment.max_segment_size, .total_length = std.math.maxInt(u64) - 1 },
        .{ .version = 2, .count = std.math.maxInt(u32), .segment_size = std.math.maxInt(u32), .total_length = std.math.maxInt(u64) },
        .{ .version = 2, .count = 0, .segment_size = 0, .total_length = 0 },
    };
    for (extremes) |d| {
        try testing.expect(!d.isValid());
        _ = d.k();
        _ = d.segmentLength(0);
        _ = d.segmentLength(d.k() -| 1);
        _ = d.segmentLength(std.math.maxInt(u32));
        _ = d.proofLen();
        _ = segment.groupId(&d);
    }
}

test "random descriptors are judged without a fault, and a valid one within the bounds" {
    var prng = std.Random.DefaultPrng.init(0xdec0de);
    const random = prng.random();
    var valid: usize = 0;
    for (0..200_000) |round| {
        var d: Descriptor = .{
            .version = random.uintLessThan(u8, 4),
            .hash_id = if (random.uintLessThan(u8, 16) == 0) 1 else 0,
            .encoding = random.uintLessThan(u8, 3),
            .count = random.int(u32),
            .segment_size = random.int(u32),
            .total_length = random.int(u64),
        };
        if (round % 2 == 0) {
            d.segment_size = 1 + random.uintLessThan(u32, segment.max_segment_size + 2);
            d.total_length = random.uintLessThan(u64, 40 * @as(u64, d.segment_size));
            const k = d.k();
            d.count = switch (random.uintLessThan(u8, 4)) {
                0 => k,
                1 => 2 * k,
                2 => k + 1,
                else => random.uintLessThan(u32, 1100),
            };
        }
        if (!d.isValid()) continue;
        valid += 1;
        const k = d.k();
        try testing.expect(k >= 1 and k <= d.count and d.count <= segment.max_plain_chunks);
        try testing.expect(d.segment_size <= segment.max_segment_size);
        try testing.expect(d.version == 1 or d.count <= segment.max_chunks);
        const last = d.segmentLength(k - 1);
        try testing.expect(last >= 1 and last <= d.segment_size);
        try testing.expectEqual(d.total_length, @as(u64, k - 1) * d.segment_size + last);
    }
    try testing.expect(valid > 1000);
}

test "a group decodes from any K of its chunks, to the chunks its publisher built" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    const body = try gpa.alloc(u8, 8 * unit);
    defer gpa.free(body);
    const out = try gpa.alloc(u8, 8 * unit);
    defer gpa.free(out);
    var prng = std.Random.DefaultPrng.init(0x5ea);
    const random = prng.random();

    const lengths = [_]usize{ 1, 2, 1000, unit - 1, unit, unit + 1, 3 * unit + 77, 7 * unit + 99, 8 * unit };
    for (lengths) |len| {
        for ([_]bool{ false, true }) |compressible| {
            if (compressible) {
                for (body[0..len], 0..) |*byte, i| byte.* = @intCast(i / 7 % 13);
            } else {
                random.bytes(body[0..len]);
            }
            try pair.build(body[0..len]);
            const d = pair.built.descriptor;
            const k = d.k();
            const n = d.count;
            try testing.expectEqual(@as(u8, 2), d.version);
            try testing.expectEqual(@as(u8, 1), d.encoding);
            try testing.expectEqual(std.math.divCeil(usize, len, unit) catch unreachable, k);
            try testing.expectEqual(2 * k, n);

            var order: [16]u32 = undefined;
            for (0..n) |i| order[i] = @intCast(i);
            // The data alone, the parity alone, every other chunk, K at
            // random in any order, and more than K.
            for (0..8) |round| {
                var count: usize = k;
                switch (round) {
                    0 => {},
                    1 => std.mem.reverse(u32, order[0..n]),
                    2 => {
                        var at: usize = 0;
                        for (0..n) |i| {
                            if (i % 2 == 1) {
                                order[at] = @intCast(i);
                                at += 1;
                            }
                        }
                    },
                    7 => count = n,
                    6 => count = @min(n, k + 1),
                    else => random.shuffle(u32, order[0..n]),
                }
                try pair.give(order[0..count], round % 2 == 0);
                try testing.expectEqual(segment.Step.complete, pair.read.run());
                try pair.expectSame(body[0..len], out);
                for (order[0..count]) |index| try testing.expect(pair.read.wasGiven(index));
                for (order[count..n]) |index| try testing.expect(round == 2 or !pair.read.wasGiven(index));
                for (0..n) |i| order[i] = @intCast(i);
            }
        }
    }
}

test "level 2 takes its steps one bounded piece at a time" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    const body = try gpa.alloc(u8, 5 * unit);
    defer gpa.free(body);
    support.fillNoise(body);
    try pair.build(body);
    var parity: [5]u32 = undefined;
    try pair.give(sequence(&parity, 5), false);

    var steps: usize = 0;
    var result: segment.Step = .more;
    while (result == .more) : (steps += 1) {
        try testing.expect(!pair.read.isComplete());
        result = pair.read.step();
    }
    try testing.expectEqual(segment.Step.complete, result);
    try testing.expect(steps > 10 and steps <= Group.max_steps);
    // A group that is done stays done.
    try testing.expectEqual(segment.Step.complete, pair.read.step());
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    const out = try gpa.alloc(u8, body.len);
    defer gpa.free(out);
    try pair.expectSame(body, out);
}

test "too few chunks decode nothing, and the group says so again" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    var body: [3 * unit]u8 = undefined;
    support.fillLinear(&body);
    try pair.build(&body);
    try pair.give(&.{ 0, 4 }, true);
    try testing.expectEqual(segment.Step.too_few, pair.read.run());
    try testing.expectEqual(segment.Step.too_few, pair.read.step());
    try testing.expect(!pair.read.isComplete());
    try pair.give(&.{}, true);
    try testing.expectEqual(segment.Step.too_few, pair.read.run());
}

test "a chunk that is not the committed one fails the root" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    const body = try gpa.alloc(u8, 5 * unit);
    defer gpa.free(body);
    for (body, 0..) |*byte, i| byte.* = @truncate(i * i % 251);
    try pair.build(body);
    const d = pair.built.descriptor;
    const k = d.k();
    var chunk: [segment.max_segment_size]u8 = undefined;

    // A byte changed in a data chunk and in a parity chunk decoded from,
    // with and without the digest level 1 proved for the true chunk.
    for ([_]u32{ 1, k - 1, k }) |bad| {
        for ([_]bool{ false, true }) |with_digest| {
            try pair.read.beginDecode(&d);
            for (1..k + 1) |i| {
                const index: u32 = @intCast(i);
                const bytes = pair.built.chunk(index);
                @memcpy(chunk[0..bytes.len], bytes);
                if (index == bad) chunk[bytes.len / 2] ^= 1;
                const digest = pair.built.leaf(index);
                try pair.read.put(index, chunk[0..bytes.len], if (with_digest) &digest else null);
            }
            try testing.expectEqual(segment.Step.inconsistent, pair.read.run());
            try testing.expectEqual(segment.Step.inconsistent, pair.read.step());
            try testing.expect(!pair.read.isComplete());
        }
    }

    // A digest that is not the committed one fails it too.
    try pair.read.beginDecode(&d);
    for (1..k + 1) |i| {
        const index: u32 = @intCast(i);
        var digest = pair.built.leaf(index);
        if (i == 2) digest[0] ^= 1;
        try pair.read.put(index, pair.built.chunk(index), &digest);
    }
    try testing.expectEqual(segment.Step.inconsistent, pair.read.run());

    // And a root that is not the tree's.
    var other = d;
    other.root[31] ^= 1;
    try pair.read.beginDecode(&other);
    for (0..k) |i| try pair.read.put(@intCast(i), pair.built.chunk(@intCast(i)), null);
    try testing.expectEqual(segment.Step.inconsistent, pair.read.run());
}

test "a chunk held beyond the K decoded from is checked as one not held" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    var body: [3 * unit]u8 = undefined;
    support.fillNoise(&body);
    try pair.build(&body);
    const d = pair.built.descriptor;
    try testing.expectEqual(@as(u32, 6), d.count);

    // Every chunk is given, the last parity chunk with a byte changed and
    // no digest: it is computed again, and the group is the publisher's.
    try pair.read.beginDecode(&d);
    var chunk: [segment.max_segment_size]u8 = undefined;
    for (0..6) |i| {
        const index: u32 = @intCast(i);
        const bytes = pair.built.chunk(index);
        @memcpy(chunk[0..bytes.len], bytes);
        if (i == 5) chunk[0] ^= 1;
        try pair.read.put(index, chunk[0..bytes.len], null);
    }
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    var out: [3 * unit]u8 = undefined;
    try pair.expectSame(&body, &out);
}

test "put refuses what is not a chunk of the group" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    var body: [2 * unit + 5]u8 = undefined;
    support.fillNoise(&body);
    try pair.build(&body);
    const d = pair.built.descriptor;
    try pair.read.beginDecode(&d);
    const first = pair.built.chunk(0);
    try testing.expectError(error.BadIndex, pair.read.put(d.count, first, null));
    try testing.expectError(error.BadIndex, pair.read.put(std.math.maxInt(u32), first, null));
    try testing.expectError(error.BadLength, pair.read.put(0, first[0 .. first.len - 1], null));
    try testing.expectError(error.BadLength, pair.read.put(0, &.{}, null));
    // The last data chunk is short, and no other.
    const last = pair.built.chunk(d.k() - 1);
    try testing.expect(last.len < first.len);
    try testing.expectError(error.BadLength, pair.read.put(d.k() - 1, first, null));
    try testing.expectError(error.BadLength, pair.read.put(1, last, null));
    try pair.read.put(0, first, null);
    try testing.expectError(error.Duplicate, pair.read.put(0, first, null));
    // What was refused left the group as it was.
    for (1..d.k()) |i| try pair.read.put(@intCast(i), pair.built.chunk(@intCast(i)), null);
    try testing.expectEqual(segment.Step.complete, pair.read.run());
}

test "a pad that is not zero fails level 2 whichever chunks are decoded from" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    const body = try gpa.alloc(u8, 4 * unit + 1234);
    defer gpa.free(body);
    support.fillNoise(body);
    try pair.build(body);
    const d = pair.built.descriptor;
    const k: usize = d.k();
    const size: usize = d.segment_size;
    const total: usize = @intCast(d.total_length);
    try testing.expect(total < k * size);

    // A builder that pads the last data chunk with other than zeros before
    // it codes: the parity of that, and a tree over the chunks as sent.
    const data = try gpa.alloc(u8, k * size);
    defer gpa.free(data);
    const parity = try gpa.alloc(u8, k * size);
    defer gpa.free(parity);
    for (0..k) |i| {
        const bytes = pair.built.chunk(@intCast(i));
        @memcpy(data[i * size ..][0..bytes.len], bytes);
    }
    @memset(data[total..], 0xab);
    const plan = try gpa.create(reed_solomon.Plan);
    defer gpa.destroy(plan);
    const job = try gpa.create(reed_solomon.Combine);
    defer gpa.destroy(job);
    var held: [8]u8 = undefined;
    var targets: [8]u8 = undefined;
    var srcs: [8][]const u8 = undefined;
    var dsts: [8][]u8 = undefined;
    for (0..k) |i| {
        held[i] = @intCast(i);
        targets[i] = @intCast(k + i);
        srcs[i] = data[i * size ..][0..size];
        dsts[i] = parity[i * size ..][0..size];
    }
    plan.set(held[0..k], targets[0..k]);
    job.reset();
    try testing.expect(job.step(plan, srcs[0..k], dsts[0..k], size, 1 << 20));
    var leaves: [16]Bytes32 = undefined;
    for (0..k) |i| leaves[i] = merkle.leafHash(pair.built.chunk(@intCast(i)));
    for (0..k) |i| leaves[k + i] = merkle.leafHash(dsts[i]);
    var tree = try merkle.Tree.init(gpa);
    defer tree.deinit(gpa);
    tree.build(leaves[0 .. 2 * k]);
    var forged = d;
    forged.root = tree.root();
    try testing.expect(forged.isValid());

    const bases = [_][]const u32{
        &.{ 0, 1, 2, 3, 4 },
        &.{ 4, 5, 6, 7, 8 },
        &.{ 0, 1, 2, 3, 5 },
        &.{ 5, 6, 7, 8, 9 },
        &.{ 0, 1, 2, 3, 4, 5, 6, 7, 8, 9 },
    };
    try testing.expectEqual(@as(usize, 5), k);
    for (bases) |basis| {
        try pair.read.beginDecode(&forged);
        for (basis) |index| {
            const bytes = if (index < k) pair.built.chunk(index) else dsts[index - k];
            try pair.read.put(index, bytes, &leaves[index]);
        }
        try testing.expectEqual(segment.Step.inconsistent, pair.read.run());
    }
}

test "a body past the coded size goes plain, cut at the unit" {
    const limits: segment.Limits = .{ .data_bytes = 152 * unit, .parity_bytes = 0 };
    var pair = try Pair.init(limits);
    defer pair.deinit();
    const len = (segment.max_chunks / 2 + 1) * unit + 5;
    const body = try gpa.alloc(u8, len);
    defer gpa.free(body);
    const out = try gpa.alloc(u8, len);
    defer gpa.free(out);
    for (body, 0..) |*byte, i| byte.* = @intCast(i % 253);

    try pair.build(body);
    const d = pair.built.descriptor;
    try testing.expectEqual(@as(u8, 1), d.version);
    try testing.expectEqual(@as(u8, 1), d.encoding);
    try testing.expectEqual(@as(u32, unit), d.segment_size);
    try testing.expectEqual(d.k(), d.count);
    try testing.expect(d.count > 1);

    var order: [segment.max_plain_chunks]u32 = undefined;
    const all = sequence(order[0..d.count], 0);
    std.mem.reverse(u32, order[0..d.count]);
    try pair.give(all, false);
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    try pair.expectSame(body, out);
    // A plain group has no chunk to spare.
    try pair.give(all[1..], true);
    try testing.expectEqual(segment.Step.too_few, pair.read.run());

    // The same bytes with a compressor of literals: one chunk a unit.
    const literal = try gpa.alloc(u8, support.literalLen(len));
    defer gpa.free(literal);
    const literal_len = support.literalCompress(body, literal);
    try pair.built.beginEncodeSegmented(literal[0..literal_len], len, segment.encoding_snappy);
    try testing.expectEqual(segment.Step.complete, pair.built.run());
    try testing.expectEqual(@as(u32, 130), pair.built.descriptor.count);
    try pair.give(sequence(order[0..130], 0), true);
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    try pair.expectSame(body, out);
}

test "a body whose compression has more chunks than a group holds goes as it is" {
    var pair = try Pair.init(.{ .parity_bytes = 0 });
    defer pair.deinit();
    const body = try gpa.alloc(u8, segment.max_plain_body);
    defer gpa.free(body);
    const out = try gpa.alloc(u8, segment.max_plain_body);
    defer gpa.free(out);
    support.fillNoise(body);

    try pair.build(body);
    const d = pair.built.descriptor;
    try testing.expectEqual(@as(u8, 1), d.version);
    try testing.expectEqual(@as(u8, 0), d.encoding);
    try testing.expectEqual(segment.max_plain_chunks, d.count);
    try testing.expectEqual(@as(u64, body.len), d.total_length);
    var order: [segment.max_plain_chunks]u32 = undefined;
    try pair.give(sequence(&order, 0), true);
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    try testing.expectEqual(@as(?usize, body.len), pair.read.bodyInto(out));
    try testing.expect(std.mem.eql(u8, body, out));

    try testing.expectError(error.TooLong, pair.built.beginEncode(out.ptr[0 .. body.len + 1]));
}

test "what does not fit the limits is refused, and what is no body" {
    var group = try Group.init(gpa, .{ .data_bytes = 4 * unit, .parity_bytes = 2 * unit });
    defer group.deinit(gpa);
    var body: [4 * unit]u8 = undefined;
    support.fillNoise(&body);

    try testing.expectError(error.Empty, group.beginEncode(&.{}));
    try testing.expectError(error.Empty, group.beginEncodeSegmented(&.{}, 5, 1));
    try testing.expectError(error.Empty, group.beginEncodeSegmented(&body, 0, 1));
    try testing.expectError(error.OverCapacity, group.beginEncode(&body));
    try testing.expectError(error.OverCapacity, group.beginEncodeSegmented(body[0 .. 3 * unit], 3 * unit, 1));
    try group.beginEncode(body[0 .. 2 * unit - 100]);
    try testing.expectEqual(segment.Step.complete, group.run());
    // Bytes that cut to no valid group: fewer of them than the body has
    // chunks.
    try testing.expectError(error.Unsegmentable, group.beginEncodeSegmented(body[0..1], 2 * unit, 1));
    try testing.expectError(error.Unsegmentable, group.beginEncodeSegmented(body[0..3], 4 * unit, 1));

    const fits: Descriptor = .{ .version = 2, .encoding = 1, .count = 4, .segment_size = unit, .total_length = 2 * unit };
    try group.beginDecode(&fits);
    const wide: Descriptor = .{ .version = 2, .encoding = 1, .count = 6, .segment_size = unit, .total_length = 3 * unit };
    try testing.expectError(error.OverCapacity, group.beginDecode(&wide));
    const plain: Descriptor = .{ .version = 1, .encoding = 0, .count = 5, .segment_size = unit, .total_length = 5 * unit };
    try testing.expectError(error.OverCapacity, group.beginDecode(&plain));
    const invalid: Descriptor = .{ .version = 2, .encoding = 1, .count = 5, .segment_size = unit, .total_length = 2 * unit };
    try testing.expectError(error.InvalidDescriptor, group.beginDecode(&invalid));
}

test "a group whose bytes are no block has no body" {
    var pair = try Pair.init(small);
    defer pair.deinit();
    var bytes: [3000]u8 = undefined;
    support.fillNoise(&bytes);
    // A length of 2^31 and no more: the group is a group, its body is not.
    bytes[0..5].* = .{ 0x80, 0x80, 0x80, 0x80, 0x08 };
    try pair.built.beginEncodeSegmented(&bytes, 3000, segment.encoding_snappy);
    try testing.expectEqual(segment.Step.complete, pair.built.run());
    var order: [2]u32 = undefined;
    try pair.give(sequence(order[0..1], 1), true);
    try testing.expectEqual(segment.Step.complete, pair.read.run());
    var out: [8000]u8 = undefined;
    try testing.expectEqual(@as(?usize, null), pair.read.bodyLen());
    try testing.expectEqual(@as(?usize, null), pair.read.bodyInto(&out));

    // A length the bytes do not bear out, and a body longer than its room.
    bytes[0..2].* = .{ 0xa0, 0x1f };
    try pair.built.beginEncodeSegmented(&bytes, 3000, segment.encoding_snappy);
    try testing.expectEqual(segment.Step.complete, pair.built.run());
    try testing.expectEqual(@as(?usize, 4000), pair.built.bodyLen());
    try testing.expectEqual(@as(?usize, null), pair.built.bodyInto(&out));
    var body: [3000]u8 = undefined;
    support.fillLinear(&body);
    try pair.build(&body);
    try testing.expectEqual(@as(?usize, null), pair.built.bodyInto(out[0..2999]));
    try testing.expectEqual(@as(?usize, 3000), pair.built.bodyInto(out[0..3000]));
}

test "init gives back what it took when it fails part way" {
    const Make = struct {
        fn run(allocator: std.mem.Allocator) !void {
            var group = try Group.init(allocator, .{ .data_bytes = 1024, .parity_bytes = 1024 });
            group.deinit(allocator);
        }
    };
    try testing.checkAllAllocationFailures(gpa, Make.run, .{});
}

test "a raw group longer than the longest body has no body" {
    var group = try Group.init(gpa, .{ .parity_bytes = 0 });
    defer group.deinit(gpa);
    var tree = try merkle.Tree.init(gpa);
    defer tree.deinit(gpa);
    const size = segment.max_segment_size;
    const count: u32 = segment.max_plain_body / size + 1;
    const zeros = try gpa.alloc(u8, size);
    defer gpa.free(zeros);
    @memset(zeros, 0);
    const leaves = try gpa.alloc(Bytes32, count);
    defer gpa.free(leaves);
    @memset(leaves, merkle.leafHash(zeros));
    tree.build(leaves);
    const out = try gpa.alloc(u8, @as(usize, count) * size);
    defer gpa.free(out);

    {
        const over: Descriptor = .{ .version = 1, .encoding = segment.encoding_raw, .count = count, .segment_size = size, .total_length = @as(u64, count) * size, .root = tree.root() };
        try testing.expect(over.isValid());
        try testing.expect(over.total_length > segment.max_plain_body);
        try group.beginDecode(&over);
        for (0..count) |index| try group.put(@intCast(index), zeros, &leaves[index]);
        try testing.expectEqual(segment.Step.complete, group.run());
        try testing.expectEqual(@as(?usize, null), group.bodyLen());
        try testing.expectEqual(@as(?usize, null), group.bodyInto(out));
    }

    @memset(leaves[0 .. count - 1], merkle.leafHash(zeros));
    tree.build(leaves[0 .. count - 1]);
    const most: Descriptor = .{ .version = 1, .encoding = segment.encoding_raw, .count = count - 1, .segment_size = size, .total_length = segment.max_plain_body, .root = tree.root() };
    try group.beginDecode(&most);
    for (0..count - 1) |index| try group.put(@intCast(index), zeros, &leaves[index]);
    try testing.expectEqual(segment.Step.complete, group.run());
    try testing.expectEqual(@as(?usize, segment.max_plain_body), group.bodyLen());
    try testing.expectEqual(@as(?usize, segment.max_plain_body), group.bodyInto(out));
}

test "the profile run departs from the specification's in the encoding a version takes and in the chunks of a plain group, and in nothing else" {
    try testing.expect(!profile.interop.encoding_by_version and profile.spec.encoding_by_version);
    try testing.expectEqual(@as(u32, 1024), profile.interop.max_plain_chunks);
    try testing.expectEqual(@as(u32, 8192), profile.spec.max_plain_chunks);
    try testing.expectEqual(@as(usize, 16 * 1024 * 1024), profile.max_body);
    try testing.expectEqual(profile.max_body, segment.max_plain_body);
    try testing.expectEqual(profile.interop.max_plain_chunks, segment.max_plain_chunks);

    var both: usize = 0;
    var ours: usize = 0;
    var theirs: usize = 0;
    for ([_]u8{ 0, 1, 2, 3 }) |version| {
        for ([_]u8{ 0, 1, 2 }) |encoding| {
            for ([_]u32{ 1, 2, 256, 257, 258, 1024, 1025, 1026, 8192, 8193 }) |count| {
                for ([_]u32{ 1, 2 }) |per| {
                    const d: Descriptor = .{ .version = version, .encoding = encoding, .count = count, .segment_size = 7, .total_length = 7 * @as(u64, count / per) };
                    const here = d.isValid();
                    const there = d.conforms(&profile.spec);
                    try testing.expectEqual(here, d.conforms(&profile.interop));
                    const paired = (version == 2 and encoding == 1) or (version == 1 and encoding == 0);
                    const wide = version == 1 and count > 1024;
                    if (here and there) {
                        try testing.expect(paired and !wide);
                        both += 1;
                    } else if (here) {
                        try testing.expect(!paired and !wide);
                        ours += 1;
                    } else if (there) {
                        try testing.expect(paired and wide and count <= 8192);
                        theirs += 1;
                    }
                }
            }
        }
    }
    try testing.expect(both > 0 and ours > 0 and theirs > 0);
}
