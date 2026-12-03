const std = @import("std");
const Gossipsub = @import("Gossipsub.zig");
const constants = @import("constants.zig");
const test_support = @import("test_support.zig");
const topic_fixture = @import("topic_fixture.zig");
const topic_mod = @import("topic.zig");
const seacast_config = @import("seacast/config.zig");
const seacast_control = @import("seacast/control.zig");
const Now = @import("../types.zig").Now;
const wire = @import("../wire/protobuf.zig");

const testing = std.testing;
const digest = [4]u8{ 1, 2, 3, 4 };
const segment_topic = "/eth2/01020304/execution_payload_segment/ssz_snappy";
const payload_topic = "/eth2/01020304/execution_payload/ssz_snappy";

pub const enabled: seacast_config.Config = .{
    .uplink_bps = 50_000_000,
    .clock = .{ .genesis_time_sec = 1_000, .slot_duration_ms = 6_000, .slots_per_epoch = 8 },
    .deferred_chunks = 8,
    .unverified_chunks = 4,
    .body_slots = 2,
};

const segment_policy = [_]@import("topic_policy.zig").Boundary{topic_fixture.segments(digest)};

pub fn enabledOptions() Gossipsub.Options {
    return .{ .random_seed = 1, .connected_capacity = 4, .topic_policy = &segment_policy, .seacast = enabled };
}

fn nowAt(ms: u64) Now {
    return Now.fromMilliseconds(.{ .mono_ms = ms, .unix_s = 1 });
}

fn idontwantRpc(out: []u8, id: []const u8) []const u8 {
    var writer = wire.Writer.init(out);
    const list = wire.bytesFieldSize(1, id.len);
    writer.tag(3, wire.wire_len);
    writer.varint(wire.bytesFieldSize(5, list));
    writer.tag(5, wire.wire_len);
    writer.varint(list);
    writer.bytesField(1, id);
    return writer.written();
}

test "the segment topic exists only with the SEACAST option and the option only with the topic" {
    try testing.expect(topic_mod.Name.parse("execution_payload_segment").?.kind == .execution_payload_segment);
    try testing.expect(topic_mod.Name.parse("execution_payload").?.kind == .execution_payload);
    try testing.expect(topic_mod.Name.parse("execution_payload_segment_0") == null);
    try testing.expect(topic_mod.parseCanonical(segment_topic).?.name.kind == .execution_payload_segment);

    var off = try test_support.init(testing.allocator, .{ .random_seed = 1 });
    defer off.deinit();
    try testing.expect(off.overlay.namespace.lookup(segment_topic) == null);
    try testing.expect(off.overlay.namespace.lookup(payload_topic) != null);
    try testing.expectError(error.InvalidTopic, test_support.subscribe(&off, segment_topic));
    const peer = test_support.addPeer(&off, .{ .index = 0, .generation = 1 }, .v1_2).?;
    try testing.expect(off.overlay.peerSubscription(&off.overlayContext(0), peer.index, segment_topic, true) == null);
    for (off.overlay.rows) |*row| try testing.expect(row.kind != .execution_payload_segment);

    try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, .{ .random_seed = 1, .topic_policy = &.{topic_fixture.segments(digest)} }));
    try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, .{ .random_seed = 1, .topic_policy = &.{topic_fixture.bytes(digest)}, .seacast = enabled }));
    for ([_]u64{ 0, seacast_config.uplink_bps_min - 1, seacast_config.uplink_bps_max + 1 }) |uplink_bps| {
        var options = enabledOptions();
        options.seacast.?.uplink_bps = uplink_bps;
        try testing.expectError(error.InvalidLimits, Gossipsub.init(testing.failing_allocator, options));
    }

    var on = try Gossipsub.init(testing.allocator, enabledOptions());
    defer on.deinit();
    try testing.expectEqual(off.overlay.rows.len + 1, on.overlay.rows.len);
    try testing.expect(on.overlay.namespace.lookup(segment_topic).?.kind == .execution_payload_segment);
    try test_support.subscribe(&on, segment_topic);
    try testing.expect(on.overlay.subscribed(on.overlay.findTopic(segment_topic).?));
}

test "a segment message never enters stock validation, history or the sink" {
    var g = try Gossipsub.init(testing.allocator, enabledOptions());
    defer g.deinit();
    var inbox: test_support.Inbox = .{};
    defer inbox.deinit();
    inbox.attach(&g);
    try test_support.subscribe(&g, segment_topic);
    try test_support.subscribe(&g, payload_topic);
    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
    const before = g.resourceSnapshot();
    var frame: [200]u8 = @splat(0xab);
    var compressed: [512]u8 = undefined;
    const n = try @import("snappy").raw.compress(&frame, &compressed);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer.index, .{ .data = compressed[0..n], .topic = segment_topic }, nowAt(10)));
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer.index, .{ .data = "not snappy", .topic = segment_topic }, nowAt(10)));
    const binding = g.seacast.?;
    defer binding.audit();
    try testing.expectEqual(@as(u64, 2), binding.counters.chunks_received);
    try testing.expectEqual(@as(u64, 2), binding.counters.chunks_malformed);
    try testing.expectEqual(@as(usize, 0), inbox.count);
    try testing.expectEqual(before.store_entries, g.resourceSnapshot().store_entries);
    try testing.expectEqual(before.pending_validations, g.resourceSnapshot().pending_validations);
    try testing.expectEqual(@as(f64, 2), test_support.invalidDeliveries(&g));
    try testing.expectEqual(@as(f64, 2), g.peers.scores.topics[@as(usize, g.logical(peer.index).index) * g.peers.scores.topic_params.len + binding.topic].invalid);
    for ([_][20]u8{ topic_mod.validMessageId(segment_topic, &frame, g.options.message_id_policy), topic_mod.invalidMessageId(segment_topic, "not snappy", g.options.message_id_policy) }) |id| {
        try testing.expect(!g.messages.known(id, 10));
    }
    try testing.expectError(error.UnknownTopic, g.publish(segment_topic, &frame, nowAt(11)));
    try testing.expectEqual(before.store_entries, g.resourceSnapshot().store_entries);

    frame[0] = 1;
    const m = try @import("snappy").raw.compress(&frame, &compressed);
    try testing.expectEqual(@as(?usize, 1), test_support.receiveMessage(&g, peer.index, .{ .data = compressed[0..m], .topic = payload_topic }, nowAt(12)));
    try testing.expectEqual(@as(u64, 2), binding.counters.chunks_received);
}

test "a control string is a schema error unless SEACAST is enabled" {
    var holding: [seacast_control.string_max]u8 = @splat(0);
    holding[0..5].* = "HAVE\x04".*;
    var bytes: [256]u8 = undefined;
    const rpc = idontwantRpc(&bytes, &holding);
    const stock: [constants.message_id_length]u8 = @splat(1);
    var stock_bytes: [64]u8 = undefined;
    const stock_rpc = idontwantRpc(&stock_bytes, &stock);

    inline for (.{ false, true }) |on| {
        var g = if (on) try Gossipsub.init(testing.allocator, enabledOptions()) else try test_support.init(testing.allocator, .{ .random_seed = 1 });
        defer g.deinit();
        const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
        const io = &g.sessions.rows[peer.index].io;
        try testing.expectEqual(on, io.seacast_ids);
        var count: usize = 0;
        var items: usize = 16;
        io.startRpc(stock_rpc);
        try testing.expect(try test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        io.rpc = null;
        io.startRpc(rpc);
        if (on) {
            try testing.expect(try test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        } else {
            try testing.expectError(error.LengthLimit, test_support.processRpc(&g, peer.index, nowAt(5), &count, &items));
        }
        io.rpc = null;
        io.startSession();
        try testing.expectEqual(on, io.seacast_ids);
    }
}

const Pair = @import("test_pair.zig").Pair;
const object_type = @import("seacast").eth.payload.payload_type;

fn pumpMany(pair: *Pair, count: usize) !void {
    for (0..count) |_| {
        try pair.pumpOnce();
        inline for (.{ pair.shared.client.gossipsub, pair.shared.server.gossipsub }) |g| {
            if (g.seacast) |binding| binding.audit();
        }
    }
}

test "with the option off no SEACAST state exists" {
    var pair: Pair = .{};
    try pair.init();
    defer pair.deinit();
    try pair.connectMesh();
    inline for (.{ pair.shared.client.gossipsub, pair.shared.server.gossipsub }) |g| {
        try testing.expect(g.seacast == null);
        try testing.expect(g.overlayContext(0).seacast == null);
        try testing.expect(g.options.seacast == null);
        try testing.expect(g.overlay.namespace.lookup(segment_topic) == null);
    }
}

test "a segment topic mesh change is the node's relation on both ends and its end removes it" {
    var pair: Pair = .{};
    try pair.initOpts(enabledOptions(), enabledOptions());
    defer pair.deinit();
    const client = pair.shared.client.gossipsub;
    const server = pair.shared.server.gossipsub;
    const client_binding = client.seacast.?;
    const server_binding = server.seacast.?;
    defer {
        client_binding.audit();
        server_binding.audit();
    }
    const to_server = client.sessions.find(pair.shared.handles.client).?;
    const to_client = server.sessions.find(pair.shared.handles.server).?;
    const topic = client.overlay.namespace.lookup(segment_topic).?.ordinal;
    try testing.expectEqual(topic, client_binding.topic);
    const server_core = client_binding.coreId(to_server).?;
    const client_core = server_binding.coreId(to_client).?;
    var expected: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(&server.peers.rows[server.logical(to_client).index].identity.bytes, &expected, .{});
    try testing.expectEqualSlices(u8, &expected, &server_binding.mirror.nodeId(client_core));

    try test_support.subscribe(client, payload_topic);
    try test_support.subscribe(server, payload_topic);
    try pumpMany(&pair, 20);
    pair.shared.pair.advance(constants.heartbeat_interval_ms + 1);
    try pumpMany(&pair, 20);
    try testing.expect(client.overlay.inMesh(client.overlay.findTopic(payload_topic).?, to_server));
    try testing.expect(!client_binding.node.isLinked(server_core, object_type) and !client_binding.related(to_server));

    try test_support.subscribe(client, segment_topic);
    try test_support.subscribe(server, segment_topic);
    try pumpMany(&pair, 20);
    try testing.expect(client_binding.node.isLinked(server_core, object_type));
    try testing.expect(server_binding.node.isLinked(client_core, object_type));
    pair.shared.pair.advance(constants.heartbeat_interval_ms + 1);
    try pumpMany(&pair, 20);
    try testing.expect(client.overlay.inMesh(topic, to_server) and server.overlay.inMesh(topic, to_client));
    try testing.expect(client_binding.related(to_server) and server_binding.related(to_client));
    try testing.expectEqual(@as(u64, 1), client_binding.counters.relations_added);
    try testing.expectEqual(@as(u64, 1), server_binding.counters.joins);

    try test_support.unsubscribe(client, segment_topic);
    try pumpMany(&pair, 20);
    try testing.expect(!client.overlay.inMesh(topic, to_server) and !server.overlay.inMesh(topic, to_client));
    try testing.expect(!client_binding.related(to_server) and !server_binding.related(to_client));
    try testing.expect(!server_binding.node.isLinked(client_core, object_type));
    try testing.expect(client_binding.node.isLinked(server_core, object_type));
    try testing.expectEqual(@as(u64, 1), server_binding.counters.leaves);
    try testing.expectEqual(@as(u64, 1), server_binding.counters.relations_removed);

    server.connectionClosed(pair.shared.handles.server);
    try testing.expect(server_binding.coreId(to_client) == null);
    try testing.expectEqual(@as(u64, 1), server_binding.counters.peers_closed);
}

test "an idle pair with SEACAST enabled waits for its timers" {
    var pair: Pair = .{};
    try pair.initOpts(enabledOptions(), enabledOptions());
    defer pair.deinit();
    const client = pair.shared.client.gossipsub;
    const server = pair.shared.server.gossipsub;
    try test_support.subscribe(client, segment_topic);
    try test_support.subscribe(server, segment_topic);
    try pumpMany(&pair, 20);
    var waited: usize = 0;
    for (0..400) |_| {
        try pumpMany(&pair, 1);
        const now = pair.shared.pair.now.monotonic;
        var next = client.seacast.?.schedule().merge(server.seacast.?.schedule());
        if (next.runnable) continue;
        try testing.expect(next.deadline.?.compare(.gt, now));
        next = next.merge(client.schedule()).merge(server.schedule());
        if (next.runnable) continue;
        const wait_ms: u64 = @intCast(@divTrunc(now.durationTo(next.deadline.?).raw.nanoseconds + std.time.ns_per_ms - 1, std.time.ns_per_ms));
        try testing.expect(wait_ms > 0);
        pair.shared.pair.advance(wait_ms);
        waited += 1;
    }
    try testing.expect(waited >= 80);
    try testing.expect(pair.shared.pair.now.millis() >= 1_000 + 80 * constants.heartbeat_interval_ms / 2);
    const to_server = client.sessions.find(pair.shared.handles.client).?;
    try testing.expectEqual(client.overlay.inMesh(client.seacast.?.topic, to_server), client.seacast.?.related(to_server));
    try testing.expectEqual(client.seacast.?.counters.relations_added, client.seacast.?.counters.relations_removed + @intFromBool(client.seacast.?.related(to_server)));
}

const seacast = @import("seacast");
const seacast_fixture = @import("seacast/fixture.zig");
const seacast_inbound = @import("seacast/inbound.zig");
const mirror_test = @import("seacast/chain_mirror_test.zig");
const score_mod = @import("score.zig");
const PenaltyReason = seacast.PenaltyReason;

/// The sample `ms` into `slot` of the fixture's clock.
pub fn inSlot(slot: u64, ms: u64) Now {
    const clock = enabled.clock;
    const unix_ms = clock.genesis_time_sec * 1000 + slot * clock.slot_duration_ms + ms;
    return mirror_test.nowAt(50_000 + slot * clock.slot_duration_ms + ms, unix_ms);
}

pub fn devnetOptions() Gossipsub.Options {
    var options = enabledOptions();
    options.seacast.?.domain = .devnet_first_seen;
    return options;
}

/// One RPC in the making, in any order of its parts.
pub const RpcBuilder = struct {
    rpc: std.ArrayList(u8) = .empty,
    control: std.ArrayList(u8) = .empty,
    scratch: std.ArrayList(u8) = .empty,

    pub fn deinit(self: *RpcBuilder) void {
        self.rpc.deinit(testing.allocator);
        self.control.deinit(testing.allocator);
        self.scratch.deinit(testing.allocator);
    }

    fn varint(out: *std.ArrayList(u8), value: usize) !void {
        var rest = value;
        while (rest >= 0x80) : (rest >>= 7) try out.append(testing.allocator, @intCast(rest & 0x7f | 0x80));
        try out.append(testing.allocator, @intCast(rest));
    }

    fn field(out: *std.ArrayList(u8), number: u8, value: []const u8) !void {
        try out.append(testing.allocator, number << 3 | 2);
        try varint(out, value.len);
        try out.appendSlice(testing.allocator, value);
    }

    pub fn subscribe(self: *RpcBuilder, topic: []const u8, on: bool) !void {
        self.scratch.clearRetainingCapacity();
        try self.scratch.appendSlice(testing.allocator, &.{ 1 << 3, @intFromBool(on) });
        try field(&self.scratch, 2, topic);
        try field(&self.rpc, 1, self.scratch.items);
    }

    /// The RPC so far as a frame: its length ahead of it.
    pub fn frame(self: *RpcBuilder, out: *std.ArrayList(u8)) ![]const u8 {
        const rpc = try self.bytes();
        out.clearRetainingCapacity();
        try varint(out, rpc.len);
        try out.appendSlice(testing.allocator, rpc);
        return out.items;
    }

    pub fn publish(self: *RpcBuilder, topic: []const u8, data: []const u8) !void {
        self.scratch.clearRetainingCapacity();
        try field(&self.scratch, 2, data);
        try field(&self.scratch, 4, topic);
        try field(&self.rpc, 2, self.scratch.items);
    }

    /// An IHAVE (1) with its topic, an IWANT (2) or an IDONTWANT (5).
    pub fn list(self: *RpcBuilder, number: u8, topic: ?[]const u8, ids: []const []const u8) !void {
        self.scratch.clearRetainingCapacity();
        if (topic) |name| try field(&self.scratch, 1, name);
        for (ids) |id| try field(&self.scratch, if (topic != null) 2 else 1, id);
        try field(&self.control, number, self.scratch.items);
    }

    /// The control parts so far become one control message of the RPC.
    pub fn bytes(self: *RpcBuilder) ![]const u8 {
        if (self.control.items.len > 0) try field(&self.rpc, 3, self.control.items);
        self.control.clearRetainingCapacity();
        return self.rpc.items;
    }

    pub fn reset(self: *RpcBuilder) void {
        self.rpc.clearRetainingCapacity();
        self.control.clearRetainingCapacity();
    }
};

/// Hands `bytes` to `index`'s session as one whole RPC, as the read path does.
pub fn receiveRpc(g: *Gossipsub, index: u16, rpc: []const u8, now: Now) !void {
    const io = &g.sessions.rows[index].io;
    io.startRpc(rpc);
    defer io.rpc = null;
    var count: usize = 0;
    for (0..4096) |_| {
        var items: usize = g.options.items_per_peer;
        if (try test_support.processRpc(g, index, now, &count, &items)) break;
    } else return error.RpcNotFinished;
    if (g.seacast) |binding| seacast_inbound.frameEnd(g, binding, index, now.nanos());
}

fn joinSegment(g: *Gossipsub, index: u16) void {
    _ = g.overlay.peerSubscription(&g.overlayContext(g.last_now_ms), index, segment_topic, true);
}

fn noScore(g: *Gossipsub) !void {
    for (g.peers.scores.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    try testing.expectEqual(@as(f64, 0), test_support.invalidDeliveries(g));
    try testing.expectEqual(@as(u64, 0), g.counters.malformed_rpcs);
}

const Fixture = struct {
    g: Gossipsub,
    encoded: seacast_fixture.Encoded,
    now: Now,
    peers: [3]u16,

    fn init(self: *Fixture, seed: u64) !void {
        self.g = try Gossipsub.init(testing.allocator, devnetOptions());
        errdefer self.g.deinit();
        try test_support.subscribe(&self.g, segment_topic);
        try test_support.subscribe(&self.g, payload_topic);
        self.now = inSlot(10, 100);
        self.g.last_now_ms = self.now.millis();
        self.g.seacast.?.advance(self.now);
        for (&self.peers, 0..) |*peer, at| {
            peer.* = test_support.addPeer(&self.g, .{ .index = @intCast(at), .generation = 1 }, .v1_2).?.index;
            joinSegment(&self.g, peer.*);
        }
        const body = try envelope_test.serialized(testing.allocator, 10, @splat(1), 58_000, seed);
        defer testing.allocator.free(body);
        self.encoded = try seacast_fixture.Encoded.init(testing.allocator, body, 10, @splat(1));
    }

    fn deinit(self: *Fixture) void {
        self.g.seacast.?.audit();
        self.encoded.deinit(testing.allocator);
        self.g.deinit();
    }

    fn chunk(self: *Fixture, peer: usize, index: u32) !void {
        var data: seacast_fixture.Data = undefined;
        try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&self.g, self.peers[peer], .{ .data = self.encoded.message(index, &data), .topic = segment_topic }, self.now));
    }
};

test "segment-topic control is not counted against the stock per-heartbeat quotas" {
    var f: Fixture = undefined;
    try f.init(1);
    defer f.deinit();
    const g = &f.g;
    const binding = g.seacast.?;
    const io = &g.sessions.rows[f.peers[1]].io;
    try f.chunk(0, 0);
    const group = f.encoded.id();
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    var string: [seacast_control.string_max]u8 = undefined;

    const offer: seacast.Have = .initOffer(group, .singleton(1));
    for (0..constants.max_ihave_per_heartbeat + 5) |round| {
        rpc.reset();
        try rpc.list(1, segment_topic, &.{seacast_control.writeOffer(&offer, &string)});
        try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
        try testing.expectEqual(@as(u64, round + 1), binding.counters.offers_received);
        try testing.expectEqual(@as(u16, 0), io.ihave_recv);
    }
    const stock: [20]u8 = @splat(3);
    rpc.reset();
    try rpc.list(1, payload_topic, &.{&stock});
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    try testing.expectEqual(@as(u16, 1), io.ihave_recv);
    try testing.expectEqual(@as(u64, constants.max_ihave_per_heartbeat + 5), binding.counters.offers_received);

    var ids: [603][]const u8 = undefined;
    var holdings: [600][seacast_control.string_max]u8 = undefined;
    for (ids[0..600], &holdings, 0..) |*id, *bytes, at| {
        const holding: seacast.Have = .initHolding(group, .singleton(@intCast(at % 8)), false, false);
        id.* = seacast_control.writeHolding(&holding, bytes);
    }
    const stock_ids = [_][20]u8{ @splat(4), @splat(5), @splat(6) };
    for (ids[600..], &stock_ids) |*id, *bytes| id.* = bytes;
    rpc.reset();
    try rpc.list(5, null, &ids);
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    try testing.expectEqual(@as(u64, 600), binding.counters.holdings_received);
    try testing.expectEqual(@as(u16, 3), io.idontwant_recv);
    for (&stock_ids) |id| try testing.expect(g.sessions.suppresses(f.peers[1], id, f.now.millis()));

    var wants: [100][seacast_control.want_bytes]u8 = undefined;
    const want: seacast.Want = .initDirect(group, .empty);
    for (ids[0..100], &wants, 0..) |*id, *bytes, at| {
        bytes.* = seacast_control.writeWant(&want, @intCast(at % 8));
        id.* = bytes;
    }
    for (ids[100..103], &stock_ids) |*id, *bytes| id.* = bytes;
    const before = g.iwant_outcomes;
    rpc.reset();
    try rpc.list(2, null, ids[0..103]);
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    try testing.expectEqual(@as(u64, 100), binding.counters.wants_received);
    var served: u64 = 0;
    for (g.iwant_outcomes, before) |after, earlier| served += after - earlier;
    try testing.expectEqual(@as(u64, 3), served);
    try noScore(g);
}

test "an RPC's holdings reach the node after its asks, whatever their order on the wire" {
    var f: Fixture = undefined;
    try f.init(2);
    defer f.deinit();
    const g = &f.g;
    const binding = g.seacast.?;
    try f.chunk(0, 0);
    const group = f.encoded.id();
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    var string: [seacast_control.string_max]u8 = undefined;
    const holding: seacast.Have = .initHolding(group, .singleton(0), false, false);
    const want: seacast.Want = .initDirect(group, .empty);
    const ask = seacast_control.writeWant(&want, 0);
    const claimed = @intFromEnum(PenaltyReason.asked_for_claimed_chunk);

    try rpc.list(5, null, &.{seacast_control.writeHolding(&holding, &string)});
    try rpc.list(2, null, &.{&ask});
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    seacast_inbound.drain(g, binding);
    try testing.expectEqual(@as(u64, 0), binding.counters.penalties[claimed]);
    try testing.expectEqual(@as(usize, 1), binding.node.holderCount(&group, 0));

    // The holding is on record now: the same ask in a later RPC is of a chunk its asker claimed.
    rpc.reset();
    try rpc.list(2, null, &.{&ask});
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    seacast_inbound.drain(g, binding);
    try testing.expectEqual(@as(u64, 1), binding.counters.penalties[claimed]);
    try noScore(g);
}

test "an RPC in Prysm's packing is taken whole: one RPC, WANT version 1, chunk IDs in control" {
    var f: Fixture = undefined;
    try f.init(3);
    defer f.deinit();
    const g = &f.g;
    const binding = g.seacast.?;
    try f.chunk(0, 0);
    const group = f.encoded.id();
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    var offer_bytes: [seacast_control.string_max]u8 = undefined;
    var holding_bytes: [seacast_control.string_max]u8 = undefined;
    var data: seacast_fixture.Data = undefined;
    var frame: seacast_fixture.Frame = undefined;
    const chunk_id = seacast.eth.payload.messageId(&binding.codec.chunkId(&f.encoded.key(), 0, f.encoded.frame(0, &frame)));
    var want_v1: [seacast_control.want_v1_bytes]u8 = undefined;
    want_v1[0..5].* = "WANT\x01".*;
    want_v1[5..37].* = f.encoded.key();
    std.mem.writeInt(u32, want_v1[37..41], 0, .little);

    try rpc.publish(segment_topic, f.encoded.message(1, &data));
    try rpc.list(1, segment_topic, &.{ seacast_control.writeOffer(&.initOffer(group, .singleton(2)), &offer_bytes), &chunk_id });
    try rpc.list(2, null, &.{ &want_v1, &chunk_id });
    try rpc.list(5, null, &.{ seacast_control.writeHolding(&.initHolding(group, .singleton(1), false, false), &holding_bytes), &chunk_id });
    try receiveRpc(g, f.peers[1], try rpc.bytes(), f.now);
    seacast_inbound.drain(g, binding);

    try testing.expect(binding.node.accepted(&group, 1));
    try testing.expectEqual(@as(u64, 1), binding.counters.offers_received);
    try testing.expectEqual(@as(u64, 1), binding.counters.wants_received);
    try testing.expectEqual(@as(u64, 1), binding.counters.holdings_received);
    try testing.expectEqual(@as(u64, 2), binding.counters.strings_ignored);
    try testing.expectEqual(@as(u64, 1), binding.counters.unwanted_noted);
    for (binding.counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    try testing.expectEqual(@as(u16, 0), g.sessions.rows[f.peers[1]].io.ihave_recv);
    try testing.expectEqual(@as(u16, 0), g.sessions.rows[f.peers[1]].io.idontwant_recv);
    try noScore(g);
    var answered = false;
    const asker = binding.handleOf(f.peers[1]).?;
    for (0..8) |_| switch (binding.node.nextToSend(asker, binding.clock_ns, binding.catalog())) {
        .send => |*entry| if (entry.chunk) |*chunk| {
            answered = answered or (chunk.index == 0 and entry.solicited);
        },
        .again => {},
        .wait, .empty => break,
    };
    try testing.expect(answered);
}

test "a flood of holdings is bounded by the frame's groups and leaves the stock quota whole" {
    var f: Fixture = undefined;
    try f.init(4);
    defer f.deinit();
    const g = &f.g;
    const binding = g.seacast.?;
    const io = &g.sessions.rows[f.peers[2]].io;
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    const per_list = constants.max_iwant_ids_per_rpc;
    const strings = try testing.allocator.alloc([seacast_control.holding_fixed + 1]u8, per_list);
    defer testing.allocator.free(strings);
    const ids = try testing.allocator.alloc([]const u8, per_list);
    defer testing.allocator.free(ids);
    for (0..3) |list| {
        for (strings, ids, 0..) |*bytes, *id, at| {
            bytes.* = @splat(0);
            bytes[0..5].* = "HAVE\x04".*;
            std.mem.writeInt(u32, bytes[5..9], @intCast(list * per_list + at), .little);
            bytes[seacast_control.holding_fixed] = 1;
            id.* = bytes;
        }
        try rpc.list(5, null, ids);
    }
    const before = binding.counters;
    try receiveRpc(g, f.peers[2], try rpc.bytes(), f.now);
    seacast_inbound.drain(g, binding);
    try testing.expectEqual(@as(u64, 3 * per_list), binding.counters.holdings_received - before.holdings_received);
    try testing.expectEqual(@as(u64, 3 * per_list - 8), binding.counters.holdings_dropped);
    try testing.expectEqual(@as(u16, 0), io.idontwant_recv);
    try testing.expect(!binding.slots[f.peers[2]].frame.touched);
    binding.audit();

    const stock: [20]u8 = @splat(8);
    rpc.reset();
    try rpc.list(5, null, &.{&stock});
    try receiveRpc(g, f.peers[2], try rpc.bytes(), f.now);
    try testing.expectEqual(@as(u16, 1), io.idontwant_recv);
    try testing.expect(g.sessions.suppresses(f.peers[2], stock, f.now.millis()));
    try noScore(g);
}

test "the segment topic's mesh is not scored for what it delivers" {
    var options = devnetOptions();
    options.score_params.topic = .{};
    var g = try Gossipsub.init(testing.allocator, options);
    defer g.deinit();
    try test_support.subscribe(&g, segment_topic);
    try test_support.subscribe(&g, payload_topic);
    const segment = g.overlay.findTopic(segment_topic).?;
    const whole = g.overlay.findTopic(payload_topic).?;
    const scored = g.peers.scores.topic_params[whole];
    const params = g.peers.scores.topic_params[segment];
    try testing.expect(scored.mesh_delivery_weight < 0 and scored.mesh_delivery_threshold > 0 and scored.mesh_failure_weight < 0);
    try testing.expectEqual(@as(f64, 0), params.mesh_delivery_weight);
    try testing.expectEqual(@as(f64, 0), params.mesh_delivery_threshold);
    try testing.expectEqual(@as(f64, 0), params.mesh_failure_weight);
    try testing.expectEqual(scored.invalid_weight, params.invalid_weight);
    try testing.expectEqual(scored.weight, params.weight);

    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
    const row = g.logical(peer.index).index;
    inline for (.{ segment, whole }) |topic| g.peers.scores.graft(row, topic, 1_000);
    const later = 1_000 + scored.mesh_delivery_activation_ms + 60_000;
    var breakdown: [constants.topics_cap]score_mod.TopicWeights = undefined;
    var out: score_mod.Breakdown = .{ .topics = breakdown[0..g.peers.scores.topic_params.len] };
    _ = g.peers.snapshotWeights(g.logical(peer.index), later, &out);
    try testing.expect(out.topics[whole].p3 < 0);
    try testing.expectEqual(@as(f64, 0), out.topics[segment].p3);
    g.peers.scores.prune(row, segment, later);
    g.peers.scores.prune(row, whole, later);
    _ = g.peers.snapshotWeights(g.logical(peer.index), later + 1, &out);
    try testing.expect(out.topics[whole].p3b < 0);
    try testing.expectEqual(@as(f64, 0), out.topics[segment].p3b);
}

test "with the option off a segment message is of no topic and nothing of SEACAST is reachable" {
    var g = try test_support.init(testing.allocator, .{ .random_seed = 1 });
    defer g.deinit();
    var inbox: test_support.Inbox = .{};
    defer inbox.deinit();
    inbox.attach(&g);
    try test_support.subscribe(&g, payload_topic);
    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?;
    const before = g.resourceSnapshot();
    var frame: [200]u8 = @splat(0xab);
    var compressed: [512]u8 = undefined;
    const n = try @import("snappy").raw.compress(&frame, &compressed);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer.index, .{ .data = compressed[0..n], .topic = segment_topic }, nowAt(10)));
    try testing.expectError(error.UnknownTopic, g.publish(segment_topic, &frame, nowAt(11)));
    try testing.expectEqual(before.store_entries, g.resourceSnapshot().store_entries);
    try testing.expectEqual(before.pending_validations, g.resourceSnapshot().pending_validations);
    try testing.expectEqual(@as(usize, 0), inbox.count);
    try testing.expect(g.seacast == null);
    try noScore(&g);
    for (g.peers.scores.topic_params) |params| try testing.expectEqual(g.options.score_params.topic, params);
}

const quic_support = @import("../quic/test_support.zig");

/// The devnet options on a slot clock that reads slot 10 at the QUIC pair's wall time.
pub fn quicOptions() Gossipsub.Options {
    var options = devnetOptions();
    options.seacast.?.clock.genesis_time_sec = @intCast(quic_support.now_unix - 60);
    return options;
}

const QuicScene = struct {
    pair: Pair = .{},
    encoded: seacast_fixture.Encoded = undefined,
    to_server: u16 = 0,
    to_client: u16 = 0,
    /// A session row of the client's binding with no gossipsub session: a peer the test speaks for.
    source: u16 = 0,

    fn init(self: *QuicScene, stream_window: ?u64, seed: u64) !void {
        try self.initClient(quicOptions(), stream_window, seed);
    }

    fn initClient(self: *QuicScene, client_options: Gossipsub.Options, stream_window: ?u64, seed: u64) !void {
        self.* = .{};
        try self.pair.initWindow(client_options, quicOptions(), stream_window);
        errdefer self.pair.deinit();
        const client = self.pair.shared.client.gossipsub;
        const server = self.pair.shared.server.gossipsub;
        self.to_server = client.sessions.find(self.pair.shared.handles.client).?;
        self.to_client = server.sessions.find(self.pair.shared.handles.server).?;
        try test_support.subscribe(client, segment_topic);
        try test_support.subscribe(server, segment_topic);
        try pumpMany(&self.pair, 20);
        self.pair.shared.pair.advance(constants.heartbeat_interval_ms + 1);
        try pumpMany(&self.pair, 20);
        try testing.expect(client.seacast.?.related(self.to_server) and server.seacast.?.related(self.to_client));
        self.source = if (self.to_server == 0) 1 else 0;
        const identity: [39]u8 = @splat(0xee);
        client.seacast.?.peerOpened(self.source, &identity, .{ .index = 0, .generation = std.math.maxInt(u64) }, self.pair.shared.pair.now.nanos());
        const body = try envelope_test.serialized(testing.allocator, 10, @splat(1), 58_000, seed);
        defer testing.allocator.free(body);
        self.encoded = try seacast_fixture.Encoded.init(testing.allocator, body, 10, @splat(1));
    }

    fn deinit(self: *QuicScene) void {
        const client = self.pair.shared.client.gossipsub;
        client.seacast.?.peerClosed(self.source, client.seacast.?.clock_ns);
        self.encoded.deinit(testing.allocator);
        self.pair.deinit();
    }

    fn chunk(self: *QuicScene, index: u32) !void {
        const binding = self.pair.shared.client.gossipsub.seacast.?;
        var data: seacast_fixture.Data = undefined;
        try testing.expect(binding.chunk(self.source, self.encoded.message(index, &data), binding.clock_ns) == .kept);
        binding.frameEnd(self.source, binding.clock_ns);
    }
};

test "over QUIC streams a chunk leaves by the outbox lane and is read into its peer's node" {
    var scene: QuicScene = .{};
    try scene.init(null, 1);
    defer scene.deinit();
    const client = scene.pair.shared.client.gossipsub;
    const server = scene.pair.shared.server.gossipsub;
    const group = scene.encoded.id();
    for (0..scene.encoded.k()) |index| try scene.chunk(@intCast(index));
    for (0..40) |_| {
        try pumpMany(&scene.pair, 1);
        scene.pair.shared.pair.advance(1);
    }
    for (0..scene.encoded.k()) |index| try testing.expect(server.seacast.?.node.accepted(&group, @intCast(index)));
    try testing.expect(client.seacast.?.counters.chunks_sent >= scene.encoded.k());
    try testing.expect(server.seacast.?.counters.chunks_kept >= scene.encoded.k());
    try testing.expectEqual(@as(u64, 0), client.seacast.?.counters.writes_aborted);
    try testing.expectEqual(client.seacast.?.counters.entries_taken, client.seacast.?.counters.entries_written + client.seacast.?.counters.entries_silent);
    // What the server holds it tells the client, in the RPC's last part.
    scene.pair.shared.pair.advance(constants.heartbeat_interval_ms + 1);
    try pumpMany(&scene.pair, 20);
    try testing.expect(server.seacast.?.counters.holdings_sent > 0);
    try testing.expectEqual(server.seacast.?.counters.holdings_sent, client.seacast.?.counters.holdings_received);
    try testing.expect(!client.seacast.?.slots[scene.to_server].frame.touched);
    inline for (.{ client, server }) |g| {
        try noScore(g);
        try testing.expectEqual(@as(usize, 0), g.resourceSnapshot().store_entries);
        try testing.expectEqual(@as(u16, 0), g.sessions.rows[0].io.idontwant_recv + g.sessions.rows[0].io.ihave_recv);
    }
}

test "over QUIC streams a peer that stops reading is taken out of the node at its entry's deadline and meets the stock timeout after" {
    var scene: QuicScene = .{};
    try scene.init(4096, 2);
    defer scene.deinit();
    const shared = &scene.pair.shared;
    const client = shared.client.gossipsub;
    const binding = client.seacast.?;
    const tx = &client.sessions.rows[scene.to_server].io.tx;
    const before = binding.coreId(scene.to_server).?;
    for (0..scene.encoded.k()) |index| try scene.chunk(@intCast(index));
    // Only the client runs: the server reads nothing, and its stream credit runs out.
    for (0..8) |_| {
        try shared.pair.pump();
        _ = shared.processClient(.{});
        try shared.pair.pump();
        binding.audit();
        shared.pair.advance(1);
    }
    try testing.expect(binding.writing(scene.to_server));
    try testing.expect(tx.active == .seacast);
    try testing.expectEqual(@as(u64, 0), binding.counters.writes_aborted);
    try testing.expectEqual(@as(u64, 1), binding.counters.entries_taken - binding.counters.entries_silent - binding.counters.entries_written);

    shared.pair.advance(binding.config.write_timeout_ms);
    for (0..4) |_| {
        try shared.pair.pump();
        _ = shared.processClient(.{});
        try shared.pair.pump();
        binding.audit();
    }
    try testing.expectEqual(@as(u64, 1), binding.counters.writes_aborted);
    try testing.expect(client.sessions.rows[scene.to_server].outbound == .live);
    try testing.expect(client.deliveryStatus(shared.handles.client) == .available);
    try testing.expect(binding.coreId(scene.to_server).? != before);
    try testing.expect(!binding.writing(scene.to_server));
    try testing.expect(tx.active == .seacast and tx.active_deadline_ms != null and tx.seacast_deadline_ms == null);
    try noScore(client);

    shared.pair.advance(client.options.active_send_timeout_ms);
    for (0..20) |_| {
        try shared.pair.pump();
        _ = shared.processClient(.{});
        shared.pair.advance(5);
        binding.audit();
    }
    try testing.expect(client.sessions.rows[scene.to_server].outbound == .send_timeout);
    try testing.expect(client.deliveryStatus(shared.handles.client) == .send_timeout);
    try testing.expectEqual(@as(u64, 1), binding.counters.writes_aborted);
    try testing.expectEqual(@as(usize, 0), client.sessions.ready.len);
}

const Late = struct { aborted: u64, status: Gossipsub.Delivery, delivered: bool };

/// An entry is held up by the server's stream credit of `window` bytes. The server then
/// reads, at once or after `unread_ms`, and the client's host is held up `stall_ms` before
/// it sees the stream take writes again.
fn entryPastDeadline(window: u64, unread_ms: u64, stall_ms: u64) !Late {
    var scene: QuicScene = .{};
    try scene.init(window, 2);
    defer scene.deinit();
    const shared = &scene.pair.shared;
    const client = shared.client.gossipsub;
    const binding = client.seacast.?;
    const group = scene.encoded.id();
    try scene.chunk(0);
    for (0..unread_ms + 8) |_| {
        try shared.pair.pump();
        _ = shared.processClient(.{});
        try shared.pair.pump();
        binding.audit();
        shared.pair.advance(1);
    }
    try testing.expect(client.sessions.rows[scene.to_server].io.tx.active == .seacast);
    for (0..4) |_| {
        _ = shared.processServer(.{});
        try shared.pair.pump();
    }
    shared.pair.advance(stall_ms);
    for (0..40) |_| {
        try pumpMany(&scene.pair, 1);
        shared.pair.advance(1);
    }
    try noScore(client);
    try testing.expect(client.sessions.rows[scene.to_server].outbound == .live);
    try testing.expect(client.sessions.rows[scene.to_server].io.tx.active == .none);
    return .{ .aborted = binding.counters.writes_aborted, .status = client.deliveryStatus(shared.handles.client), .delivered = shared.server.gossipsub.seacast.?.node.accepted(&group, 0) };
}

test "over QUIC streams a reading peer's entry is finished though the host was held up past the entry's deadline" {
    // What the entry lacks fits the credit the server's read gave back: one flush ends it.
    for ([_]u64{ 20, 250 }) |stall_ms| {
        const told = try entryPastDeadline(12_000, 0, stall_ms);
        try testing.expectEqual(@as(u64, 0), told.aborted);
        try testing.expect(told.status == .available and told.delivered);
    }
}

test "over QUIC streams a transport stall past an entry's deadline takes the peer out of the node and keeps its stream" {
    const told = try entryPastDeadline(4096, 250, 0);
    try testing.expectEqual(@as(u64, 1), told.aborted);
    try testing.expect(told.status == .available and told.delivered);
}

const envelope_test = @import("seacast/envelope_test.zig");

test "over QUIC streams a payload published at one node is decoded from its segments at the other" {
    var options = quicOptions();
    options.seacast.?.executor = .stepped;
    var pair: Pair = .{};
    try pair.initOpts(options, options);
    defer pair.deinit();
    const client = pair.shared.client.gossipsub;
    const server = pair.shared.server.gossipsub;
    try test_support.subscribe(client, segment_topic);
    try test_support.subscribe(server, segment_topic);
    try pumpMany(&pair, 20);
    pair.shared.pair.advance(constants.heartbeat_interval_ms + 1);
    try pumpMany(&pair, 20);

    const body = try envelope_test.serialized(testing.allocator, 10, @splat(0x42), 40_000, 1);
    defer testing.allocator.free(body);
    _ = try client.publish(payload_topic, body, pair.shared.pair.now);
    const receiver = server.seacast.?;
    for (0..2_000) |_| {
        if (receiver.nextBody() != null) break;
        try pumpMany(&pair, 1);
        pair.shared.pair.advance(1);
    }
    const shown = receiver.nextBody().?;
    try testing.expectEqualSlices(u8, body, shown.bytes());
    try testing.expectEqualSlices(u8, &topic_mod.validMessageId(payload_topic, body, .{}), &shown.id);
    try testing.expect(receiver.bodyDone(shown.token, .accepted, receiver.clock_ns));
    try testing.expectEqual(@as(u64, 1), client.seacast.?.counters.published);
    try testing.expectEqual(@as(u64, 0), client.seacast.?.counters.writes_aborted + receiver.counters.writes_aborted);
    try testing.expectEqual(@as(usize, 0), pair.serverMessages().len);
    inline for (.{ client, server }) |g| {
        try noScore(g);
        for (g.seacast.?.counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    }
}

test "the memory plan counts what the SEACAST binding allocated" {
    const CountingAllocator = @import("../counting_allocator.zig").CountingAllocator;
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    var off = try test_support.init(counting.allocator(), .{ .random_seed = 1, .connected_capacity = 4 });
    try testing.expectEqual(@as(usize, 0), off.memoryPlan().seacast_bytes);
    try testing.expectEqual(counting.bytes, off.memoryPlan().total_bytes - @sizeOf(Gossipsub));
    off.deinit();
    try testing.expectEqual(@as(usize, 0), counting.bytes);

    var on = try Gossipsub.init(counting.allocator(), enabledOptions());
    defer on.deinit();
    const plan = on.memoryPlan();
    try testing.expectEqual(on.seacast.?.allocated_bytes, plan.seacast_bytes);
    try testing.expect(plan.seacast_bytes > 0);
    try testing.expectEqual(counting.bytes, plan.total_bytes - @sizeOf(Gossipsub));
    try testing.expectEqual(plan.total_bytes, plan.retained_bytes + plan.frame_bytes + plan.compression_bytes + plan.peer_buffer_bytes + plan.metadata_bytes + plan.seacast_bytes);
}

const seacast_binding = @import("seacast/binding.zig");

const Stalled = struct { strikes: u32, accepted: bool, wants: u64, sent: u64, holds: u64 };

/// The client asks the server for chunk 1 on an offer and the server writes it. The client's
/// host is then held up `stall_ms` with the answer unread in its transport, and runs again
/// reading `input_per_peer` bytes of a session in a turn.
fn answerAfterStall(stall_ms: u64, input_per_peer: usize) !Stalled {
    var options = quicOptions();
    options.input_per_peer = input_per_peer;
    var scene: QuicScene = .{};
    try scene.initClient(options, null, 3);
    defer scene.deinit();
    const shared = &scene.pair.shared;
    const cb = shared.client.gossipsub.seacast.?;
    const sb = shared.server.gossipsub.seacast.?;
    const group = scene.encoded.id();
    try scene.chunk(0);
    for (0..40) |_| {
        try pumpMany(&scene.pair, 1);
        shared.pair.advance(1);
    }
    try testing.expect(sb.node.accepted(&group, 0));

    var part: seacast_binding.Node.Rpc = .{};
    var string: [seacast_control.string_max]u8 = undefined;
    cb.frameBegin(scene.to_server, cb.clock_ns);
    cb.offer(scene.to_server, &part, seacast_control.writeOffer(&.initOffer(group, .singleton(1)), &string), cb.clock_ns);
    cb.takePart(scene.to_server, &part, cb.clock_ns);
    cb.frameEnd(scene.to_server, cb.clock_ns);
    for (0..10) |_| {
        try pumpMany(&scene.pair, 1);
        shared.pair.advance(1);
    }
    const wants = cb.counters.wants_sent;

    // The server comes to hold chunk 1, from a peer the test speaks for, and writes it.
    const far: u16 = if (scene.to_client == 0) 1 else 0;
    const identity: [39]u8 = @splat(0xdd);
    sb.peerOpened(far, &identity, .{ .index = 0, .generation = std.math.maxInt(u64) }, sb.clock_ns);
    defer sb.peerClosed(far, sb.clock_ns);
    var data: seacast_fixture.Data = undefined;
    try testing.expect(sb.chunk(far, scene.encoded.message(1, &data), sb.clock_ns) == .kept);
    sb.frameEnd(far, sb.clock_ns);
    const before = sb.counters.chunks_sent;
    for (0..6) |_| {
        try shared.pair.pump();
        _ = shared.processServer(.{});
        try shared.pair.pump();
        shared.pair.advance(1);
    }
    const sent = sb.counters.chunks_sent - before;

    shared.pair.advance(stall_ms);
    const holds = cb.counters.timer_holds;
    for (0..40) |_| {
        try shared.pair.pump();
        _ = shared.processClient(.{});
        try shared.pair.pump();
        shared.pair.advance(1);
    }
    return .{ .strikes = cb.strikes().strikes, .accepted = cb.node.accepted(&group, 1), .wants = wants, .sent = sent, .holds = cb.counters.timer_holds - holds };
}

test "an answer that waited unread while the host was held up past its promise costs its peer no strike" {
    const promise_ms = seacast.eth.payload.payloadParams().promise / std.time.ns_per_ms;
    for ([_]u64{ 20, promise_ms + 200 }) |stall_ms| {
        const told = try answerAfterStall(stall_ms, 128 * 1024);
        try testing.expect(told.wants >= 1 and told.sent >= 1 and told.accepted);
        try testing.expectEqual(@as(u32, 0), told.strikes);
        try testing.expectEqual(@as(u64, 0), told.holds);
    }
}

test "a session's input left unread by a turn holds the node's timers until it is read" {
    const promise_ms = seacast.eth.payload.payloadParams().promise / std.time.ns_per_ms;
    const told = try answerAfterStall(promise_ms + 200, 2048);
    try testing.expect(told.wants >= 1 and told.sent >= 1 and told.accepted);
    try testing.expectEqual(@as(u32, 0), told.strikes);
    try testing.expect(told.holds >= 2);
}

test "the node's timers are held for unread input no longer than the hold, and never go back" {
    var g = try Gossipsub.init(testing.allocator, devnetOptions());
    defer g.deinit();
    const binding = g.seacast.?;
    const hold_ns = @as(u64, binding.config.timer_hold_ms) * std.time.ns_per_ms;
    const start = inSlot(10, 100);
    binding.advance(start);
    try testing.expectEqual(start.nanos(), binding.timers_ns);
    binding.turnEnded(inSlot(10, 150), true);
    try testing.expectEqual(start.nanos(), binding.timers_ns);
    binding.turnEnded(inSlot(10, 150 + binding.config.timer_hold_ms - 1), true);
    try testing.expectEqual(start.nanos(), binding.timers_ns);
    try testing.expectEqual(@as(u64, 2), binding.counters.timer_holds);
    const late = inSlot(10, 150 + binding.config.timer_hold_ms);
    binding.turnEnded(late, true);
    try testing.expectEqual(late.nanos(), binding.timers_ns);
    try testing.expect(binding.timers_ns - start.nanos() >= hold_ns);
    binding.turnEnded(inSlot(10, 400), true);
    try testing.expectEqual(late.nanos(), binding.timers_ns);
    binding.turnEnded(inSlot(10, 401), false);
    try testing.expectEqual(inSlot(10, 401).nanos(), binding.timers_ns);
}

const application_policy = @import("../application_policy.zig");
const beacon_config = @import("config");

test "under the application's score policy an invalid segment message lowers its sender's score and what an honest peer sends does not" {
    const old_segment = "/eth2/05060708/execution_payload_segment/ssz_snappy";
    var earlier = topic_fixture.segments(.{ 5, 6, 7, 8 });
    var current = topic_fixture.segments(digest);
    earlier.epoch = 0;
    current.epoch = 1;
    const policy = [_]@import("topic_policy.zig").Boundary{ earlier, current };
    var options = try application_policy.gossip(&beacon_config.mainnet.config.chain);
    options.random_seed = 1;
    options.connected_capacity = 4;
    options.topic_policy = &policy;
    options.seacast = enabled;
    options.seacast.?.domain = .devnet_first_seen;
    options.initial_slot = 10 * @import("preset").preset.SLOTS_PER_EPOCH;
    const slot = options.initial_slot;

    var g = try Gossipsub.init(testing.allocator, options);
    defer g.deinit();
    const binding = g.seacast.?;
    defer binding.audit();
    try test_support.subscribe(&g, segment_topic);
    try test_support.subscribe(&g, old_segment);
    try testing.expectEqual(g.overlay.findTopic(segment_topic).?, binding.topic);
    const params = g.peers.scores.topic_params[binding.topic];
    try testing.expect(params.weight > 0 and params.invalid_weight < 0);
    try testing.expectEqual(@as(f64, 0), params.mesh_delivery_weight + params.mesh_failure_weight + params.first_delivery_weight);
    // One invalid message takes back the most a peer's topics add under the host's weights.
    try testing.expectApproxEqAbs(@as(f64, -142.5), params.weight * params.invalid_weight, 1e-9);

    var now = inSlot(slot, 100);
    g.last_now_ms = now.millis();
    binding.advance(now);
    var peers: [3]u16 = undefined;
    for (&peers, 0..) |*peer, at| {
        peer.* = test_support.addPeer(&g, .{ .index = @intCast(at), .generation = 1 }, .v1_2).?.index;
        joinSegment(&g, peer.*);
    }
    const honest = g.logical(peers[0]);
    const faulty = g.logical(peers[1]);
    var body: [60_000]u8 = undefined;
    seacast_fixture.fill(9, &body);
    var encoded = try seacast_fixture.Encoded.init(testing.allocator, &body, slot, @splat(1));
    defer encoded.deinit(testing.allocator);
    var data: seacast_fixture.Data = undefined;

    // A chunk, its duplicate from the same peer and from another, and its offer and holding again.
    for ([_]u16{ peers[0], peers[0], peers[2], peers[0] }) |peer| {
        try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peer, .{ .data = encoded.message(0, &data), .topic = segment_topic }, now));
    }
    try testing.expect(binding.node.accepted(&encoded.id(), 0));
    // A chunk of a block this node has at another slot, as a peer without the block passes on.
    binding.blockInstalled(@splat(2), slot - 1, .none, now.nanos());
    var misnamed = try seacast_fixture.Encoded.init(testing.allocator, body[0..30_000], slot, @splat(2));
    defer misnamed.deinit(testing.allocator);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peers[0], .{ .data = misnamed.message(0, &data), .topic = segment_topic }, now));
    try testing.expect(!binding.node.accepted(&misnamed.id(), 0));
    // A chunk on the topic of the fork digest before.
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peers[0], .{ .data = encoded.message(1, &data), .topic = old_segment }, now));
    try testing.expect(!binding.node.accepted(&encoded.id(), 1));
    // Chunks of slots that are over, and of one too far ahead.
    for ([_]u64{ slot - seacast_config.live_slots, slot + 2 }) |other| {
        var away = try seacast_fixture.Encoded.init(testing.allocator, body[0..20_000], other, @splat(3));
        defer away.deinit(testing.allocator);
        try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peers[0], .{ .data = away.message(0, &data), .topic = segment_topic }, now));
    }
    // A chunk that comes once its group's slot is no longer live.
    now = inSlot(slot + seacast_config.live_slots, 100);
    g.last_now_ms = now.millis();
    binding.advance(now);
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peers[0], .{ .data = encoded.message(2, &data), .topic = segment_topic }, now));
    seacast_inbound.drain(&g, binding);
    try noScore(&g);
    for (binding.counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    try testing.expectEqual(@as(u64, 0), binding.counters.chunks_malformed);
    try testing.expect(g.peers.score(honest, now.millis()) >= 0);

    // A message that is no chunk.
    const before = g.peers.score(faulty, now.millis());
    try testing.expectEqual(@as(?usize, 0), test_support.receiveMessage(&g, peers[1], .{ .data = "not snappy", .topic = segment_topic }, now));
    try testing.expectEqual(@as(u64, 1), binding.counters.chunks_malformed);
    const after = g.peers.score(faulty, now.millis());
    try testing.expect(after < before and after <= -142);
    try testing.expect(g.peers.score(honest, now.millis()) >= 0);
}

test "control IDs this node does not read cost their sender nothing, and those not SEACAST's by form count as stock IDs" {
    const old_segment = "/eth2/05060708/execution_payload_segment/ssz_snappy";
    var earlier = topic_fixture.segments(.{ 5, 6, 7, 8 });
    var current = topic_fixture.segments(digest);
    earlier.epoch = 0;
    current.epoch = 1;
    const policy = [_]@import("topic_policy.zig").Boundary{ earlier, current };
    var options = devnetOptions();
    options.topic_policy = &policy;
    options.initial_slot = 10 * @import("preset").preset.SLOTS_PER_EPOCH;
    var g = try Gossipsub.init(testing.allocator, options);
    defer g.deinit();
    const binding = g.seacast.?;
    defer binding.audit();
    try test_support.subscribe(&g, segment_topic);
    try test_support.subscribe(&g, old_segment);
    try test_support.subscribe(&g, payload_topic);
    const now = inSlot(options.initial_slot, 100);
    g.last_now_ms = now.millis();
    binding.advance(now);
    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?.index;
    joinSegment(&g, peer);
    const io = &g.sessions.rows[peer].io;
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();

    // pq-silver's mode string, which the specification has not.
    const mode = "MODE\x01\x01";
    // Holdings whose bitmaps are longer than this node holds, to the longest Prysm writes.
    var long: [seacast_control.id_max]u8 = @splat(0xff);
    long[0..5].* = "HAVE\x04".*;
    long[5..37].* = @splat(9);
    long[37] = 0;
    // A later version of a string, and a string of a magic no implementation has.
    var later: [seacast_control.want_bytes]u8 = @splat(1);
    later[0..5].* = "WANT\x09".*;
    const unknown: [77]u8 = @splat(0x5a);
    const group = seacast.eth.payload.topicGroup(object_type, @splat(9));

    try rpc.list(1, segment_topic, &.{ mode, &unknown });
    try rpc.list(2, null, &.{ mode, &later, &unknown });
    try rpc.list(5, null, &.{ mode, long[0 .. seacast_control.string_max + 1], &long, &unknown });
    try receiveRpc(&g, peer, try rpc.bytes(), now);
    seacast_inbound.drain(&g, binding);
    try noScore(&g);
    for (binding.counters.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    // Two on the segment topic's IHAVE, the later WANT, and the two long holdings.
    try testing.expectEqual(@as(u64, 5), binding.counters.strings_ignored);
    try testing.expectEqual(@as(u64, 0), binding.counters.holdings_received + binding.counters.offers_received + binding.counters.wants_received);
    try testing.expectEqual(@as(usize, 0), binding.node.holderCount(&group, 0));
    try testing.expect(!binding.slots[peer].frame.touched);
    // In the lists with no topic, what is not SEACAST's by form is the stock handler's, and
    // is counted as its IDs are.
    try testing.expectEqual(@as(u16, 2), io.idontwant_recv);
    try testing.expectEqual(@as(u16, 0), io.ihave_recv);

    // An IHAVE on the segment topic of the fork digest before is taken whole and not read.
    var string: [seacast_control.string_max]u8 = undefined;
    const offer = seacast_control.writeOffer(&.initOffer(group, .singleton(1)), &string);
    for (0..constants.max_ihave_per_heartbeat + 2) |_| {
        rpc.reset();
        try rpc.list(1, old_segment, &.{ offer, mode });
        try receiveRpc(&g, peer, try rpc.bytes(), now);
    }
    try testing.expectEqual(@as(u16, 0), io.ihave_recv);
    try testing.expectEqual(@as(u64, 0), binding.counters.offers_received);
    try testing.expectEqual(@as(u64, 5), binding.counters.strings_ignored);
    try noScore(&g);

    // With the option off the same IDs are a schema error, as before.
    var off = try test_support.init(testing.allocator, .{ .random_seed = 1 });
    defer off.deinit();
    const stock_peer = test_support.addPeer(&off, .{ .index = 0, .generation = 1 }, .v1_2).?.index;
    for ([_][]const u8{ mode, &long, &unknown }) |id| {
        rpc.reset();
        try rpc.list(5, null, &.{id});
        try testing.expectError(error.LengthLimit, receiveRpc(&off, stock_peer, try rpc.bytes(), now));
        off.sessions.rows[stock_peer].io.rpc = null;
    }
}

test "an IDONTWANT list is charged to the turn before it is read where SEACAST runs" {
    var options = devnetOptions();
    options.work_per_pump = 64;
    var g = try Gossipsub.init(testing.allocator, options);
    defer g.deinit();
    const peer = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?.index;
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    const stock: [20]u8 = @splat(3);
    for (0..2) |_| try rpc.list(5, null, &.{ &stock, &stock, &stock, &stock });
    const io = &g.sessions.rows[peer].io;
    io.startRpc(try rpc.bytes());
    defer io.rpc = null;
    var count: usize = 0;
    var items: usize = 16;
    // The first list takes the turn's one allowance for an item over its work: the second waits.
    try testing.expect(!try test_support.processRpc(&g, peer, inSlot(10, 100), &count, &items));
    try testing.expectEqual(@as(u16, 4), io.idontwant_recv);

    // The stock handler alone charges none: with the option off the list is read as before.
    var off = try test_support.init(testing.allocator, .{ .random_seed = 1, .work_per_pump = 64 });
    defer off.deinit();
    const stock_peer = test_support.addPeer(&off, .{ .index = 0, .generation = 1 }, .v1_2).?.index;
    const stock_io = &off.sessions.rows[stock_peer].io;
    stock_io.startRpc(try rpc.bytes());
    defer stock_io.rpc = null;
    items = 16;
    try testing.expect(try test_support.processRpc(&off, stock_peer, inSlot(10, 100), &count, &items));
    try testing.expectEqual(@as(u16, 8), stock_io.idontwant_recv);
}

const metrics_export = @import("metrics_export.zig");
const prom = @import("../metrics/registry.zig");
const protobuf = @import("protobuf.zig");

/// Everything `g` has for `session`'s out stream, as it leaves by it.
fn written(g: *Gossipsub, index: u16, out: *std.ArrayList(u8), now: Now) !void {
    const session = g.sessions.ref(index);
    for (0..4096) |_| {
        const segment = g.writeSegment(session);
        if (segment.len == 0) return;
        try out.appendSlice(testing.allocator, segment);
        g.advanceWrite(session, segment.len, now.millis());
    }
    return error.TestNeverDrained;
}

test "with the option off a scripted session writes the stock bytes and the stock metrics, with nothing of SEACAST in either" {
    const block_topic = "/eth2/01020304/beacon_block/ssz_snappy";
    var g = try test_support.init(testing.allocator, .{ .random_seed = 1 });
    defer g.deinit();
    var inbox: test_support.Inbox = .{};
    defer inbox.deinit();
    inbox.attach(&g);
    const now = nowAt(1_000);
    g.last_now_ms = now.millis();
    try test_support.subscribe(&g, block_topic);
    const sender = test_support.addPeer(&g, .{ .index = 0, .generation = 1 }, .v1_2).?.index;
    const other = test_support.addPeer(&g, .{ .index = 1, .generation = 1 }, .v1_2).?.index;
    var rpc: RpcBuilder = .{};
    defer rpc.deinit();
    var frame: std.ArrayList(u8) = .empty;
    defer frame.deinit(testing.allocator);

    // Both peers subscribe to the block topic and graft it. One names the segment topic too.
    for ([_]u16{ sender, other }) |peer| {
        rpc.reset();
        try rpc.subscribe(block_topic, true);
        if (peer == sender) try rpc.subscribe(segment_topic, true);
        try rpc.list(3, block_topic, &.{});
        try receiveRpc(&g, peer, try rpc.bytes(), now);
        try testing.expect(g.overlay.inMesh(g.overlay.findTopic(block_topic).?, peer));
    }

    // One RPC: a message on the segment topic's name, a block, and an IHAVE of an ID not known.
    var chunk: [200]u8 = @splat(0xab);
    var chunk_data: [512]u8 = undefined;
    const chunk_len = try @import("snappy").raw.compress(&chunk, &chunk_data);
    const block: [64]u8 = @splat(0x11);
    var block_data: [128]u8 = undefined;
    const block_len = try @import("snappy").raw.compress(&block, &block_data);
    const advertised: [20]u8 = @splat(0x33);
    rpc.reset();
    try rpc.publish(segment_topic, chunk_data[0..chunk_len]);
    try rpc.publish(block_topic, block_data[0..block_len]);
    try rpc.list(1, block_topic, &.{&advertised});
    try receiveRpc(&g, sender, try rpc.bytes(), now);
    try testing.expectEqual(@as(usize, 1), inbox.count);
    try testing.expectEqualStrings(block_topic, inbox.last().topic);
    try testing.expectEqual(Gossipsub.ReportOutcome{ .applied = .accept }, g.report(inbox.last().handle, .accept, now));

    // Control IDs of SEACAST's lengths are no stock IDs: the RPC is refused whole, in every list.
    var string: [seacast_control.string_max]u8 = @splat(0);
    string[0..5].* = "HAVE\x04".*;
    const mode = "MODE\x01\x01";
    for ([_]u8{ 1, 2, 5 }) |list| {
        for ([_][]const u8{ &string, string[0..seacast_control.want_bytes], mode }) |id| {
            rpc.reset();
            try rpc.list(list, if (list == 1) block_topic else null, &.{id});
            try testing.expectError(error.LengthLimit, receiveRpc(&g, sender, try rpc.bytes(), now));
            g.sessions.rows[sender].io.rpc = null;
        }
    }

    // What the node wrote: its subscription and, to the block's sender, its ask for the ID
    // advertised; to the other peer, the block forwarded. Stock frames, each built here.
    var expected: [512]u8 = undefined;
    var writer = protobuf.Writer.init(&expected);
    writer.varint(protobuf.subscriptionSize(block_topic));
    protobuf.writeSubscription(&writer, true, block_topic);
    const subscription_len = writer.len;
    writer.varint(protobuf.iwantRpcSize(1, advertised.len));
    protobuf.beginIwantRpc(&writer, 1, advertised.len);
    protobuf.writeIwantId(&writer, &advertised);
    var to_sender: std.ArrayList(u8) = .empty;
    defer to_sender.deinit(testing.allocator);
    try written(&g, sender, &to_sender, now);
    try testing.expectEqualSlices(u8, writer.written(), to_sender.items);

    writer.len = subscription_len;
    writer.varint(protobuf.messageSize(block_data[0..block_len], block_topic));
    protobuf.writeMessage(&writer, block_data[0..block_len], block_topic);
    var to_other: std.ArrayList(u8) = .empty;
    defer to_other.deinit(testing.allocator);
    try written(&g, other, &to_other, now);
    try testing.expectEqualSlices(u8, writer.written(), to_other.items);
    for ([_][]const u8{ to_sender.items, to_other.items }) |bytes| {
        for ([_][]const u8{ "segment", "HAVE", "WANT", "MODE" }) |mark| try testing.expect(std.mem.find(u8, bytes, mark) == null);
    }

    // The metrics text: the segment topic's message is one of an unknown topic, as any name
    // the node has no topic for, and no family or label is SEACAST's.
    const buffer = try testing.allocator.alloc(u8, 256 * 1024);
    defer testing.allocator.free(buffer);
    var text = std.Io.Writer.fixed(buffer);
    var encoder: prom.Encoder = .{ .writer = &text };
    try metrics_export.writeCounters(&g, &encoder);
    try metrics_export.writeScores(&g, now.millis(), &encoder);
    try metrics_export.writeMessages(&g, &encoder);
    try metrics_export.writeQueueDrops(&g, &encoder);
    const output = text.buffered();
    for ([_][]const u8{ "seacast", "segment", "SEACAST" }) |mark| try testing.expect(std.mem.find(u8, output, mark) == null);
    for ([_][]const u8{
        "gossipsub_msg_received_prevalidation_total{topic=\"beacon_block\"} 1\n",
        "gossipsub_msg_received_prevalidation_total{topic=\"execution_payload\"} 0\n",
        "gossipsub_msg_received_prevalidation_total{topic=\"unknown\"} 1\n",
        "gossipsub_accepted_messages_total{topic=\"beacon_block\"} 1\n",
        "gossipsub_msg_forward_count_total{topic=\"beacon_block\"} 1\n",
        "gossipsub_msg_forward_count_total{topic=\"unknown\"} 0\n",
        "gossipsub_behaviour_penalties_total{reason=\"malformed_rpc\"} 0\n",
    }) |line| {
        if (std.mem.find(u8, output, line) == null) {
            std.debug.print("missing: {s}", .{line});
            return error.TestMissingMetric;
        }
    }
    try testing.expectEqual(@as(usize, @import("topic_policy.zig").kind_count), std.mem.count(u8, output, "gossipsub_msg_forward_count_total{"));
    try testing.expect(g.seacast == null and g.memoryPlan().seacast_bytes == 0);
}
