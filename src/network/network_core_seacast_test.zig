const std = @import("std");
const core_test = @import("network_core_test_support.zig");
const t = @import("peers/types.zig");
const constants = @import("gossipsub/constants.zig");
const topic_fixture = @import("gossipsub/topic_fixture.zig");
const seacast_fixture = @import("gossipsub/seacast/fixture.zig");
const envelope_test = @import("gossipsub/seacast/envelope_test.zig");
const quic = @import("quic/binding.zig");
const Gossipsub = @import("gossipsub/Gossipsub.zig");
const Binding = @import("gossipsub/seacast/binding.zig").Binding;

const testing = std.testing;
const segment_topic = "/eth2/00000000/execution_payload_segment/ssz_snappy";

/// Two cores that run SEACAST and mesh on the segment topic, the server granting
/// `stream_window` bytes on a stream until it reads them. The client has a chunk to push,
/// from a peer the test speaks for.
const Scene = struct {
    setup: core_test.Setup = .{},
    encoded: seacast_fixture.Encoded = undefined,
    peer: t.Snapshot = undefined,
    to_server: u16 = 0,
    source: u16 = 0,

    fn init(self: *Scene, stream_window: u64) !void {
        self.* = .{};
        var opts = core_test.resolvedOptions();
        opts.core.protocols.gossipsub.topic_policy = comptime &.{topic_fixture.segments(@splat(0))};
        opts.core.protocols.gossipsub.seacast = .{ .uplink_bps = 50_000_000, .domain = .devnet_first_seen, .clock = core_test.slot_clock.config, .deferred_chunks = 8, .unverified_chunks = 4, .body_slots = 2 };
        try self.setup.initOwnersWithOptions(&.{}, opts);
        errdefer self.setup.deinit();
        quic.c.quiche_config_set_initial_max_stream_data_bidi_remote(self.setup.server.transport.engine.config.ptr, stream_window);
        _ = try self.setup.pair.dial();
        try self.steps(80, 0);
        try core_test.subscribe(&self.setup.client, segment_topic);
        try core_test.subscribe(&self.setup.server, segment_topic);
        try self.steps(20, 1);
        self.setup.pair.advance(constants.heartbeat_interval_ms + 1);
        try self.steps(20, 1);
        var snapshots: [4]t.Snapshot = undefined;
        try testing.expectEqual(@as(usize, 1), self.setup.client.peer_manager.snapshots(&snapshots));
        self.peer = snapshots[0];
        const g = self.gossip();
        self.to_server = g.sessions.find(self.peer.connection.?).?;
        try testing.expect(self.binding().related(self.to_server));
        self.source = if (self.to_server == 0) 1 else 0;
        const identity: [39]u8 = @splat(0xee);
        self.binding().peerOpened(self.source, &identity, .{ .index = 0, .generation = std.math.maxInt(u64) }, self.setup.pair.now.nanos());
        const slot = self.binding().mirror.wall_slot.?;
        const body = try envelope_test.serialized(testing.allocator, slot, @splat(1), 58_000, 7);
        defer testing.allocator.free(body);
        self.encoded = try seacast_fixture.Encoded.init(testing.allocator, body, slot, @splat(1));
    }

    fn deinit(self: *Scene) void {
        self.binding().peerClosed(self.source, self.binding().clock_ns);
        self.encoded.deinit(testing.allocator);
        self.setup.deinit();
    }

    fn gossip(self: *Scene) *Gossipsub {
        return self.setup.client.protocols.gossipsub;
    }

    fn binding(self: *Scene) *Binding {
        return self.gossip().seacast.?;
    }

    fn steps(self: *Scene, count: usize, ms: u64) !void {
        for (0..count) |_| {
            try self.setup.step(0);
            self.setup.pair.advance(ms);
        }
    }

    /// The client alone runs: what it writes the server does not read.
    fn clientSteps(self: *Scene, count: usize, ms: u64) !void {
        for (0..count) |_| {
            try self.setup.pair.pump();
            _ = try self.setup.turn(&self.setup.client, .{});
            self.setup.pair.advance(ms);
        }
    }

    /// Gives the client a chunk to push and writes it until the server's credit runs out.
    fn blockedEntry(self: *Scene) !void {
        var data: seacast_fixture.Data = undefined;
        try testing.expect(self.binding().chunk(self.source, self.encoded.message(0, &data), self.binding().clock_ns) == .kept);
        self.binding().frameEnd(self.source, self.binding().clock_ns);
        try self.clientSteps(8, 1);
        try testing.expect(self.binding().writing(self.to_server));
        try testing.expect(self.gossip().sessions.rows[self.to_server].io.tx.active == .seacast);
    }

    fn connected(self: *Scene) !void {
        const g = self.gossip();
        const row = self.setup.client.peer_manager.catalog.get(self.peer.peer).?;
        try testing.expectEqual(@as(?t.DisconnectReason, null), row.disconnect_reason);
        try testing.expect(g.admitted(self.peer.connection.?));
        try testing.expect(g.deliveryStatus(self.peer.connection.?) == .available);
        try testing.expectEqual(self.peer.score, row.score);
        for (g.peers.scores.penalties) |count| try testing.expectEqual(@as(u64, 0), count);
    }

    fn delivered(self: *Scene) bool {
        return self.setup.server.protocols.gossipsub.seacast.?.node.accepted(&self.encoded.id(), 0);
    }
};

test "core keeps a reading peer whose SEACAST entry outlived its deadline while the host was held up" {
    var scene: Scene = .{};
    // What the entry lacks fits the credit the server's read gives back: one flush ends it.
    try scene.init(12_000);
    defer scene.deinit();
    try scene.blockedEntry();
    for (0..4) |_| {
        _ = try scene.setup.turn(&scene.setup.server, .{});
        try scene.setup.pair.pump();
    }
    scene.setup.pair.advance(scene.binding().config.write_timeout_ms + 50);
    try scene.steps(40, 1);
    try testing.expectEqual(@as(u64, 0), scene.binding().counters.writes_aborted);
    try testing.expect(scene.delivered());
    try scene.connected();
}

test "core keeps a peer whose transport stalled past a SEACAST entry's deadline" {
    var scene: Scene = .{};
    try scene.init(4096);
    defer scene.deinit();
    try scene.blockedEntry();
    try scene.clientSteps(scene.binding().config.write_timeout_ms + 50, 1);
    try testing.expectEqual(@as(u64, 1), scene.binding().counters.writes_aborted);
    try scene.connected();
    try scene.steps(40, 1);
    try testing.expectEqual(@as(u64, 1), scene.binding().counters.writes_aborted);
    try testing.expect(scene.delivered());
    try testing.expect(scene.gossip().sessions.rows[scene.to_server].io.tx.active == .none);
    try scene.connected();
}

test "core closes a peer that never reads a SEACAST entry on the stock active send deadline" {
    var scene: Scene = .{};
    try scene.init(4096);
    defer scene.deinit();
    try scene.blockedEntry();
    const g = scene.gossip();
    try scene.clientSteps(scene.binding().config.write_timeout_ms + 50, 1);
    try testing.expectEqual(@as(u64, 1), scene.binding().counters.writes_aborted);
    try scene.connected();
    scene.setup.pair.advance(g.options.active_send_timeout_ms - scene.binding().config.write_timeout_ms - 200);
    try scene.clientSteps(4, 1);
    try scene.connected();
    scene.setup.pair.advance(200);
    try scene.clientSteps(4, 1);
    const after = scene.setup.client.peer_manager.catalog.get(scene.peer.peer).?;
    try testing.expectEqual(t.DisconnectReason.gossip_send_timeout, after.disconnect_reason.?);
    try testing.expectEqual(scene.peer.score, after.score);
    try testing.expectEqual(@as(u64, 1), scene.binding().counters.writes_aborted);
}
