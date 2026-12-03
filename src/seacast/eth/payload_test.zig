const std = @import("std");
const testing = std.testing;
const Sha256 = std.crypto.hash.sha2.Sha256;

const merkle = @import("../codec/merkle.zig");
const segment = @import("../codec/segment.zig");
const Descriptor = segment.Descriptor;
const Group = segment.Group;
const support = @import("../codec/test_support.zig");
const host = @import("../host.zig");
const types = @import("../types.zig");
const Bytes32 = types.Bytes32;
const ChunkId = types.ChunkId;
const GroupId = types.GroupId;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;
const payload = @import("payload.zig");
const Context = payload.Context;

const gpa = testing.allocator;
const unit = segment.unit;

pub const topic = "/eth2/cc2c5cdb/execution_payload_segment/ssz_snappy";
pub const fork_digest = [4]u8{ 0xcc, 0x2c, 0x5c, 0xdb };

/// A chain of a few installed blocks, and slots that are live up to
/// `last_live`.
pub const TestChain = struct {
    blocks: [4]Block = undefined,
    installed: usize = 0,
    last_live: u64 = 1 << 32,

    const Block = struct {
        root: Bytes32,
        slot: u64,
        group_id: ?Bytes32,
    };

    pub fn install(self: *TestChain, root: Bytes32, slot: u64, group_id: ?Bytes32) void {
        self.blocks[self.installed] = .{ .root = root, .slot = slot, .group_id = group_id };
        self.installed += 1;
    }

    pub fn commitment(self: *const TestChain, root: *const Bytes32) payload.Commitment {
        for (self.blocks[0..self.installed]) |*block| {
            if (!std.mem.eql(u8, &block.root, root)) continue;
            const group_id = block.group_id orelse return .none;
            return .{ .committed = .{ .slot = block.slot, .group_id = group_id } };
        }
        return .unknown;
    }

    pub fn commits(self: *const TestChain, key: *const Bytes32) bool {
        for (self.blocks[0..self.installed]) |*block| {
            const group_id = block.group_id orelse continue;
            if (std.mem.eql(u8, &payload.groupKey(&group_id, block.slot), key)) return true;
        }
        return false;
    }

    pub fn deadline(self: *const TestChain, slot: u64) ?Timestamp {
        if (slot > self.last_live) return null;
        return (slot +| 3) *| (12 * types.ns_per_s);
    }

    pub fn nodeId(_: *const TestChain, peer: PeerId) NodeId {
        var id: NodeId = @splat(0x4e);
        std.mem.writeInt(u64, id[0..8], peer, .little);
        return id;
    }
};

pub const Buffer = []const u8;
pub const Codec = payload.Codec(Buffer, TestChain);

/// The three parts of the payload's catalog over one chain.
pub const Parts = struct {
    codec: Codec,
    domain: payload.Domain(TestChain),
    policy: payload.Policy(TestChain),

    pub const Catalog = host.Catalog(Codec, payload.Domain(TestChain), payload.Policy(TestChain));

    pub fn init(chain: *const TestChain, topic_name: []const u8, digest: types.ForkDigest) Parts {
        return .{ .codec = .init(chain, topic_name), .domain = .{ .chain = chain }, .policy = .init(chain, digest) };
    }

    pub fn catalog(self: *Parts) Catalog {
        return .{ .codec = &self.codec, .domain = &self.domain, .policy = &self.policy };
    }
};
pub const Chunk = Codec.Chunk;

/// Every frame of a complete group, end to end in one allocation.
pub const Frames = struct {
    bytes: []u8,
    chunks: []Chunk,

    pub fn init(codec: *const Codec, named: *const Context, group: *const Group) !Frames {
        var total: usize = 0;
        for (0..group.n) |i| total += payload.frameLen(group, @intCast(i));
        const bytes = try gpa.alloc(u8, total);
        errdefer gpa.free(bytes);
        const chunks = try gpa.alloc(Chunk, group.n);
        var at: usize = 0;
        for (chunks, 0..) |*chunk, i| {
            const index: u32 = @intCast(i);
            const out = bytes[at..][0..payload.frameLen(group, index)];
            chunk.* = codec.writeFrame(named, group, index, out, out);
            at += out.len;
        }
        return .{ .bytes = bytes, .chunks = chunks };
    }

    pub fn deinit(self: *Frames) void {
        gpa.free(self.chunks);
        gpa.free(self.bytes);
    }
};

fn digestOf(parts: []const []const u8) Bytes32 {
    var hasher = Sha256.init(.{});
    for (parts) |part| hasher.update(part);
    var digest: Bytes32 = undefined;
    hasher.final(&digest);
    return digest;
}

fn expectHex(expected: []const u8, actual: []const u8) !void {
    if (expected.len != 2 * actual.len) return error.TestExpectedEqual;
    var byte: [1]u8 = undefined;
    for (actual, 0..) |got, i| {
        _ = try std.fmt.hexToBytes(&byte, expected[2 * i ..][0..2]);
        if (byte[0] != got) {
            std.debug.print("at byte {d}: expected {x}, found {x}\n", .{ i, byte[0], got });
            return error.TestExpectedEqual;
        }
    }
}

fn contextOf(slot: u64, root: u8) Context {
    return .{ .slot = slot, .beacon_block_root = @splat(root) };
}

/// A coded group of `len` compressible bytes named at slot 77, its frames,
/// and a chain that has its block installed.
const Fixture = struct {
    chain: *TestChain,
    parts: Parts,
    group: Group,
    frames: Frames,
    named: Context,

    fn init(len: usize) !Fixture {
        const chain = try gpa.create(TestChain);
        errdefer gpa.destroy(chain);
        chain.* = .{};
        var group = try Group.init(gpa, .{ .data_bytes = 12 * unit, .parity_bytes = 12 * unit });
        errdefer group.deinit(gpa);
        const body = try gpa.alloc(u8, len);
        defer gpa.free(body);
        support.fillLinear(body);
        try group.beginEncode(body);
        try testing.expectEqual(segment.Step.complete, group.run());
        const named = contextOf(77, 9);
        chain.install(named.beacon_block_root, named.slot, segment.groupId(&group.descriptor));
        const parts: Parts = .init(chain, topic, fork_digest);
        const frames = try Frames.init(&parts.codec, &named, &group);
        return .{ .chain = chain, .parts = parts, .group = group, .frames = frames, .named = named };
    }

    fn deinit(self: *Fixture) void {
        self.frames.deinit();
        self.group.deinit(gpa);
        gpa.destroy(self.chain);
    }

    fn level1(self: *Fixture, chunk: *const Chunk) bool {
        return self.parts.codec.check(chunk) == .accept and self.parts.codec.verify(chunk) == .accept;
    }
};

test "the wire's lengths" {
    try testing.expectEqual(@as(usize, 51), segment.descriptor_bytes);
    try testing.expectEqual(@as(usize, 40), payload.context_bytes);
    try testing.expectEqual(@as(usize, 135), payload.chunk_fixed);
    try testing.expectEqual(@as(usize, 33_351), payload.max_frame_bytes);
    try testing.expectEqual(@as(usize, 56), payload.message_id_bytes);
}

test "a frame is the SSZ of Chunk, field by field, and its id the group's key, its index and its content id" {
    var fixture = try Fixture.init(100_000);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    const d = fixture.group.descriptor;
    const chunk = &fixture.frames.chunks[3];
    const frame = chunk.frame;

    try testing.expectEqualSlices(u8, &std.mem.toBytes(std.mem.nativeToLittle(u64, 77)), frame[0..8]);
    try testing.expectEqualSlices(u8, &@as(Bytes32, @splat(9)), frame[8..40]);
    try testing.expectEqualSlices(u8, &chunk.group.key, frame[40..72]);
    try testing.expectEqualSlices(u8, &d.serialize(), frame[72..123]);
    try testing.expectEqualSlices(u8, &.{ 3, 0, 0, 0 }, frame[123..127]);
    try testing.expectEqualSlices(u8, &.{ 135, 0, 0, 0 }, frame[127..131]);
    try testing.expectEqual(135 + 32 * d.proofLen(), std.mem.readInt(u32, frame[131..135], .little));
    try testing.expectEqual(135 + 32 * d.proofLen() + d.segmentLength(3), frame.len);
    try testing.expectEqual(payload.frameLen(&fixture.group, 3), frame.len);

    // `group_key = sha256(0x03 || group_id || uint64_le(slot))`, and the
    // group id `sha256(0x02 || descriptor)`.
    const group_id = digestOf(&.{ "\x02", &d.serialize() });
    const key = digestOf(&.{ "\x03", &group_id, frame[0..8] });
    try testing.expect(chunk.group.eql(&GroupId.init(payload.payload_type, key, 0)));
    try testing.expectEqualSlices(u8, &key, &payload.groupKey(&group_id, 77));

    // The content id is the Altair message id of the frame on the topic.
    var topic_len: [8]u8 = undefined;
    std.mem.writeInt(u64, &topic_len, topic.len, .little);
    const content = digestOf(&.{ &.{ 1, 0, 0, 0 }, &topic_len, topic, frame });
    try testing.expectEqual(@as(u8, payload.payload_type), chunk.cached_id[0]);
    try testing.expectEqualSlices(u8, &key, chunk.cached_id[1..33]);
    try testing.expectEqualSlices(u8, &.{ 0, 0, 3, 0, 0, 0 }, chunk.cached_id[33..39]);
    try testing.expectEqualSlices(u8, content[0..20], chunk.cached_id[39..]);
    try testing.expectEqualSlices(u8, content[0..20], &codec.contentId(frame));
    try testing.expect(GroupId.ofChunkId(&chunk.cached_id).eql(&chunk.group));

    const message_id = payload.messageId(&chunk.cached_id);
    try testing.expectEqualSlices(u8, &key, message_id[0..32]);
    try testing.expectEqualSlices(u8, &.{ 3, 0, 0, 0 }, message_id[32..36]);
    try testing.expectEqualSlices(u8, content[0..20], message_id[36..]);
    try testing.expectEqualSlices(u8, &chunk.cached_id, &payload.chunkIdOf(&message_id).?);
    try testing.expect(payload.chunkIdOf(message_id[0..55]) == null);
    try testing.expect(payload.chunkIdOf(&(message_id ++ [1]u8{0})) == null);

    // The leaf digest is under 0x00.
    const parts = payload.split(frame).?;
    try testing.expectEqualSlices(u8, &digestOf(&.{ "\x00", parts.data }), &chunk.memo);

    // What the node asks of the codec.
    try testing.expect(codec.check(chunk) == .accept);
    try testing.expectEqual(types.ValidationResult.accept, codec.verify(chunk));
    try testing.expectEqual(types.ValidationResult.accept, codec.checkProof(chunk));
    codec.proofs_deferred = true;
    try testing.expectEqual(types.ValidationResult.pending, codec.checkProof(chunk));
    try testing.expectEqualDeep(@as(?types.Shape, .{ .n = d.count, .k = d.k() }), codec.shape(chunk));
    try testing.expectEqualSlices(u8, &group_id, &codec.headerId(chunk));
    try testing.expectEqualSlices(u8, frame[0..40], codec.context(chunk));
    try testing.expectEqual(frame.len, codec.wireSize(chunk, false));
    var sent = chunk.*;
    sent.wire_len = 1234;
    try testing.expectEqual(@as(usize, 1234), codec.wireSize(&sent, true));

    // A reader's chunk is the publisher's: the id is local (rule R6).
    const read = codec.read(frame, 0).?;
    try testing.expectEqualDeep(chunk.*, read);
}

test "the blueprint's groups, byte for byte" {
    const vectors = @embedFile("testdata/rust_vectors.txt");
    var chain: TestChain = .{};
    const parts: Parts = .init(&chain, topic, fork_digest);
    const codec = &parts.codec;
    var built = try Group.init(gpa, .{});
    defer built.deinit(gpa);
    var read = try Group.init(gpa, .{});
    defer read.deinit(gpa);
    const body = try gpa.alloc(u8, segment.max_plain_body);
    defer gpa.free(body);
    const out = try gpa.alloc(u8, segment.max_plain_body);
    defer gpa.free(out);
    const compressed = try gpa.alloc(u8, support.literalLen(segment.max_plain_body));
    defer gpa.free(compressed);
    const scratch = try gpa.alloc(u8, payload.max_frame_bytes);
    defer gpa.free(scratch);

    const Case = struct {
        generator: u8 = 0,
        len: usize = 0,
        literal: bool = false,
        named: Context = undefined,
        n: u32 = 0,
        k: u32 = 0,
        body: []const u8 = "",
        desc: []const u8 = "",
        gid: []const u8 = "",
        key: []const u8 = "",
        frames: []const u8 = "",
        ids: []const u8 = "",
        mids: []const u8 = "",
        first: []const u8 = "",
        last: []const u8 = "",
        proof0: []const u8 = "",
        id0: []const u8 = "",
        given: [16][]const u8 = undefined,
        given_len: usize = 0,
    };
    var case: Case = .{};
    var cases: usize = 0;
    var lines = std.mem.tokenizeScalar(u8, vectors, '\n');
    while (lines.next()) |line| {
        var words = std.mem.tokenizeScalar(u8, line, ' ');
        const word = words.next().?;
        if (std.mem.eql(u8, word, "case")) {
            case = .{};
            _ = words.next().?;
            var slot: u64 = 0;
            while (words.next()) |pair| {
                const eq = std.mem.indexOfScalar(u8, pair, '=').?;
                const name = pair[0..eq];
                const value = pair[eq + 1 ..];
                if (std.mem.eql(u8, name, "gen")) case.generator = value[0];
                if (std.mem.eql(u8, name, "len")) case.len = try std.fmt.parseInt(usize, value, 10);
                if (std.mem.eql(u8, name, "comp")) case.literal = std.mem.eql(u8, value, "lit");
                if (std.mem.eql(u8, name, "slot")) slot = try std.fmt.parseInt(u64, value, 10);
                if (std.mem.eql(u8, name, "root")) case.named = contextOf(slot, try std.fmt.parseInt(u8, value, 16));
                if (std.mem.eql(u8, name, "n")) case.n = try std.fmt.parseInt(u32, value, 10);
                if (std.mem.eql(u8, name, "k")) case.k = try std.fmt.parseInt(u32, value, 10);
            }
            continue;
        }
        if (std.mem.eql(u8, word, "frame")) {
            case.given[case.given_len] = words.next().?;
            case.given_len += 1;
            continue;
        }
        if (!std.mem.eql(u8, word, "end")) {
            inline for (.{ "body", "desc", "gid", "key", "frames", "ids", "mids", "first", "last", "proof0", "id0" }) |field| {
                if (std.mem.eql(u8, word, field)) @field(case, field) = words.next().?;
            }
            continue;
        }
        cases += 1;

        const bytes = body[0..case.len];
        switch (case.generator) {
            'a' => support.fillLinear(bytes),
            'n' => support.fillNoise(bytes),
            else => unreachable,
        }
        try expectHex(case.body, &digestOf(&.{bytes}));

        if (case.literal) {
            // The segmented bytes are the same here and there: the code,
            // the tree, the descriptor and every frame follow from them.
            const literal_len = support.literalCompress(bytes, compressed);
            built.beginEncodeSegmented(compressed[0..literal_len], case.len, segment.encoding_snappy) catch |err| switch (err) {
                error.Unsegmentable => try built.beginEncodeSegmented(bytes, case.len, segment.encoding_raw),
                else => return err,
            };
        } else {
            // The blueprint's own compressor made these bytes: they are
            // taken from its data chunks.
            try testing.expectEqual(@as(usize, case.n), case.given_len);
            var total: usize = 0;
            var first: ?payload.Frame = null;
            for (case.given[0..case.k]) |hex| {
                const frame = try std.fmt.hexToBytes(scratch, hex);
                const split = payload.split(frame).?;
                @memcpy(compressed[total..][0..split.data.len], split.data);
                total += split.data.len;
                if (first == null) first = split;
            }
            try testing.expectEqual(first.?.descriptor.total_length, total);
            try built.beginEncodeSegmented(compressed[0..total], case.len, first.?.descriptor.encoding);
        }
        try testing.expectEqual(segment.Step.complete, built.run());

        const d = built.descriptor;
        try testing.expectEqual(case.n, d.count);
        try testing.expectEqual(case.k, d.k());
        try expectHex(case.desc, &d.serialize());
        const group_id = segment.groupId(&d);
        try expectHex(case.gid, &group_id);
        const key = payload.groupKey(&group_id, case.named.slot);
        try expectHex(case.key, &key);

        var frames = try Frames.init(codec, &case.named, &built);
        defer frames.deinit();
        var ids = Sha256.init(.{});
        var mids = Sha256.init(.{});
        for (frames.chunks, 0..) |*chunk, i| {
            ids.update(&chunk.cached_id);
            mids.update(&payload.messageId(&chunk.cached_id));
            try testing.expect(chunk.group.eql(&payload.topicGroup(key)));
            try testing.expect(codec.check(chunk) != .reject);
            try testing.expectEqual(types.ValidationResult.accept, codec.verify(chunk));
            if (!case.literal) try expectHex(case.given[i], chunk.frame);
        }
        var digest: Bytes32 = undefined;
        try expectHex(case.frames, &digestOf(&.{frames.bytes}));
        ids.final(&digest);
        try expectHex(case.ids, &digest);
        mids.final(&digest);
        try expectHex(case.mids, &digest);
        try expectHex(case.first, &digestOf(&.{frames.chunks[0].frame}));
        try expectHex(case.last, &digestOf(&.{frames.chunks[case.n - 1].frame}));
        try expectHex(case.id0, &frames.chunks[0].cached_id);
        try expectHex(case.proof0, std.mem.sliceAsBytes(payload.split(frames.chunks[0].frame).?.proof));

        // Read back from the last K frames, the parity alone where the
        // group is coded: the body, and every other frame as it was sent.
        var held: [segment.max_plain_chunks]Chunk = undefined;
        for (frames.chunks[case.n - case.k ..], 0..) |*chunk, i| {
            held[i] = codec.read(chunk.frame, 0).?;
            try testing.expectEqualSlices(u8, &chunk.cached_id, &held[i].cached_id);
        }
        try codec.beginDecode(&read, held[0..case.k]);
        try testing.expectEqual(segment.Step.complete, read.run());
        try testing.expectEqual(@as(?usize, case.len), read.bodyInto(out));
        try testing.expect(std.mem.eql(u8, bytes, out[0..case.len]));
        for (0..case.n - case.k) |i| {
            const index: u32 = @intCast(i);
            try testing.expect(!read.wasGiven(index));
            const rebuilt = scratch[0..payload.frameLen(&read, index)];
            const written = codec.writeFrame(&case.named, &read, index, rebuilt, rebuilt);
            try testing.expect(std.mem.eql(u8, frames.chunks[i].frame, rebuilt));
            try testing.expectEqualSlices(u8, &frames.chunks[i].cached_id, &written.cached_id);
            try testing.expectEqualSlices(u8, &frames.chunks[i].memo, &written.memo);
        }
    }
    try testing.expectEqual(@as(usize, 10), cases);
}

/// Groups built by Prysm (`seacast-devnet` at 958496b95c, `container/segments`
/// and `p2p.MsgID`), as the blueprint's tests carry them: the topic, the
/// group id, and a line a segment, its message id and its SSZ. The body is
/// 40000 bytes, `body[i] = (i / 7) mod 251`, snappy compressed by Prysm;
/// every chunk names slot 9 and the block root `0xb1` x 32.
fn expectPrysmGroup(file: []const u8, version: u8, n: u32, k: u32) !void {
    var chain: TestChain = .{};
    var lines = std.mem.tokenizeScalar(u8, file, '\n');
    const topic_line = lines.next().?;
    try testing.expect(std.mem.startsWith(u8, topic_line, "topic "));
    const parts: Parts = .init(&chain, topic_line["topic ".len..], fork_digest);
    const codec = &parts.codec;
    var group_id: Bytes32 = undefined;
    _ = try std.fmt.hexToBytes(&group_id, lines.next().?["gid ".len..]);
    const named = contextOf(9, 0xb1);
    const key = payload.groupKey(&group_id, named.slot);
    chain.install(named.beacon_block_root, named.slot, group_id);

    const store = try gpa.alloc(u8, 8 * payload.max_frame_bytes);
    defer gpa.free(store);
    var chunks: [8]Chunk = undefined;
    var count: u32 = 0;
    var at: usize = 0;
    while (lines.next()) |line| : (count += 1) {
        var words = std.mem.tokenizeScalar(u8, line, ' ');
        try testing.expectEqualStrings("seg", words.next().?);
        var message_id: payload.MessageId = undefined;
        _ = try std.fmt.hexToBytes(&message_id, words.next().?);
        const frame = try std.fmt.hexToBytes(store[at..], words.next().?);
        at += frame.len;

        const chunk = codec.read(frame, 0).?;
        const split = payload.split(frame).?;
        const d = split.descriptor;
        try testing.expectEqual(version, d.version);
        try testing.expectEqual(@as(u8, 1), d.encoding);
        try testing.expectEqual(n, d.count);
        try testing.expectEqual(k, d.k());
        try testing.expectEqualDeep(named, split.context);
        try testing.expectEqualSlices(u8, &key, &split.key);
        try testing.expect(chunk.group.eql(&payload.topicGroup(key)));
        try testing.expectEqual(count, chunk.index);
        try testing.expectEqualSlices(u8, &message_id, &payload.messageId(&chunk.cached_id));
        try testing.expectEqualSlices(u8, &group_id, &codec.headerId(&chunk));
        try testing.expect(codec.check(&chunk) == .accept);
        try testing.expectEqual(types.ValidationResult.accept, codec.verify(&chunk));
        var domain = parts.domain;
        try testing.expectEqual(types.ValidationResult.accept, domain.authenticate(&chunk.group, &codec.headerId(&chunk), codec.context(&chunk)));
        chunks[count] = chunk;
    }
    try testing.expectEqual(n, count);

    // From the last K, the parity alone where coded: Prysm's body, and
    // Prysm's frames byte for byte.
    var group = try Group.init(gpa, .{ .data_bytes = 4 * unit, .parity_bytes = 4 * unit });
    defer group.deinit(gpa);
    try codec.beginDecode(&group, chunks[n - k .. n]);
    try testing.expectEqual(segment.Step.complete, group.run());
    var expected: [40_000]u8 = undefined;
    support.fillSteps(&expected);
    var body: [40_000]u8 = undefined;
    try testing.expectEqual(@as(?usize, expected.len), group.bodyInto(&body));
    try testing.expectEqualSlices(u8, &expected, &body);
    var rebuilt: [payload.max_frame_bytes]u8 = undefined;
    for (chunks[0..n], 0..) |*chunk, i| {
        const index: u32 = @intCast(i);
        const frame = rebuilt[0..payload.frameLen(&group, index)];
        const written = codec.writeFrame(&named, &group, index, frame, frame);
        try testing.expectEqualSlices(u8, chunk.frame, frame);
        try testing.expectEqualSlices(u8, &chunk.cached_id, &written.cached_id);
    }
}

test "a coded group built by Prysm" {
    try expectPrysmGroup(@embedFile("testdata/prysm_coded_segments.txt"), 2, 6, 3);
}

test "a plain group built by Prysm" {
    try expectPrysmGroup(@embedFile("testdata/prysm_plain_segments.txt"), 1, 3, 3);
}

/// A frame of the given parts, its proof and data of a pattern.
fn craft(out: []u8, named: Context, key: Bytes32, descriptor: Descriptor, index: u32, proof_len: usize, data_len: usize) []u8 {
    const data_at = payload.chunk_fixed + 32 * proof_len;
    const frame = out[0 .. data_at + data_len];
    for (frame, 0..) |*byte, i| byte.* = @truncate(i * 7);
    frame[0..40].* = named.toBytes();
    frame[40..72].* = key;
    frame[72..123].* = descriptor.serialize();
    std.mem.writeInt(u32, frame[123..127], index, .little);
    std.mem.writeInt(u32, frame[127..131], payload.chunk_fixed, .little);
    std.mem.writeInt(u32, frame[131..135], @intCast(data_at), .little);
    return frame;
}

test "split takes a frame apart by its two offsets, within the wire's bounds" {
    const bytes = try gpa.alloc(u8, payload.max_frame_bytes + 64);
    defer gpa.free(bytes);
    const named = contextOf(0x0807_0605_0403_0201, 0xb2);
    const key: Bytes32 = @splat(0x4b);
    const d: Descriptor = .{ .version = 2, .encoding = 1, .count = 8, .segment_size = 100, .total_length = 399, .root = @splat(0x33) };

    const frame = craft(bytes, named, key, d, 6, 3, 100);
    const parts = payload.split(frame).?;
    try testing.expectEqualDeep(named, parts.context);
    try testing.expectEqualSlices(u8, &key, &parts.key);
    try testing.expectEqualDeep(d, parts.descriptor);
    try testing.expectEqual(@as(u32, 6), parts.index);
    try testing.expectEqualSlices(u8, frame[135 .. 135 + 96], std.mem.sliceAsBytes(parts.proof));
    try testing.expectEqualSlices(u8, frame[135 + 96 ..], parts.data);

    // No proof and no data is a frame still; a byte less is none.
    const least = craft(bytes, named, key, d, 0, 0, 0);
    try testing.expectEqual(@as(usize, 135), least.len);
    try testing.expect(payload.split(least).?.data.len == 0 and payload.split(least).?.proof.len == 0);
    try testing.expect(payload.split(least[0..134]) == null);
    try testing.expect(payload.split(&.{}) == null);

    // The proof's and the data's bounds.
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 14, 10)) != null);
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 15, 10)) == null);
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 0, segment.max_segment_size)) != null);
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 0, segment.max_segment_size + 1)) == null);
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 14, segment.max_segment_size)) != null);
    try testing.expect(payload.split(craft(bytes, named, key, d, 0, 14, segment.max_segment_size + 1)) == null);

    // The offsets: the proof's is the fixed part's end, the data's is on
    // a whole digest from it and within the frame.
    const whole = craft(bytes, named, key, d, 0, 2, 50);
    for ([_]u32{ 0, 131, 134, 136, 167, std.math.maxInt(u32) }) |proof_at| {
        std.mem.writeInt(u32, whole[127..131], proof_at, .little);
        try testing.expect(payload.split(whole) == null);
    }
    std.mem.writeInt(u32, whole[127..131], 135, .little);
    try testing.expect(payload.split(whole) != null);
    for ([_]u32{ 0, 134, 136, 166, 168, 200, @intCast(whole.len + 1), 135 + 32 * 5, std.math.maxInt(u32) }) |data_at| {
        std.mem.writeInt(u32, whole[131..135], data_at, .little);
        try testing.expect(payload.split(whole) == null);
    }
    // The data may begin anywhere a digest ends, up to the frame's end.
    for ([_]u32{ 135, 167, 199, 231 }) |data_at| {
        std.mem.writeInt(u32, whole[131..135], data_at, .little);
        const cut = payload.split(whole[0..249]).?;
        try testing.expectEqual(@as(usize, (data_at - 135) / 32), cut.proof.len);
        try testing.expectEqual(@as(usize, 249 - data_at), cut.data.len);
    }
}

test "level 1 refuses a frame that is not its chunk's" {
    var fixture = try Fixture.init(100_000);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    const good = fixture.frames.chunks[1];
    var bytes: [payload.max_frame_bytes + 1]u8 = undefined;
    @memcpy(bytes[0..good.frame.len], good.frame);
    var chunk = good;
    chunk.frame = bytes[0..good.frame.len];
    try testing.expect(fixture.level1(&chunk));

    const Edit = struct {
        at: usize,
        by: u8,
        /// Whether the part of level 1 that reads no data still passes.
        head: bool = false,
    };
    const edits = [_]Edit{
        // Another slot is another key.
        .{ .at = 0, .by = 1 },
        .{ .at = 40, .by = 1 },
        .{ .at = 72, .by = 3 },
        .{ .at = 72 + 1, .by = 1 },
        .{ .at = 72 + 2, .by = 1 },
        .{ .at = 72 + 3, .by = 2 },
        .{ .at = 72 + 7, .by = 1 },
        .{ .at = 72 + 11, .by = 1 },
        .{ .at = 72 + 19, .by = 1 },
        .{ .at = 123, .by = 1 },
        .{ .at = 127, .by = 1 },
        .{ .at = 131, .by = 32 },
        // A proof step or a data byte changed passes the head, not the
        // proof.
        .{ .at = 135, .by = 1, .head = true },
        .{ .at = good.frame.len - 1, .by = 0x80, .head = true },
    };
    for (edits) |edit| {
        bytes[edit.at] ^= edit.by;
        try testing.expectEqual(edit.head, codec.check(&chunk) == .accept);
        // As a reader takes it: with its own id and its own leaf digest.
        if (codec.read(chunk.frame, 0)) |read| {
            try testing.expect(!std.mem.eql(u8, &read.cached_id, &good.cached_id));
            try testing.expectEqual(types.ValidationResult.reject, codec.verify(&read));
        } else {
            try testing.expectEqual(types.ValidationResult.reject, codec.verify(&chunk));
        }
        bytes[edit.at] ^= edit.by;
    }
    try testing.expect(fixture.level1(&chunk));

    // The chunk's own group and index are the frame's.
    var other = chunk;
    other.index = 2;
    try testing.expect(!fixture.level1(&other));
    other = chunk;
    other.group.index = 1;
    try testing.expect(!fixture.level1(&other));
    other = chunk;
    other.group.type_id = 1;
    try testing.expect(!fixture.level1(&other));
    other = chunk;
    other.group.key[5] ^= 1;
    try testing.expect(!fixture.level1(&other));
    // A byte more or fewer.
    other = chunk;
    other.frame = bytes[0 .. good.frame.len + 1];
    try testing.expect(!fixture.level1(&other));
    other.frame = bytes[0 .. good.frame.len - 1];
    try testing.expect(!fixture.level1(&other));
    other.frame = bytes[0..100];
    try testing.expect(!fixture.level1(&other));
    // A frame made to pass every check but one: the index just past the
    // count, a proof a digest too long, and a descriptor that is not valid
    // under the key it hashes to.
    const d = fixture.group.descriptor;
    const last = fixture.frames.chunks[d.count - 1].frame;
    @memcpy(bytes[0..last.len], last);
    std.mem.writeInt(u32, bytes[123..127], d.count, .little);
    const past = codec.read(bytes[0..last.len], 0).?;
    try testing.expectEqual(d.count, past.index);
    try testing.expect(codec.check(&past) == .reject);
    try testing.expectEqual(types.ValidationResult.reject, codec.verify(&past));

    const head_len = 135 + 32 * d.proofLen();
    @memcpy(bytes[0..head_len], good.frame[0..head_len]);
    @memset(bytes[head_len..][0..32], 0);
    @memcpy(bytes[head_len + 32 ..][0 .. good.frame.len - head_len], good.frame[head_len..]);
    std.mem.writeInt(u32, bytes[131..135], @intCast(head_len + 32), .little);
    const long = codec.read(bytes[0 .. good.frame.len + 32], 0).?;
    try testing.expectEqual(good.frame.len - head_len, payload.split(long.frame).?.data.len);
    try testing.expect(codec.check(&long) == .reject);
    try testing.expectEqual(types.ValidationResult.reject, codec.verify(&long));

    for ([_]struct { at: usize, value: u8 }{ .{ .at = 72 + 1, .value = 1 }, .{ .at = 72, .value = 3 }, .{ .at = 72 + 2, .value = 2 } }) |field| {
        @memcpy(bytes[0..good.frame.len], good.frame);
        bytes[field.at] = field.value;
        const forged = Descriptor.deserialize(bytes[72..123]);
        try testing.expect(!forged.isValid());
        bytes[40..72].* = payload.groupKey(&segment.groupId(&forged), 77);
        const invalid = codec.read(bytes[0..good.frame.len], 0).?;
        try testing.expect(codec.check(&invalid) == .reject);
        try testing.expectEqual(types.ValidationResult.reject, codec.verify(&invalid));
        try testing.expect(codec.shape(&invalid) == null);
    }
    @memcpy(bytes[0..good.frame.len], good.frame);

    // The proof is checked from the leaf digest `read` left, or with none
    // from the data: a digest that is not the data's proves nothing.
    other = chunk;
    other.memo[0] ^= 1;
    try testing.expectEqual(types.ValidationResult.reject, codec.verify(&other));
    other.memo = @splat(0);
    try testing.expectEqual(types.ValidationResult.accept, codec.verify(&other));
    bytes[good.frame.len - 1] ^= 1;
    try testing.expectEqual(types.ValidationResult.reject, codec.verify(&other));
}

test "any byte of a frame changed is another chunk, and but for the block root it fails level 1" {
    var fixture = try Fixture.init(300);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    try testing.expectEqual(@as(usize, 2), fixture.frames.chunks.len);
    var bytes: [1024]u8 = undefined;
    var prng = std.Random.DefaultPrng.init(0xf11b);
    const random = prng.random();
    for (fixture.frames.chunks) |*good| {
        const frame = bytes[0..good.frame.len];
        for (0..frame.len) |at| {
            @memcpy(frame, good.frame);
            frame[at] ^= @as(u8, 1) << random.uintLessThan(u3, 7);
            const read = codec.read(frame, 0) orelse continue;
            try testing.expect(!std.mem.eql(u8, &read.cached_id, &good.cached_id));
            // The root is not in the key: a frame that names a block not
            // installed is not refused for it, and waits for that block
            // (seacast-lite.md 1, 4.2).
            const in_root = at >= 8 and at < 40;
            try testing.expect(!fixture.level1(&read));
            const named: Bytes32 = frame[8..40].*;
            const checked = codec.check(&read);
            if (in_root) {
                try testing.expectEqualSlices(u8, &named, &checked.@"defer");
                try testing.expectEqual(types.ValidationResult.accept, codec.verify(&read));
            } else {
                try testing.expect(checked != .@"defer");
            }
        }
    }
}

test "a chunk that names an installed block is held to it" {
    var fixture = try Fixture.init(40_000);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    var bytes: [payload.max_frame_bytes]u8 = undefined;
    const good = fixture.frames.chunks[0];
    const frame = bytes[0..good.frame.len];
    @memcpy(frame, good.frame);

    // A block of the slot whose bid commits another group, one that
    // commits none, and one of another slot that commits this one.
    var other_group: Bytes32 = segment.groupId(&fixture.group.descriptor);
    other_group[0] ^= 1;
    fixture.chain.install(@splat(0xa1), 77, other_group);
    fixture.chain.install(@splat(0xa2), 77, null);
    fixture.chain.install(@splat(0xa3), 78, segment.groupId(&fixture.group.descriptor));
    for ([_]u8{ 0xa1, 0xa2, 0xa3 }) |root| {
        @memset(frame[8..40], root);
        const read = codec.read(frame, 0).?;
        try testing.expect(codec.check(&read) == .reject);
    }
    // A second block of the slot that commits the same descriptor shares
    // the group.
    fixture.chain.blocks[1].group_id = segment.groupId(&fixture.group.descriptor);
    @memset(frame[8..40], 0xa1);
    const twin = codec.read(frame, 0).?;
    try testing.expect(fixture.level1(&twin));
    try testing.expect(twin.group.eql(&good.group));
    try testing.expect(!std.mem.eql(u8, &twin.cached_id, &good.cached_id));
}

test "frames cut short, grown or made of noise are read without a fault" {
    var fixture = try Fixture.init(5 * unit);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    var domain = fixture.parts.domain;
    var prng = std.Random.DefaultPrng.init(0xbad5eed);
    const random = prng.random();
    const bytes = try gpa.alloc(u8, payload.max_frame_bytes + 64);
    defer gpa.free(bytes);
    var group = try Group.init(gpa, .{ .data_bytes = 12 * unit, .parity_bytes = 12 * unit });
    defer group.deinit(gpa);

    var read_some: usize = 0;
    var passed: usize = 0;
    for (0..20_000) |round| {
        const good = &fixture.frames.chunks[random.uintLessThan(usize, fixture.frames.chunks.len)];
        var len = good.frame.len;
        @memcpy(bytes[0..len], good.frame);
        random.bytes(bytes[len..][0..64]);
        switch (round % 8) {
            0 => len = random.uintLessThan(usize, len),
            1 => len += 1 + random.uintLessThan(usize, 63),
            2 => {
                len = random.uintLessThan(usize, bytes.len);
                random.bytes(bytes[0..len]);
            },
            // The fields a reader computes with: the descriptor, the
            // index and the two offsets.
            3 => random.bytes(bytes[72 + random.uintLessThan(usize, 60) ..][0..3]),
            4 => std.mem.writeInt(u32, bytes[131..135], random.int(u32), .little),
            5 => std.mem.writeInt(u32, bytes[131..135], random.uintLessThan(u32, @intCast(2 * len)), .little),
            6 => {
                std.mem.writeInt(u32, bytes[72 + 3 ..][0..4], random.int(u32), .little);
                std.mem.writeInt(u32, bytes[72 + 7 ..][0..4], random.int(u32), .little);
                std.mem.writeInt(u64, bytes[72 + 11 ..][0..8], random.int(u64), .little);
            },
            else => bytes[random.uintLessThan(usize, len)] ^= 1 + random.uintLessThan(u8, 255),
        }
        const frame = bytes[0..len];

        // A chunk as a reader makes it, and one a node was handed with a
        // group and an index of the sender's choosing.
        var claimed: Chunk = .{ .group = good.group, .index = random.int(u32), .frame = frame, .cached_id = good.cached_id };
        if (round % 3 == 0) claimed.index = good.index;
        const candidates = [_]?Chunk{ codec.read(frame, 0), claimed };
        for (candidates) |candidate| {
            const chunk = candidate orelse continue;
            read_some += 1;
            const checked = codec.check(&chunk) != .reject;
            const verified = codec.verify(&chunk);
            if (codec.shape(&chunk)) |shape| {
                try testing.expect(shape.k >= 1 and shape.k <= shape.n and shape.n <= segment.max_plain_chunks);
            } else {
                try testing.expect(!checked);
            }
            _ = codec.headerId(&chunk);
            const context = codec.context(&chunk);
            try testing.expect(context.len == 0 or context.len == payload.context_bytes);
            _ = domain.authenticate(&chunk.group, &codec.headerId(&chunk), context);
            _ = domain.deadline(&chunk.group, context);
            try testing.expect(codec.wireSize(&chunk, false) == frame.len);
            if (verified == .accept) try testing.expect(checked or !std.mem.eql(u8, frame[8..40], good.frame[8..40]));
            if (checked and verified == .accept) {
                passed += 1;
                try testing.expect(std.mem.eql(u8, frame[40..135], good.frame[40..135]));
            }
            // Level 2 is handed chunks that passed level 1; one that did
            // not is still refused, not trusted.
            if (codec.beginDecode(&group, &.{chunk})) |_| {
                _ = group.run();
            } else |_| {}
        }
    }
    try testing.expect(read_some > 20_000);
    try testing.expect(passed < 500);
}

test "the domain takes a group an installed block commits at its slot, by what the block says" {
    var fixture = try Fixture.init(40_000);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    var domain = fixture.parts.domain;
    const chunk = &fixture.frames.chunks[0];
    const group_id = segment.groupId(&fixture.group.descriptor);
    const header_id = codec.headerId(chunk);
    try testing.expectEqualSlices(u8, &group_id, &header_id);

    const accept = types.ValidationResult.accept;
    const reject = types.ValidationResult.reject;
    try testing.expectEqual(accept, domain.authenticate(&chunk.group, &header_id, codec.context(chunk)));
    // The header id a chunk gives is not what decides: the block's is.
    const junk: Bytes32 = @splat(0xee);
    try testing.expectEqual(accept, domain.authenticate(&chunk.group, &junk, codec.context(chunk)));
    try testing.expect(domain.authenticable(&chunk.group));
    try testing.expectEqual(@as(?Timestamp, 80 * 12 * types.ns_per_s), domain.deadline(&chunk.group, codec.context(chunk)).end());

    // Another group under the installed block's name, of any header id.
    var other = chunk.group;
    other.key[0] ^= 1;
    try testing.expectEqual(reject, domain.authenticate(&other, &header_id, codec.context(chunk)));
    try testing.expect(!domain.authenticable(&other));
    other = chunk.group;
    other.type_id = 1;
    try testing.expectEqual(reject, domain.authenticate(&other, &header_id, codec.context(chunk)));
    try testing.expect(!domain.authenticable(&other));
    other = chunk.group;
    other.index = 1;
    try testing.expectEqual(reject, domain.authenticate(&other, &header_id, codec.context(chunk)));
    try testing.expect(!domain.authenticable(&other));

    // The block at another slot than the chunk claims, and a block that
    // commits nothing.
    var context = fixture.named;
    context.slot = 78;
    try testing.expectEqual(reject, domain.authenticate(&chunk.group, &header_id, &context.toBytes()));
    const slot_78 = payload.topicGroup(payload.groupKey(&group_id, 78));
    try testing.expectEqual(reject, domain.authenticate(&slot_78, &header_id, &context.toBytes()));
    fixture.chain.install(@splat(0xc0), 77, null);
    context = contextOf(77, 0xc0);
    try testing.expectEqual(reject, domain.authenticate(&chunk.group, &header_id, &context.toBytes()));

    // A block not installed: the group waits while its slot is live, and
    // is not kept once it is not.
    context = contextOf(77, 0xdd);
    try testing.expectEqual(types.ValidationResult.@"defer", domain.authenticate(&chunk.group, &header_id, &context.toBytes()));
    fixture.chain.last_live = 76;
    try testing.expectEqual(types.ValidationResult.ignore, domain.authenticate(&chunk.group, &header_id, &context.toBytes()));
    try testing.expect(domain.deadline(&chunk.group, &context.toBytes()) == .outside);
    // An installed block is told of whatever its slot.
    try testing.expectEqual(accept, domain.authenticate(&chunk.group, &header_id, codec.context(chunk)));

    // A context of another length is no context.
    try testing.expectEqual(reject, domain.authenticate(&chunk.group, &header_id, &.{}));
    try testing.expectEqual(reject, domain.authenticate(&chunk.group, &header_id, codec.context(chunk)[0..39]));
    try testing.expect(domain.deadline(&chunk.group, &.{}) == .outside);
}

test "a buffer that is a handle is read through its bytes" {
    const Handle = struct {
        at: [*]const u8,
        size: u32,

        pub fn len(self: *const @This()) usize {
            return self.size;
        }

        pub fn bytes(self: *const @This()) []const u8 {
            return self.at[0..self.size];
        }
    };
    var fixture = try Fixture.init(40_000);
    defer fixture.deinit();
    const HandleCodec = payload.Codec(Handle, TestChain);
    var codec = HandleCodec.init(fixture.chain, topic);
    const good = &fixture.frames.chunks[1];
    const chunk = codec.read(.{ .at = good.frame.ptr, .size = @intCast(good.frame.len) }, 0).?;
    try testing.expectEqualSlices(u8, &good.cached_id, &chunk.cached_id);
    try testing.expect(codec.check(&chunk) == .accept);
    try testing.expectEqual(types.ValidationResult.accept, codec.checkProof(&chunk));
    try testing.expectEqualSlices(u8, good.frame[0..40], codec.context(&chunk));
    try testing.expectEqual(good.frame.len, codec.wireSize(&chunk, false));

    var bytes: [payload.max_frame_bytes]u8 = undefined;
    const out = bytes[0..payload.frameLen(&fixture.group, 1)];
    const made = codec.writeFrame(&fixture.named, &fixture.group, 1, .{ .at = out.ptr, .size = @intCast(out.len) }, out);
    try testing.expect(made.frame.at == out.ptr);
    try testing.expectEqualSlices(u8, &good.cached_id, &made.cached_id);
    try testing.expectEqualSlices(u8, &good.memo, &made.memo);
}

test "the policy is one type, joined on every link, with relations the host keeps" {
    var chain: TestChain = .{};
    var parts: Parts = .init(&chain, topic, fork_digest);
    const catalog = parts.catalog();
    const D = host.Dispatch(Buffer, Parts.Catalog);

    try testing.expectEqualSlices(types.TypeId, &.{payload.payload_type}, D.joinedTypes(catalog));
    const params = D.params(catalog, payload.payload_type).?;
    try testing.expect(params.m == 1 and params.symmetric and params.host_relations);
    try testing.expect(D.params(catalog, 1) == null);
    const join = D.ourJoin(catalog, payload.payload_type).?;
    try testing.expectEqual(fork_digest, join.fork_digest);
    try testing.expect(join.interest == .all and join.duty == .forward and join.colours == 1 and join.custody_count == 0);

    var id: ChunkId = @splat(7);
    const node_id = chain.nodeId(5);
    try testing.expectEqualSlices(u8, &node_id, &D.nodeId(catalog, 5));
    const digest = digestOf(&.{ &id, &node_id });
    try testing.expectEqual(std.mem.readInt(u64, digest[0..8], .big), D.tiebreak(catalog, &id, 5));
    try testing.expect(D.tiebreak(catalog, &id, 5) != D.tiebreak(catalog, &id, 6));
    id[58] ^= 1;
    try testing.expect(D.tiebreak(catalog, &id, 5) != std.mem.readInt(u64, digest[0..8], .big));
}

test "level 2 refuses chunks that are not of one group" {
    var fixture = try Fixture.init(3 * unit);
    defer fixture.deinit();
    var other = try Fixture.init(3 * unit + 1);
    defer other.deinit();
    const codec = &fixture.parts.codec;
    var group = try Group.init(gpa, .{ .data_bytes = 12 * unit, .parity_bytes = 12 * unit });
    defer group.deinit(gpa);

    try testing.expectError(error.NotAGroup, codec.beginDecode(&group, &.{}));
    const mixed = [_]Chunk{ fixture.frames.chunks[0], other.frames.chunks[1], fixture.frames.chunks[2] };
    try testing.expectError(error.NotAGroup, codec.beginDecode(&group, &mixed));
    const twice = [_]Chunk{ fixture.frames.chunks[0], fixture.frames.chunks[0] };
    try testing.expectError(error.Duplicate, codec.beginDecode(&group, &twice));
    var cut = fixture.frames.chunks[0];
    cut.frame = cut.frame[0..100];
    try testing.expectError(error.NotAGroup, codec.beginDecode(&group, &.{cut}));
    var tiny = try Group.init(gpa, .{ .data_bytes = 64, .parity_bytes = 64 });
    defer tiny.deinit(gpa);
    try testing.expectError(error.OverCapacity, codec.beginDecode(&tiny, fixture.frames.chunks[0..3]));

    try codec.beginDecode(&group, fixture.frames.chunks[1..4]);
    try testing.expectEqual(segment.Step.complete, group.run());
    try codec.beginDecode(&group, fixture.frames.chunks[1..3]);
    try testing.expectEqual(segment.Step.too_few, group.run());
}

test "a frame written is the chunk of its own buffer, as a reader of the buffer has it" {
    var fixture = try Fixture.init(100_000);
    defer fixture.deinit();
    const codec = &fixture.parts.codec;
    var bytes: [payload.max_frame_bytes]u8 = undefined;
    for (0..fixture.group.n) |i| {
        const index: u32 = @intCast(i);
        const out = bytes[0..payload.frameLen(&fixture.group, index)];
        const made = codec.writeFrame(&fixture.named, &fixture.group, index, out, out);
        const read = codec.read(out, 0).?;
        try testing.expect(made.frame.ptr == out.ptr and made.frame.len == out.len);
        try testing.expect(made.group.eql(&read.group));
        try testing.expectEqual(read.index, made.index);
        try testing.expectEqualSlices(u8, &read.cached_id, &made.cached_id);
        try testing.expectEqualSlices(u8, &read.memo, &made.memo);
        try testing.expectEqual(types.ValidationResult.accept, codec.verify(&made));
    }
    try testing.expect(!@hasDecl(Codec, "chunkOf"));
    try testing.expect(!@hasDecl(payload, "Written"));
}
