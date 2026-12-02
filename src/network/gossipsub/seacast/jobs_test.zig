const std = @import("std");
const seacast = @import("seacast");
const chain_mirror = @import("chain_mirror.zig");
const envelope_test = @import("envelope_test.zig");
const fixture = @import("fixture.zig");
const frame_pool = @import("frame_pool.zig");
const jobs = @import("jobs.zig");
const mirror_test = @import("chain_mirror_test.zig");
const topic_mod = @import("../topic.zig");
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const payload = seacast.eth.payload;
const segment = seacast.codec.segment;
const segment_topic = "/eth2/01020304/execution_payload_segment/ssz_snappy";
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";
const max_indices: u32 = 8;
const body_bytes: u32 = 64 * 1024;

const Rig = struct {
    counting: CountingAllocator,
    pool: frame_pool.FramePool,
    mirror: chain_mirror.ChainMirror,
    codec: jobs.Codec,
    whole: jobs.Codec,
    bench: jobs.Bench,
    body: ?frame_pool.Buffer = null,
    allocated: usize,

    fn init(self: *Rig, stepped: ?u32) !void {
        self.counting = .{ .backing = testing.allocator };
        const allocator = self.counting.allocator();
        self.pool = try frame_pool.FramePool.init(allocator, .{ .frame_slots = 2 * max_indices, .large_slots = max_indices, .body_slots = 2, .body_bytes = body_bytes });
        self.mirror = try chain_mirror.ChainMirror.init(allocator, mirror_test.config);
        self.codec = .init(&self.mirror, segment_topic);
        self.whole = .init(&self.mirror, payload_topic);
        self.body = null;
        try self.bench.init(allocator, .{ .max_indices = max_indices, .stepped = stepped }, &self.codec, &self.whole);
        self.allocated = self.counting.bytes;
        self.counting.byte_limit = self.allocated;
    }

    fn deinit(self: *Rig) void {
        const allocator = self.counting.allocator();
        std.debug.assert(self.counting.bytes == self.allocated);
        self.bench.stop();
        self.bench.deinit(allocator);
        self.mirror.deinit(allocator);
        self.pool.deinit(allocator);
        std.debug.assert(self.counting.bytes == 0);
    }

    fn begin(self: *Rig, kind: jobs.Kind) *jobs.Job {
        self.bench.job = .{ .kind = kind, .outputs = self.bench.outputs, .rebuilt = self.bench.rebuilt, .body_cap = body_bytes };
        return &self.bench.job;
    }

    /// A chunk of `encoded` as received: its frame in a slot of the pool.
    fn chunk(self: *Rig, encoded: *const fixture.Encoded, index: u32) jobs.Chunk {
        var bytes: fixture.Frame = undefined;
        const frame = encoded.frame(index, &bytes);
        const buffer = self.pool.acquireFrame(frame.len).?;
        @memcpy(self.pool.writable(&buffer), frame);
        return self.codec.read(buffer, 0).?;
    }

    /// Runs the job's phase to its end.
    fn run(self: *Rig, cancel: bool) !void {
        const context: jobs.Context = .{ .group = &self.bench.group, .codec = &self.codec, .whole = &self.whole };
        self.bench.executor.start();
        for (0..50_000_000) |_| {
            if (self.bench.executor.poll(&self.bench.job, &context, cancel)) return;
            if (self.bench.executor == .worker) std.Thread.yield() catch {};
        }
        return error.TestPhaseNeverEnded;
    }

    /// What the network thread does between the phases.
    fn slots(self: *Rig) void {
        const job = &self.bench.job;
        for (job.outputs[0..job.n], 0..) |*output, at| {
            if (job.kind == .decode and self.bench.group.wasGiven(@intCast(at))) continue;
            const buffer = self.pool.acquireFrame(payload.frameLen(&self.bench.group, @intCast(at))).?;
            output.* = .{ .buffer = buffer, .bytes = self.pool.writable(&buffer) };
        }
        if (job.kind == .decode) {
            self.body = self.pool.acquire(.body, job.body_len).?;
            job.body_out = self.pool.writable(&self.body.?);
        }
        job.phase = .write;
        job.cursor = 0;
        job.input_at = 0;
    }

    fn release(self: *Rig, inputs: []const jobs.Chunk) void {
        for (inputs) |*lent| self.pool.release(lent.frame);
        for (self.bench.outputs) |*output| {
            if (output.buffer) |buffer| self.pool.release(buffer);
            output.* = .{};
        }
        if (self.body) |buffer| self.pool.release(buffer);
        self.body = null;
        const accounting = self.pool.accounting();
        std.debug.assert(accounting.held() == 0);
    }
};

fn expectFrames(rig: *Rig, encoded: *const fixture.Encoded) !void {
    const job = &rig.bench.job;
    try testing.expectEqual(encoded.n(), job.n);
    try testing.expectEqual(encoded.k(), job.k);
    for (job.rebuilt[0..job.n], 0..) |*rebuilt, at| {
        var bytes: fixture.Frame = undefined;
        const frame = encoded.frame(@intCast(at), &bytes);
        try testing.expectEqualSlices(u8, frame, rebuilt.frame.bytes());
        try testing.expectEqual(@as(u32, @intCast(at)), rebuilt.index);
        try testing.expect(rebuilt.group.eql(&encoded.id()));
        try testing.expectEqualSlices(u8, &rig.codec.chunkId(&encoded.key(), @intCast(at), frame), &rebuilt.cached_id);
        try testing.expectEqual(seacast.ValidationResult.accept, rig.codec.verify(rebuilt));
    }
}

test "a decode rebuilds every frame and the body, on the caller's thread and on a worker's" {
    for ([_]?u32{ 1, 64, null }) |stepped| {
        var rig: Rig = undefined;
        try rig.init(stepped);
        defer rig.deinit();
        const body = try envelope_test.serialized(testing.allocator, 10, @splat(3), 58_000, 11);
        defer testing.allocator.free(body);
        var encoded = try fixture.Encoded.init(testing.allocator, body, 10, @splat(3));
        defer encoded.deinit(testing.allocator);

        // Any K of the chunks, parity among them.
        var inputs: [max_indices]jobs.Chunk = undefined;
        const held = [_]u32{ 1, 2, 5, 7 };
        for (held, 0..) |index, at| inputs[at] = rig.chunk(&encoded, index);
        const job = rig.begin(.decode);
        job.inputs = inputs[0..held.len];
        try rig.run(false);
        try testing.expect(!job.failed and job.phase == .solve);
        try testing.expectEqual(body.len, job.body_len);
        rig.slots();
        try rig.run(false);
        try testing.expect(!job.failed);
        try expectFrames(&rig, &encoded);
        for (held, 0..) |index, at| try testing.expect(job.rebuilt[index].frame.base == inputs[at].frame.base);
        try testing.expectEqualSlices(u8, body, rig.body.?.bytes());
        try testing.expectEqualSlices(u8, &topic_mod.validMessageId(payload_topic, body, .{}), &job.body_id);
        try testing.expectEqual(@as(u64, 10), job.named.slot);
        rig.release(inputs[0..held.len]);
    }
}

test "a decode whose body is of another slot than its chunks name, or is no envelope, fails level 2" {
    const root: [32]u8 = @splat(3);
    const other_slot = try envelope_test.serialized(testing.allocator, 11, root, 58_000, 13);
    defer testing.allocator.free(other_slot);
    const other_root = try envelope_test.serialized(testing.allocator, 10, @splat(4), 58_000, 14);
    defer testing.allocator.free(other_root);
    var junk: [60_000]u8 = undefined;
    fixture.fill(15, &junk);
    for ([_][]const u8{ other_slot, &junk, other_root }, [_]bool{ true, true, false }) |body, fails| {
        var rig: Rig = undefined;
        try rig.init(64);
        defer rig.deinit();
        var encoded = try fixture.Encoded.init(testing.allocator, body, 10, root);
        defer encoded.deinit(testing.allocator);
        var inputs: [max_indices]jobs.Chunk = undefined;
        const count = encoded.k();
        for (0..count) |index| inputs[index] = rig.chunk(&encoded, @intCast(index));
        const job = rig.begin(.decode);
        job.inputs = inputs[0..count];
        try rig.run(false);
        try testing.expect(!job.failed and job.phase == .solve);
        rig.slots();
        try rig.run(false);
        // The block root a chunk names is not bound by its group's key, and is not held against the body.
        try testing.expectEqual(fails, job.failed);
        rig.release(inputs[0..count]);
    }
}

test "an encode writes the frames another writer writes for the same body" {
    for ([_]?u32{ 3, null }) |stepped| {
        var rig: Rig = undefined;
        try rig.init(stepped);
        defer rig.deinit();
        var body: [50_000]u8 = undefined;
        fixture.fill(12, &body);
        const root: [32]u8 = @splat(4);
        var encoded = try fixture.Encoded.init(testing.allocator, &body, 12, root);
        defer encoded.deinit(testing.allocator);

        const job = rig.begin(.encode);
        job.body = &body;
        job.named = .{ .slot = 12, .beacon_block_root = root };
        try rig.run(false);
        try testing.expect(!job.failed);
        rig.slots();
        try rig.run(false);
        try expectFrames(&rig, &encoded);
        rig.release(&.{});

        // A body past what a group carries is refused before anything is written.
        const empty = rig.begin(.encode);
        empty.body = &.{};
        try rig.run(false);
        try testing.expect(empty.failed);
    }
}

test "chunks that are not their descriptor's group fail level 2 and write nothing" {
    var rig: Rig = undefined;
    try rig.init(64);
    defer rig.deinit();
    var body: [60_000]u8 = undefined;
    fixture.fill(13, &body);
    var encoded = try fixture.Encoded.init(testing.allocator, &body, 10, @splat(3));
    defer encoded.deinit(testing.allocator);
    fixture.fill(14, &body);
    var other = try fixture.Encoded.init(testing.allocator, &body, 10, @splat(3));
    defer other.deinit(testing.allocator);
    try testing.expectEqual(encoded.group.descriptor.segment_size, other.group.descriptor.segment_size);

    // One data chunk is another group's, under the first's descriptor: its leaf is not committed.
    var inputs: [max_indices]jobs.Chunk = undefined;
    for (0..4) |at| inputs[at] = rig.chunk(&encoded, @intCast(at));
    var bytes: fixture.Frame = undefined;
    const good = encoded.frame(2, &bytes);
    const data_at = good.len - other.group.chunk(2).len;
    @memcpy(bytes[data_at..good.len], other.group.chunk(2));
    rig.pool.release(inputs[2].frame);
    const buffer = rig.pool.acquireFrame(good.len).?;
    @memcpy(rig.pool.writable(&buffer), good);
    inputs[2] = rig.codec.read(buffer, 0).?;
    try testing.expectEqual(seacast.ValidationResult.reject, rig.codec.verify(&inputs[2]));

    // Three data chunks and one parity chunk decode to the first group; with the foreign
    // chunk in the place of one, to none.
    const job = rig.begin(.decode);
    job.inputs = inputs[0..4];
    try rig.run(false);
    try testing.expect(job.failed and job.n == 0);
    rig.release(inputs[0..4]);

    // Too few chunks, and an input that is no frame, fail the same way.
    var few: [1]jobs.Chunk = .{rig.chunk(&encoded, 0)};
    const short = rig.begin(.decode);
    short.inputs = &few;
    try rig.run(false);
    try testing.expect(short.failed);
    rig.release(&few);
}

test "a cancelled phase stops before its end and the worker's thread ends at stop" {
    for ([_]?u32{ 1, null }) |stepped| {
        var rig: Rig = undefined;
        try rig.init(stepped);
        var body: [60_000]u8 = undefined;
        fixture.fill(15, &body);
        const job = rig.begin(.encode);
        job.body = &body;
        try rig.run(true);
        try testing.expect(!job.failed);
        // A phase started and never polled is stopped by `stop`.
        const again = rig.begin(.encode);
        again.body = &body;
        rig.bench.executor.start();
        rig.deinit();
    }
}

test "proofs are checked in a batch, each chunk by its own frame" {
    for ([_]?u32{ 2, null }) |stepped| {
        var rig: Rig = undefined;
        try rig.init(stepped);
        defer rig.deinit();
        var body: [60_000]u8 = undefined;
        fixture.fill(16, &body);
        var encoded = try fixture.Encoded.init(testing.allocator, &body, 10, @splat(3));
        defer encoded.deinit(testing.allocator);
        var inputs: [max_indices]jobs.Chunk = undefined;
        const job = rig.begin(.verify);
        for (0..max_indices) |at| {
            inputs[at] = rig.chunk(&encoded, @intCast(at));
            job.proofs[at] = .{ .token = .{ .node = 1, .slot = @intCast(at), .generation = 1 }, .chunk = inputs[at] };
        }
        job.proofs_len = max_indices;
        // A proof that leads elsewhere, and a chunk whose memo is not its data's.
        rig.pool.writable(&inputs[3].frame)[payload.chunk_fixed] ^= 1;
        job.proofs[6].chunk.memo[0] ^= 1;
        try rig.run(false);
        for (job.proofs[0..max_indices], 0..) |*proof, at| {
            const expected: seacast.ValidationResult = if (at == 3 or at == 6) .reject else .accept;
            try testing.expectEqual(expected, proof.verdict);
        }
        rig.release(&inputs);
    }
}

test "the workspace is sized for the type's widest group" {
    for ([_]struct { u32, usize, usize }{
        .{ 8, 8 * 32_768, 4 * 32_768 },
        .{ 256, 256 * 32_768, 128 * 32_768 },
        .{ 640, 640 * 32_768, 128 * 32_768 },
        .{ 1024, 1024 * 32_768, 128 * 32_768 },
    }) |case| {
        const limits = jobs.groupLimits(case[0]);
        try testing.expectEqual(case[1], limits.data_bytes);
        try testing.expectEqual(case[2], limits.parity_bytes);
        const widest: segment.Limits = .{};
        try testing.expect(limits.data_bytes <= widest.data_bytes and limits.parity_bytes <= widest.parity_bytes);
    }
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    var mirror = try chain_mirror.ChainMirror.init(testing.allocator, mirror_test.config);
    defer mirror.deinit(testing.allocator);
    const codec: jobs.Codec = .init(&mirror, segment_topic);
    var bench: jobs.Bench = undefined;
    try bench.init(counting.allocator(), .{ .max_indices = 640, .stepped = 1 }, &codec, &codec);
    const sized = jobs.Bench.sizedBytes(640);
    try testing.expect(counting.bytes >= sized and counting.bytes - sized < 1024 * 1024);
    bench.stop();
    bench.deinit(counting.allocator());
    try testing.expectEqual(@as(usize, 0), counting.bytes);
}
