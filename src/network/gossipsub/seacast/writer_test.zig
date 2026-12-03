const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const Gossipsub = @import("../Gossipsub.zig");
const gossip_test = @import("../gossipsub_seacast_test.zig");
const protobuf = @import("../protobuf.zig");
const varint = @import("../../wire/varint.zig");
const binding_mod = @import("binding.zig");
const control = @import("control.zig");
const envelope_test = @import("envelope_test.zig");
const fixture = @import("fixture.zig");
const net_fixture = @import("net_fixture.zig");
const wire = @import("wire.zig");

const testing = std.testing;
const Net = net_fixture.Net;
const payload = seacast.eth.payload;
const object_type = payload.payload_type;
const segment_topic = "/eth2/01020304/execution_payload_segment/ssz_snappy";
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";
const slot: u64 = 10;

/// Reads every frame on a link with the stock decoder and counts what it bears.
pub const Inspector = struct {
    frames: usize = 0,
    chunks: usize = 0,
    offers: usize = 0,
    wants: usize = 0,
    holdings: usize = 0,
    stock: usize = 0,
    /// Frames that bear both a SEACAST part and another.
    mixed: usize = 0,
    /// A frame or a string the stock decoder or the string readers refuse.
    invalid: usize = 0,
    /// The chunk indices seen, as bits.
    indices: u64 = 0,
    /// Chunk frames to lose, counted from the first seen.
    lose_from: usize = std.math.maxInt(usize),
    lose_count: usize = 0,

    pub fn tap(self: *Inspector) net_fixture.Tap {
        return .{ .context = self, .pass = pass };
    }

    fn pass(context: *anyopaque, frame: []const u8) bool {
        const self: *Inspector = @ptrCast(@alignCast(context));
        self.frames += 1;
        const before = self.chunks;
        self.read(frame) catch {
            self.invalid += 1;
        };
        if (self.chunks == before) return true;
        return !(before >= self.lose_from and before < self.lose_from + self.lose_count);
    }

    fn read(self: *Inspector, frame: []const u8) !void {
        const prefix = try varint.decode(frame);
        if (prefix.length + prefix.value != frame.len) return error.Length;
        var rpc = protobuf.RpcReader.init(frame[prefix.length..]);
        rpc.validator.seacast_ids = true;
        var ours: usize = 0;
        var others: usize = 0;
        for (0..8192) |_| {
            const item = (try rpc.next()) orelse break;
            switch (item) {
                .message => |message| {
                    if (!std.mem.eql(u8, message.topic, segment_topic)) {
                        others += 1;
                        continue;
                    }
                    var bytes: fixture.Frame = undefined;
                    const len = try snappy.raw.uncompress(message.data, &bytes);
                    const parts = payload.split(bytes[0..len]) orelse return error.NotAChunk;
                    self.indices |= @as(u64, 1) << @intCast(parts.index);
                    self.chunks += 1;
                    ours += 1;
                },
                .ihave => |have| {
                    const segment = std.mem.eql(u8, have.topic, segment_topic);
                    var ids = have.ids();
                    while (try ids.next()) |id| {
                        if (!segment) {
                            others += 1;
                        } else if (control.readOffer(object_type, id) != null) {
                            self.offers += 1;
                            ours += 1;
                        } else return error.NotAnOffer;
                    }
                },
                .iwant => |list| {
                    var ids = list.ids();
                    // An ask goes out with no hops: a routed WANT is none of the payload's, and Prysm takes none.
                    while (try ids.next()) |id| {
                        if (id.len == 20) {
                            others += 1;
                        } else if (control.readWant(object_type, id, 0) != null and id.len == control.want_bytes) {
                            self.wants += 1;
                            ours += 1;
                        } else return error.NotAWant;
                    }
                },
                .idontwant => |list| {
                    var ids = list.ids();
                    while (try ids.next()) |id| {
                        if (id.len == 20) {
                            others += 1;
                        } else if (control.readHolding(object_type, id) != null and id[4] == 4) {
                            self.holdings += 1;
                            ours += 1;
                        } else return error.NotAHolding;
                    }
                },
                else => others += 1,
            }
        }
        self.stock += others;
        self.mixed += @intFromBool(ours > 0 and others > 0);
    }
};

pub const Scene = struct {
    net: Net = .{},
    encoded: fixture.Encoded = undefined,
    ghost: u16 = 0,
    rpc: gossip_test.RpcBuilder = .{},
    frame: std.ArrayList(u8) = .empty,

    /// `count` nodes meshed on the segment topic, and a ghost at node 0 that has joined it.
    pub fn init(self: *Scene, count: usize, options: Gossipsub.Options, seed: u64) !void {
        self.* = .{};
        try self.net.init(count, options, slot, 100);
        errdefer self.net.deinit();
        try self.net.subscribe(segment_topic);
        try self.net.subscribe(payload_topic);
        for (0..count) |a| {
            for (a + 1..count) |b| try self.net.connect(a, b);
        }
        self.ghost = try self.net.ghost(0, 0);
        try self.net.settleMesh();
        // An envelope of its slot: a node that has K of its chunks decodes it, and keeps the group.
        const body = try envelope_test.serialized(testing.allocator, slot, @splat(1), 58_000, seed);
        defer testing.allocator.free(body);
        self.encoded = try fixture.Encoded.init(testing.allocator, body, slot, @splat(1));
        try self.rpc.subscribe(segment_topic, true);
        try self.send();
    }

    pub fn deinit(self: *Scene) void {
        self.frame.deinit(testing.allocator);
        self.rpc.deinit();
        self.encoded.deinit(testing.allocator);
        self.net.deinit();
    }

    /// Gives node 0 the RPC built in `rpc` as its ghost's.
    pub fn send(self: *Scene) !void {
        const bytes = try self.rpc.frame(&self.frame);
        try self.net.deliver(0, self.ghost, bytes);
        self.rpc.reset();
    }

    pub fn chunk(self: *Scene, index: u32) !void {
        var data: fixture.Data = undefined;
        try self.rpc.publish(segment_topic, self.encoded.message(index, &data));
        try self.send();
    }

    pub fn binding(self: *Scene, a: usize) *binding_mod.Binding {
        return self.net.nodes[a].seacast.?;
    }

    pub fn accepted(self: *Scene, a: usize, index: u32) bool {
        return self.binding(a).node.accepted(&self.encoded.id(), index);
    }
};

test "what a node pushes on is written by the outbox lane, parses with the stock decoder and is taken by its peers" {
    var scene: Scene = .{};
    try scene.init(3, gossip_test.devnetOptions(), 1);
    defer scene.deinit();
    const net = &scene.net;
    var seen: [2]Inspector = .{ .{}, .{} };
    net.link(0, 1).tap = seen[0].tap();
    net.link(0, 2).tap = seen[1].tap();
    for ([_]usize{ 1, 2 }) |b| {
        try testing.expect(scene.binding(0).related(net.session(0, b).?));
        try testing.expect(scene.binding(b).related(net.session(b, 0).?));
    }

    const count = scene.encoded.k();
    for (0..count) |index| try scene.chunk(@intCast(index));
    try net.pumpFor(40);
    for ([_]usize{ 0, 1, 2 }) |a| {
        for (0..count) |index| try testing.expect(scene.accepted(a, @intCast(index)));
    }
    const sender = scene.binding(0);
    try testing.expect(sender.counters.chunks_sent >= 2 * count);
    try testing.expectEqual(@as(u64, 0), sender.counters.writes_aborted);
    try testing.expectEqual(sender.counters.entries_taken, sender.counters.entries_written + sender.counters.entries_silent);
    for (&seen) |*inspector| {
        try testing.expectEqual(@as(usize, 0), inspector.invalid);
        try testing.expectEqual(@as(usize, 0), inspector.mixed);
        try testing.expect(inspector.chunks >= count);
        try testing.expectEqual((@as(u64, 1) << @intCast(count)) - 1, inspector.indices & ((@as(u64, 1) << @intCast(count)) - 1));
    }
    for (net.nodes[0..3]) |*g| {
        for (g.peers.scores.penalties) |penalties| try testing.expectEqual(@as(u64, 0), penalties);
        for (g.seacast.?.counters.penalties) |penalties| try testing.expectEqual(@as(u64, 0), penalties);
        try testing.expectEqual(@as(u64, 0), g.counters.malformed_rpcs);
        try testing.expectEqual(@as(usize, 0), g.resourceSnapshot().store_entries);
        try testing.expectEqual(@as(usize, 0), g.resourceSnapshot().pending_validations);
    }
    // The length the node charges a write of a chunk is the RPC's, as it was written.
    const stored = sender.node.resolveChunk(&scene.encoded.id(), 0).?;
    try testing.expect(stored.wire_len > 0 and stored.wire_len < stored.frame.len() + 128);
    try testing.expect(stored.wire_len > stored.frame.len());
}

test "an entry not whole on the wire by its deadline disconnects its peer from the node and leaves the stream to the stock timeout" {
    var scene: Scene = .{};
    try scene.init(3, gossip_test.devnetOptions(), 2);
    defer scene.deinit();
    const net = &scene.net;
    const g = &net.nodes[0];
    const sender = scene.binding(0);
    const to_slow = net.session(0, 1).?;
    const slow_core = sender.coreId(to_slow).?;
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();

    net.link(0, 1).credit = 5_000;
    const quiet = net.link(0, 1).written + 5_000;
    try scene.chunk(0);
    try net.pumpFor(4);
    const tx = &g.sessions.rows[to_slow].io.tx;
    try testing.expect(tx.active == .seacast and !tx.ready);
    try testing.expect(sender.writing(to_slow));
    try testing.expect(sender.node.sends.isWriting(slow_core));
    try testing.expectEqual(quiet, net.link(0, 1).written);
    try testing.expect(scene.accepted(2, 0));

    // Nothing else is written into the entry, and the node gives the session no other.
    try scene.chunk(1);
    try net.pumpFor(4);
    try testing.expectEqual(quiet, net.link(0, 1).written);
    try testing.expectEqual(@as(u64, 0), sender.counters.writes_aborted);

    const begun = net.now().millis();
    net.advance(sender.config.write_timeout_ms);
    try net.pumpFor(4);
    try testing.expectEqual(@as(u64, 1), sender.counters.writes_aborted);
    try testing.expectEqual(@as(usize, 0), net.send_timeouts[0]);
    try testing.expect(g.sessions.rows[to_slow].outbound == .live);
    try testing.expect(tx.active == .seacast and tx.seacast_deadline_ms == null);
    try testing.expect(tx.active_deadline_ms.? >= begun -| 8 +| tx.active_send_timeout_ms);
    try testing.expect(!sender.writing(to_slow));
    const again = sender.handleOf(to_slow).?;
    try testing.expect(again.peerId() != slow_core);
    try testing.expect(!sender.node.isLinked(slow_core, object_type));
    try testing.expectEqual(@as(usize, 0), seen.chunks);
    for (g.peers.scores.penalties) |count| try testing.expectEqual(@as(u64, 0), count);

    // The stream is held by the frame begun: the node is told the writer is busy, and
    // takes no entry for the peer it now is.
    const taken = sender.counters.entries_taken;
    try scene.chunk(2);
    try net.pumpFor(20);
    try testing.expect(scene.accepted(2, 2));
    try testing.expect(sender.blocked(to_slow) or !sender.node.hasPending(again));
    try testing.expect(sender.counters.entries_taken - taken <= 4);
    try testing.expectEqual(@as(u64, 1), sender.counters.writes_aborted);
    try testing.expectEqual(quiet, net.link(0, 1).written);
    try testing.expectEqual(@as(usize, 0), g.sessions.ready.len);

    // A peer that takes nothing still meets the stock timeout of an active frame.
    net.advance(tx.active_send_timeout_ms);
    try net.pumpFor(4);
    try testing.expectEqual(@as(usize, 1), net.send_timeouts[0]);
    try testing.expect(g.sessions.rows[to_slow].outbound == .send_timeout);
    try testing.expect(tx.active == .none and !tx.seacast_pending);
    try testing.expectEqual(@as(u64, 1), sender.counters.writes_aborted);
}

test "a peer that reads again after its entry's deadline gets the frame begun whole and the entries after it" {
    var scene: Scene = .{};
    try scene.init(2, gossip_test.devnetOptions(), 6);
    defer scene.deinit();
    const net = &scene.net;
    const g = &net.nodes[0];
    const sender = scene.binding(0);
    const to_peer = net.session(0, 1).?;
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();

    net.link(0, 1).credit = 5_000;
    try scene.chunk(0);
    try net.pumpFor(4);
    try testing.expect(sender.writing(to_peer));
    net.advance(sender.config.write_timeout_ms + 50);
    try net.pumpFor(2);
    try testing.expectEqual(@as(u64, 1), sender.counters.writes_aborted);
    try testing.expect(g.sessions.rows[to_peer].io.tx.active == .seacast);

    net.link(0, 1).credit = null;
    try net.pumpFor(20);
    try testing.expectEqual(@as(usize, 1), seen.chunks);
    try testing.expectEqual(@as(usize, 0), seen.invalid);
    try testing.expect(scene.accepted(1, 0));
    try testing.expect(g.sessions.rows[to_peer].io.tx.active == .none);
    try testing.expect(g.sessions.rows[to_peer].outbound == .live);
    try testing.expectEqual(@as(usize, 0), net.send_timeouts[0]);

    try scene.chunk(1);
    try net.pumpFor(20);
    try testing.expect(scene.accepted(1, 1));
    try testing.expectEqual(@as(u64, 1), sender.counters.writes_aborted);
    for (g.peers.scores.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
}

test "an entry a blocked stream holds up is finished when the stream takes writes again" {
    var scene: Scene = .{};
    try scene.init(2, gossip_test.devnetOptions(), 3);
    defer scene.deinit();
    const net = &scene.net;
    const sender = scene.binding(0);
    const to_peer = net.session(0, 1).?;
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();
    const count = scene.encoded.k();

    net.link(0, 1).credit = 20_000;
    for (0..count) |index| try scene.chunk(@intCast(index));
    try net.pumpFor(4);
    try testing.expect(sender.writing(to_peer));
    try testing.expect(sender.node.sends.isWriting(sender.coreId(to_peer).?));
    try testing.expect(seen.chunks < count);
    net.advance(sender.config.write_timeout_ms / 2);
    net.link(0, 1).credit = null;
    try net.pumpFor(20);
    try testing.expectEqual(@as(u64, 0), sender.counters.writes_aborted);
    try testing.expectEqual(@as(usize, 0), net.send_timeouts[0]);
    try testing.expect(seen.chunks >= count);
    try testing.expectEqual(@as(usize, 0), seen.invalid);
    for (0..count) |index| try testing.expect(scene.accepted(1, @intCast(index)));
    try testing.expect(!sender.writing(to_peer) and !sender.blocked(to_peer));
    try testing.expect(!sender.node.sends.isWriting(sender.coreId(to_peer).?));
}

test "the lane stays inside the turn's output and call budgets and gives the stock lanes their turn" {
    var options = gossip_test.devnetOptions();
    options.output_per_peer = 8 * 1024;
    options.calls_per_peer = 2;
    var scene: Scene = .{};
    try scene.init(2, options, 4);
    defer scene.deinit();
    const net = &scene.net;
    const sender = scene.binding(0);
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();
    const count = scene.encoded.k();
    for (0..count) |index| try scene.chunk(@intCast(index));
    // A stock message for the same peer waits beside the node's entries.
    _ = try net.nodes[0].publish(payload_topic, &(.{7} ** 2_000), net.now());

    var written = net.link(0, 1).written;
    for (0..200) |_| {
        try net.turnOf(0);
        const after = net.link(0, 1).written;
        try testing.expect(after - written <= options.output_per_peer);
        written = after;
        try net.turnOf(1);
        net.advance(1);
        if (seen.chunks >= count and seen.stock > 0) break;
    }
    try testing.expect(seen.chunks >= count);
    try testing.expect(seen.stock > 0);
    try testing.expectEqual(@as(usize, 0), seen.invalid + seen.mixed);
    try testing.expectEqual(@as(u64, 0), sender.counters.writes_aborted);
    for (0..count) |index| try testing.expect(scene.accepted(1, @intCast(index)));
    try testing.expectEqual(@as(usize, 1), net.inboxes[1].count);
}

test "asks past what the buffer holds leave in later segments, each index once" {
    var scene: Scene = .{};
    try scene.init(2, gossip_test.devnetOptions(), 5);
    defer scene.deinit();
    const sender = scene.binding(0);
    const to_peer = scene.net.session(0, 1).?;
    const group = scene.encoded.id();

    var guarded: [binding_mod.write_bytes + 64]u8 = @splat(0x5a);
    const out: *binding_mod.WriteBuffer = guarded[0..binding_mod.write_bytes];
    var every: seacast.FiniteBitmap = .empty;
    for (0..seacast.max_bitmap_bits) |index| _ = every.setChecked(@intCast(index));
    const write = &sender.slots[to_peer].write;
    write.* = .{ .active = true };
    for (0..seacast.max_entry_control) |at| {
        var want: seacast.Want = .initDirect(payload.topicGroup(object_type, @splat(@intCast(at + 1))), every);
        want.standing = at % 2 == 0;
        write.wants.push(want) catch unreachable;
    }
    write.wants.slice()[0].group = group;

    var seen: Inspector = .{};
    var segments: usize = 0;
    for (0..4096) |_| {
        const segment = sender.writeNext(to_peer, out) orelse break;
        segments += 1;
        try testing.expect(segment.start == 0 and segment.end <= binding_mod.write_bytes);
        var at: usize = segment.start;
        for (0..64) |_| {
            if (at == segment.end) break;
            const prefix = try varint.decode(out[at..segment.end]);
            const total = prefix.length + @as(usize, @intCast(prefix.value));
            _ = seen.tap().pass(&seen, out[at..][0..total]);
            at += total;
        }
        try testing.expectEqual(@as(usize, segment.end), at);
    } else return error.TestNeverEnded;
    try testing.expect(std.mem.allEqual(u8, guarded[binding_mod.write_bytes..], 0x5a));
    try testing.expect(segments > 8);
    try testing.expectEqual(@as(usize, seacast.max_entry_control * seacast.max_bitmap_bits), seen.wants);
    try testing.expectEqual(@as(usize, 0), seen.invalid + seen.chunks + seen.offers + seen.holdings);
    try testing.expectEqual(@as(u64, seacast.max_entry_control * seacast.max_bitmap_bits), sender.counters.wants_sent);
    try testing.expect(!sender.writing(to_peer));
}

test "holdings go only to a session that speaks IDONTWANT" {
    var scene: Scene = .{};
    try scene.init(3, gossip_test.devnetOptions(), 6);
    defer scene.deinit();
    const net = &scene.net;
    const old = net.session(0, 1).?;
    const row = &net.nodes[0].sessions.rows[old];
    net.nodes[0].sessions.setOutbound(old, .{ .live = .{ .stream = row.outbound.live.stream, .version = .v1_1 } });
    var seen: [2]Inspector = .{ .{}, .{} };
    net.link(0, 1).tap = seen[0].tap();
    net.link(0, 2).tap = seen[1].tap();
    for (0..scene.encoded.k()) |index| try scene.chunk(@intCast(index));
    try net.pumpFor(40);
    net.advance(800);
    try net.pumpFor(40);
    const sender = scene.binding(0);
    try testing.expectEqual(@as(usize, 0), seen[0].holdings);
    try testing.expect(seen[1].holdings > 0);
    try testing.expect(sender.counters.holdings_unsent > 0);
    try testing.expectEqual(@as(usize, 0), seen[0].invalid + seen[1].invalid);
}

test "an entry is encoded chunk first, then offers, holdings and asks, as whole frames inside the buffer" {
    var scene: Scene = .{};
    try scene.init(2, gossip_test.devnetOptions(), 7);
    defer scene.deinit();
    const sender = scene.binding(0);
    const group = scene.encoded.id();
    var bytes: fixture.Frame = undefined;
    const plain = scene.encoded.frame(3, &bytes);
    const buffer = sender.pool.acquireFrame(plain.len).?;
    defer sender.pool.release(buffer);
    @memcpy(sender.pool.writable(&buffer), plain);

    var entry: binding_mod.Node.Entry = .{ .chunk = sender.codec.read(buffer, 0).? };
    entry.haves.push(.initHolding(group, .singleton(3), false, true)) catch unreachable;
    entry.haves.push(.initOffer(group, .singleton(4))) catch unreachable;
    entry.haves.push(.initOffer(payload.topicGroup(object_type, @splat(9)), .singleton(0))) catch unreachable;
    var want: seacast.Want = .initDirect(group, .singleton(5));
    _ = want.bits.setChecked(6);
    entry.wants.push(want) catch unreachable;
    entry.joins.push(sender.policy.join) catch unreachable;

    inline for (.{ true, false }) |holdings| {
        var guarded: [binding_mod.write_bytes + 64]u8 = @splat(0x5a);
        const out: *binding_mod.WriteBuffer = guarded[0..binding_mod.write_bytes];
        var write: binding_mod.Write = .{ .active = true, .wants = entry.wants };
        var pending: binding_mod.Offers = .{};
        const encoded = sender.encodeEntry(&entry, &write, &pending, out, holdings).?;
        try testing.expectEqual(@as(u8, 1), pending.rpcs);
        try testing.expect(write.wants.isEmpty());
        try testing.expect(std.mem.allEqual(u8, guarded[binding_mod.write_bytes..], 0x5a));

        // Each frame alone, in the order written.
        var kinds: [8]u8 = undefined;
        var frames: usize = 0;
        var at: usize = encoded.start;
        for (0..8) |_| {
            if (at == encoded.end) break;
            const prefix = try varint.decode(out[at..encoded.end]);
            const total = prefix.length + @as(usize, @intCast(prefix.value));
            var seen: Inspector = .{};
            _ = seen.tap().pass(&seen, out[at..][0..total]);
            try testing.expectEqual(@as(usize, 0), seen.invalid + seen.stock);
            kinds[frames] = if (seen.chunks == 1) 'c' else if (seen.offers == 2) 'o' else if (seen.holdings == 1) 'h' else if (seen.wants == 2) 'w' else '?';
            if (frames == 0) {
                try testing.expectEqual(@as(usize, encoded.chunk_len), total);
                try testing.expectEqual(@as(u64, 1 << 3), seen.indices);
            }
            frames += 1;
            at += total;
        }
        try testing.expectEqual(@as(usize, encoded.end), at);
        try testing.expectEqualStrings(if (holdings) "cohw" else "cow", kinds[0..frames]);
    }

    // An entry of a JOIN alone writes nothing.
    var silent: binding_mod.Node.Entry = .{};
    silent.joins.push(sender.policy.join) catch unreachable;
    var out: binding_mod.WriteBuffer = undefined;
    var write: binding_mod.Write = .{ .active = true };
    var pending: binding_mod.Offers = .{};
    const nothing = sender.encodeEntry(&silent, &write, &pending, &out, true).?;
    try testing.expect(nothing.start == nothing.end and nothing.chunk_len == 0);
    try testing.expectEqual(@as(u8, 0), pending.rpcs);
}

test "the offers of entries past a heartbeat's RPCs wait, a group's as one, and go out in one RPC after the heartbeat" {
    var scene: Scene = .{};
    try scene.init(2, gossip_test.devnetOptions(), 8);
    defer scene.deinit();
    const net = &scene.net;
    const g = &net.nodes[0];
    const sender = scene.binding(0);
    const to_peer = net.session(0, 1).?;
    var seen: Inspector = .{};
    net.link(0, 1).tap = seen.tap();
    try net.pumpFor(4);
    const frames = seen.frames;
    const pending = &sender.slots[to_peer].offers;
    pending.* = .{};
    const limit = binding_mod.offer_rpcs_per_heartbeat;

    // Entries of one offer each, of two groups, more than the heartbeat has RPCs for.
    const groups = [_]seacast.GroupId{ payload.topicGroup(object_type, @splat(7)), payload.topicGroup(object_type, @splat(8)) };
    var out: binding_mod.WriteBuffer = undefined;
    var write: binding_mod.Write = .{ .active = true };
    const count: usize = limit + 6;
    for (0..count) |at| {
        var entry: binding_mod.Node.Entry = .{};
        entry.haves.push(.initOffer(groups[at % 2], .singleton(@intCast(at)))) catch unreachable;
        const encoded = sender.encodeEntry(&entry, &write, pending, &out, true).?;
        try testing.expectEqual(at < limit, encoded.end > encoded.start);
    }
    try testing.expectEqual(limit, pending.rpcs);
    try testing.expectEqual(@as(u8, 2), pending.held_len);
    try testing.expectEqual(@as(u64, 6), sender.counters.offers_held);
    try testing.expect(!sender.offersDue(to_peer));

    // Nothing more of them is written before the heartbeat.
    try net.pumpFor(4);
    try testing.expectEqual(@as(usize, 0), seen.offers);
    net.advance(g.options.heartbeat_interval_ms);
    try net.pumpFor(4);
    try testing.expectEqual(@as(usize, 2), seen.offers);
    try testing.expectEqual(@as(u8, 0), pending.held_len);
    try testing.expectEqual(@as(u8, 1), pending.rpcs);
    try testing.expectEqual(@as(usize, 0), seen.invalid);
    try testing.expectEqual(@as(usize, 0), g.sessions.ready.len);
    try testing.expect(seen.frames > frames);
    // The receiver has every index that waited, each group's in its one string.
    const receiver = scene.binding(1);
    try testing.expectEqual(@as(u64, 2), receiver.counters.offers_received);
    sender.audit();
}
