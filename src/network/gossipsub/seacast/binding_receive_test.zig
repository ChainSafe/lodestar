const std = @import("std");
const seacast = @import("seacast");
const binding_mod = @import("binding.zig");
const config_mod = @import("config.zig");
const control = @import("control.zig");
const fixture = @import("fixture.zig");
const base = @import("binding_test.zig");
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const Binding = binding_mod.Binding;
const payload = seacast.eth.payload;
const topic = base.topic;
const object_type = payload.payload_type;
const slot: u64 = 10;

fn devnet() config_mod.Config {
    var config = base.small;
    config.domain = .devnet_first_seen;
    return config;
}

const Bench = struct {
    counting: CountingAllocator,
    binding: *Binding,
    allocated: usize,
    now_ms: u64 = 0,

    fn init(self: *Bench, config: config_mod.Config, sessions: u16) !void {
        self.counting = .{ .backing = testing.allocator };
        self.binding = try Binding.create(self.counting.allocator(), &config, base.params(sessions));
        self.allocated = self.counting.bytes;
        self.counting.byte_limit = self.allocated;
        self.now_ms = 0;
        self.binding.advance(base.at(0));
        for (0..sessions) |session| {
            self.binding.peerOpened(@intCast(session), &base.identity(@intCast(session + 1)), base.ref(@intCast(session)), self.ns());
            self.binding.sessionChanged(topic, @intCast(session), true, true, self.ns());
        }
    }

    fn deinit(self: *Bench) void {
        self.binding.audit();
        std.debug.assert(self.counting.bytes == self.allocated);
        self.binding.destroy(self.counting.allocator());
        std.debug.assert(self.counting.bytes == 0);
    }

    fn ns(self: *const Bench) u64 {
        return base.ns(self.now_ms);
    }

    fn turn(self: *Bench, ms: u64) void {
        self.now_ms += ms;
        self.binding.advance(base.at(self.now_ms));
        self.binding.audit();
    }

    fn held(self: *const Bench) u32 {
        return self.binding.pool.accounting().frames_held;
    }
};

fn body(comptime len: usize, seed: u64) [len]u8 {
    var bytes: [len]u8 = undefined;
    fixture.fill(seed, &bytes);
    return bytes;
}

test "a chunk is decompressed into a slot the node keeps, and every other message gives its slot back" {
    var bench: Bench = undefined;
    try bench.init(devnet(), 3);
    defer bench.deinit();
    const binding = bench.binding;
    var encoded = try fixture.Encoded.init(testing.allocator, &body(60_000, 1), slot, @splat(1));
    defer encoded.deinit(testing.allocator);
    try testing.expectEqual(@as(u32, 8), encoded.n());
    const group = encoded.id();
    var data: fixture.Data = undefined;

    try testing.expectEqual(binding_mod.ChunkVerdict.kept, binding.chunk(0, encoded.message(0, &data), bench.ns()));
    try testing.expect(binding.node.accepted(&group, 0));
    try testing.expectEqual(@as(u32, 1), bench.held());
    binding.audit();
    for ([_]u16{ 0, 1 }) |session| {
        try testing.expectEqual(binding_mod.ChunkVerdict.dropped, binding.chunk(session, encoded.message(0, &data), bench.ns()));
        try testing.expectEqual(@as(u32, 1), bench.held());
        binding.audit();
    }
    // The same chunk naming another block is another frame, of the same place.
    try testing.expectEqual(binding_mod.ChunkVerdict.dropped, binding.chunk(2, encoded.messageNaming(0, @splat(9), &data), bench.ns()));
    try testing.expectEqual(@as(u32, 1), bench.held());

    var frame: fixture.Frame = undefined;
    const whole = encoded.frame(1, &frame);
    const malformed = [_][]const u8{
        "not snappy",
        &.{},
        &.{ 0x80, 0x80, 0x80, 0x80, 0x04, 0x00 },
        fixture.compress(whole[0 .. payload.chunk_fixed - 1], &data),
    };
    for (malformed, 0..) |bytes, at| {
        var copy: fixture.Data = undefined;
        @memcpy(copy[0..bytes.len], bytes);
        try testing.expectEqual(binding_mod.ChunkVerdict.malformed, binding.chunk(1, copy[0..bytes.len], bench.ns()));
        try testing.expectEqual(@as(u64, at + 1), binding.counters.chunks_malformed);
        try testing.expectEqual(@as(u32, 1), bench.held());
        binding.audit();
    }
    // A frame whose offsets are not a `Chunk`'s, one cut short of its data and one whose proof
    // leads to another root are all the sender's.
    var bent = frame;
    std.mem.writeInt(u32, bent[127..131], payload.chunk_fixed + 1, .little);
    try testing.expectEqual(binding_mod.ChunkVerdict.malformed, binding.chunk(1, fixture.compress(bent[0..whole.len], &data), bench.ns()));
    try testing.expectEqual(binding_mod.ChunkVerdict.dropped, binding.chunk(1, fixture.compress(whole[0 .. whole.len - 1], &data), bench.ns()));
    bent = frame;
    bent[payload.chunk_fixed] ^= 1;
    try testing.expectEqual(binding_mod.ChunkVerdict.dropped, binding.chunk(1, fixture.compress(bent[0..whole.len], &data), bench.ns()));
    try testing.expectEqual(@as(u32, 1), bench.held());
    binding.audit();
    try testing.expect(binding.counters.penalties[@backingInt(seacast.PenaltyReason.invalid_chunk_level1)] == 0);
    var penalties: usize = 0;
    for (0..8) |_| {
        const penalty = binding.popPenalty() orelse break;
        try testing.expectEqual(seacast.PenaltyReason.invalid_chunk_level1, penalty.reason);
        try testing.expectEqual(base.ref(1), penalty.ref.?);
        penalties += 1;
    }
    try testing.expectEqual(@as(usize, 2), penalties);

    for (1..encoded.k()) |index| {
        try testing.expectEqual(binding_mod.ChunkVerdict.kept, binding.chunk(@intCast(index % 3), encoded.message(@intCast(index), &data), bench.ns()));
        binding.audit();
    }
    try testing.expectEqual(encoded.k(), bench.held());
    try testing.expectEqual(@as(u64, encoded.k()), binding.counters.chunks_kept);

    // A session with no core peer id has nothing taken from it.
    binding.peerClosed(2, bench.ns());
    try testing.expectEqual(binding_mod.ChunkVerdict.refused, binding.chunk(2, encoded.message(5, &data), bench.ns()));
    try testing.expectEqual(encoded.k(), bench.held());
    for (0..40) |_| {
        bench.turn(50);
        binding.drain();
    }
}

test "a copy that names a block not installed waits for it and is admitted when it is" {
    var bench: Bench = undefined;
    try bench.init(base.small, 2);
    defer bench.deinit();
    const binding = bench.binding;
    const root: [32]u8 = @splat(4);
    var encoded = try fixture.Encoded.init(testing.allocator, &body(40_000, 2), slot, root);
    defer encoded.deinit(testing.allocator);
    const group = encoded.id();
    var data: fixture.Data = undefined;

    for (0..3) |index| {
        try testing.expectEqual(binding_mod.ChunkVerdict.kept, binding.chunk(@intCast(index % 2), encoded.message(@intCast(index), &data), bench.ns()));
        try testing.expect(!binding.node.accepted(&group, @intCast(index)));
        binding.audit();
    }
    try testing.expectEqual(@as(u32, 3), bench.held());
    for (0..4) |_| bench.turn(20);
    try testing.expect(!binding.node.accepted(&group, 0));

    // A block that commits another group lets none of them in.
    binding.blockInstalled(@splat(5), slot, .{ .group_id = @splat(6) }, bench.ns());
    for (0..4) |_| bench.turn(20);
    try testing.expect(!binding.node.accepted(&group, 0));

    binding.blockInstalled(root, slot, .{ .group_id = encoded.groupId() }, bench.ns());
    for (0..64) |_| {
        if (binding.node.accepted(&group, 0) and binding.node.accepted(&group, 1) and binding.node.accepted(&group, 2)) break;
        bench.turn(5);
    }
    for (0..3) |index| try testing.expect(binding.node.accepted(&group, @intCast(index)));
    try testing.expectEqual(@as(u32, 3), bench.held());
    try testing.expectEqual(@as(usize, 0), binding.chores_len);

    // Once installed, a copy naming the block is decided at once, and one that names an
    // installed block of another group is refused and held against its sender.
    try testing.expectEqual(binding_mod.ChunkVerdict.kept, binding.chunk(1, encoded.message(3, &data), bench.ns()));
    try testing.expect(binding.node.accepted(&group, 3));
    try testing.expectEqual(binding_mod.ChunkVerdict.dropped, binding.chunk(1, encoded.messageNaming(4, @splat(5), &data), bench.ns()));
    try testing.expect(!binding.node.accepted(&group, 4));
    const penalty = binding.popPenalty().?;
    try testing.expectEqual(seacast.PenaltyReason.invalid_chunk_level1, penalty.reason);
    try testing.expectEqual(base.ref(1), penalty.ref.?);
    try testing.expect(binding.popPenalty() == null);

    // The block leaves the chain: its group ends, and its buffers come back.
    binding.blockRemoved(root, bench.ns());
    try testing.expect(!binding.node.accepted(&group, 0));
    for (0..200) |_| {
        if (bench.held() == 0) break;
        bench.turn(50);
        binding.drain();
    }
    try testing.expectEqual(@as(u32, 0), bench.held());
}

test "offers, asks and holdings reach the node in parts, the holdings at the frame's end" {
    var bench: Bench = undefined;
    try bench.init(devnet(), 3);
    defer bench.deinit();
    const binding = bench.binding;
    var encoded = try fixture.Encoded.init(testing.allocator, &body(60_000, 3), slot, @splat(1));
    defer encoded.deinit(testing.allocator);
    const group = encoded.id();
    var data: fixture.Data = undefined;
    // Outside the mesh nothing is pushed: what leaves answers what came.
    for ([_]u16{ 1, 2 }) |session| binding.sessionChanged(topic, session, true, false, bench.ns());
    try testing.expectEqual(binding_mod.ChunkVerdict.kept, binding.chunk(0, encoded.message(0, &data), bench.ns()));
    binding.frameEnd(0, bench.ns());

    var string: [control.string_max]u8 = undefined;
    var part: binding_mod.Node.Rpc = .{};

    // An ask of the chunk held is answered with it.
    var want: seacast.Want = .initDirect(group, .empty);
    binding.frameBegin(1, bench.ns());
    binding.want(1, &part, &control.writeWant(&want, 0), bench.ns());
    binding.want(1, &part, &control.writeWant(&want, 0), bench.ns());
    want.standing = true;
    binding.want(1, &part, &control.writeWant(&want, 5), bench.ns());
    try testing.expectEqual(@as(usize, 2), part.wants.len);
    binding.takePart(1, &part, bench.ns());
    try testing.expect(part.isEmpty());
    binding.frameEnd(1, bench.ns());
    try testing.expectEqual(@as(u64, 3), binding.counters.wants_received);
    const asker = binding.handleOf(1).?;
    var answered = false;
    for (0..8) |_| {
        switch (binding.node.nextToSend(asker, binding.clock_ns, binding.catalog())) {
            .send => |*entry| if (entry.chunk) |*chunk| {
                try testing.expect(chunk.group.eql(&group) and chunk.index == 0 and entry.solicited);
                answered = true;
            },
            .again => {},
            .wait, .empty => break,
        }
    }
    try testing.expect(answered);
    binding.audit();

    // An offer of what is missing is asked for.
    var bits: seacast.FiniteBitmap = .empty;
    for (1..6) |index| _ = bits.setChecked(@intCast(index));
    const offer: seacast.Have = .initOffer(group, bits);
    binding.frameBegin(2, bench.ns());
    binding.offer(2, &part, control.writeOffer(&offer, &string), bench.ns());
    binding.offer(2, &part, &(@as([56]u8, @splat(0))), bench.ns());
    binding.offer(2, &part, &(@as([20]u8, @splat(0))), bench.ns());
    binding.takePart(2, &part, bench.ns());
    binding.frameEnd(2, bench.ns());
    try testing.expectEqual(@as(u64, 1), binding.counters.offers_received);
    try testing.expectEqual(@as(u64, 2), binding.counters.strings_ignored);
    const offerer = binding.handleOf(2).?;
    var asked: u32 = 0;
    for (0..64) |_| {
        switch (binding.node.nextToSend(offerer, binding.clock_ns, binding.catalog())) {
            .send => |*entry| for (entry.wants.constSlice()) |*sent| {
                try testing.expect(sent.group.eql(&group));
                asked += sent.bits.popcount();
            },
            .again => {},
            .wait, .empty => {
                if (asked > 0) break;
                bench.turn(20);
            },
        }
    }
    try testing.expect(asked > 0 and asked <= 5);

    // A frame's holdings are one a group, and reach the node only at its end.
    const first: seacast.Have = .initHolding(group, .singleton(1), false, false);
    const second: seacast.Have = .initHolding(group, .singleton(2), false, true);
    binding.frameBegin(1, bench.ns());
    binding.holding(1, control.writeHolding(&first, &string));
    binding.holding(1, control.writeHolding(&second, &string));
    try testing.expectEqual(@as(usize, 0), binding.node.holderCount(&group, 1));
    binding.frameEnd(1, bench.ns());
    try testing.expectEqual(@as(usize, 1), binding.node.holderCount(&group, 1));
    try testing.expectEqual(@as(usize, 1), binding.node.holderCount(&group, 2));
    try testing.expectEqual(@as(u64, 2), binding.counters.holdings_received);
    try testing.expectEqual(@as(u64, 0), binding.counters.holdings_dropped);

    // More groups than a frame keeps: the rest are dropped, and nothing is held past the end.
    binding.frameBegin(1, bench.ns());
    for (0..binding_mod.frame_holdings + 5) |tag| {
        const other: seacast.Have = .initHolding(payload.topicGroup(@splat(@intCast(tag + 100))), .singleton(0), false, false);
        binding.holding(1, control.writeHolding(&other, &string));
    }
    try testing.expectEqual(@as(u64, 5), binding.counters.holdings_dropped);
    binding.frameEnd(1, bench.ns());
    binding.frameEnd(1, bench.ns());
    try testing.expect(!binding.slots[1].frame.touched and binding.slots[1].frame.holdings_len == 0);

    // A frame that never ended is settled when the session's next one begins.
    binding.frameBegin(1, bench.ns());
    binding.holding(1, control.writeHolding(&.initHolding(group, .singleton(3), false, false), &string));
    binding.frameBegin(1, bench.ns());
    try testing.expectEqual(@as(u64, 1), binding.counters.frames_abandoned);
    try testing.expectEqual(@as(usize, 1), binding.node.holderCount(&group, 3));

    // A chunk's ID in an IDONTWANT is its sender's not wanting it.
    var frame: fixture.Frame = undefined;
    const whole = encoded.frame(0, &frame);
    const id = payload.messageId(&binding.codec.chunkId(&encoded.key(), 0, whole));
    binding.holding(1, &id);
    try testing.expectEqual(@as(u64, 1), binding.counters.unwanted_noted);
    binding.holding(1, &(@as([56]u8, @splat(7))));
    try testing.expectEqual(@as(u64, 1), binding.counters.unwanted_noted);
    binding.holding(1, &(@as([50]u8, @splat(7))));
    try testing.expectEqual(@as(u64, 3), binding.counters.strings_ignored);
    binding.frameEnd(1, bench.ns());
    for (0..8) |_| try testing.expect(binding.popPenalty() == null);
}

test "random control strings and chunk bytes leave no state and take no slot" {
    var bench: Bench = undefined;
    try bench.init(devnet(), 2);
    defer bench.deinit();
    const binding = bench.binding;
    var random = std.Random.DefaultPrng.init(0x5eed);
    var part: binding_mod.Node.Rpc = .{};
    var bytes: [control.string_max]u8 = undefined;
    var data: fixture.Data = undefined;
    for (0..4_000) |round| {
        random.random().bytes(&bytes);
        const len = random.random().intRangeAtMost(usize, control.string_min, control.string_max);
        if (round % 3 != 0) bytes[0..4].* = if (round % 2 == 0) "HAVE".* else "WANT".*;
        if (round % 5 != 0) bytes[4] = if (round % 2 == 0) 4 else 1;
        const session: u16 = @intCast(round % 2);
        binding.frameBegin(session, bench.ns());
        binding.offer(session, &part, bytes[0..len], bench.ns());
        binding.want(session, &part, bytes[0..len], bench.ns());
        binding.holding(session, bytes[0..len]);
        binding.takePart(session, &part, bench.ns());
        if (round % 7 == 0) {
            random.random().bytes(data[0..512]);
            try testing.expect(binding.chunk(session, data[0..random.random().intRangeAtMost(usize, 0, 512)], bench.ns()) != .kept);
        }
        binding.frameEnd(session, bench.ns());
        if (round % 64 == 0) {
            bench.turn(10);
            binding.drain();
        }
    }
    try testing.expectEqual(@as(u32, 0), bench.held());
    try testing.expectEqual(@as(u64, 0), binding.counters.chunks_kept);
}
