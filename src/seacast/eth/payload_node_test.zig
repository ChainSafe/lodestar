//! Two nodes driven with the payload's catalog: one publishes a payload,
//! the other is carried its chunks out of order and with one never
//! arriving, runs level 1 and level 2 as a binding would, and delivers the
//! body. Every buffer is an allocation of its own, freed when the node
//! gives it back.

const std = @import("std");
const testing = std.testing;

const segment = @import("../codec/segment.zig");
const Group = segment.Group;
const codec_support = @import("../codec/test_support.zig");
const node_mod = @import("../node.zig");
const core_support = @import("../test_support.zig");
const types = @import("../types.zig");
const GroupId = types.GroupId;
const PeerId = types.PeerId;
const Timestamp = types.Timestamp;
const payload = @import("payload.zig");
const Context = payload.Context;
const fixtures = @import("payload_test.zig");
const Buffer = fixtures.Buffer;
const Parts = fixtures.Parts;
const Chunk = fixtures.Chunk;
const TestChain = fixtures.TestChain;

const gpa = testing.allocator;
const unit = segment.unit;
const Node = node_mod.Node(Buffer, Parts.Catalog);

/// A node and what a binding keeps beside it: the chain, the catalog, a
/// group to code in, and the buffers the node has of it.
const Host = struct {
    chain: TestChain = .{},
    parts: Parts = undefined,
    node: Node = undefined,
    group: Group = undefined,
    /// Buffers the node keeps: each is freed when the node gives it back.
    lent: std.ArrayList(Buffer) = .empty,
    delivered: ?Buffer = null,
    decodes: usize = 0,
    verified: usize = 0,
    named: Context = undefined,

    fn init(self: *Host, proofs_deferred: bool) !void {
        self.* = .{};
        self.parts = .init(&self.chain, fixtures.topic, fixtures.fork_digest);
        self.parts.codec.proofs_deferred = proofs_deferred;
        self.group = try Group.init(gpa, .{ .data_bytes = 12 * unit, .parity_bytes = 12 * unit });
        errdefer self.group.deinit(gpa);
        self.node = try Node.init(gpa, core_support.smallConfig());
    }

    fn deinit(self: *Host) void {
        for (self.lent.items) |buffer| gpa.free(buffer);
        self.lent.deinit(gpa);
        if (self.delivered) |object| gpa.free(object);
        self.node.deinit(gpa);
        self.group.deinit(gpa);
    }

    fn keep(self: *Host, buffer: Buffer) !void {
        try self.lent.append(gpa, buffer);
    }

    /// The node gave `buffer` back: it is the host's, to free.
    fn takeBack(self: *Host, buffer: Buffer) !void {
        for (self.lent.items, 0..) |held, i| {
            if (held.ptr == buffer.ptr and held.len == buffer.len) {
                _ = self.lent.swapRemove(i);
                return;
            }
        }
        return error.NotLent;
    }

    /// Cuts `body` into a group named by `named`, and publishes it.
    fn publish(self: *Host, body: []const u8, named: Context, now: Timestamp) !GroupId {
        const codec = &self.parts.codec;
        try self.group.beginEncode(body);
        try testing.expectEqual(segment.Step.complete, self.group.run());
        const n = self.group.descriptor.count;
        var shards: [16]Chunk = undefined;
        for (shards[0..n], 0..) |*shard, i| {
            const index: u32 = @intCast(i);
            const frame = try gpa.alloc(u8, payload.frameLen(&self.group, index));
            shard.* = codec.writeFrame(&named, &self.group, index, frame, frame);
            try self.keep(frame);
        }
        const group = shards[0].group;
        const shape: types.Shape = .{ .n = n, .k = self.group.descriptor.k() };
        try self.node.publish(group, shape, shards[0..n], now, self.parts.catalog());
        return group;
    }

    /// A frame off the wire: a chunk by what its bytes say, handed to the
    /// node in a buffer of its own.
    fn receive(self: *Host, from: PeerId, bytes: []const u8, now: Timestamp) !void {
        const frame = try gpa.dupe(u8, bytes);
        const chunk = self.parts.codec.read(frame, 0) orelse {
            gpa.free(frame);
            return error.NotAChunk;
        };
        var rpc: Node.Rpc = .{};
        rpc.chunk = chunk;
        if (self.node.onFrame(self.node.slots.stamp(from), &rpc, now, self.parts.catalog()).chunk_kept) {
            try self.keep(frame);
        } else {
            gpa.free(frame);
        }
    }

    /// The jobs a node hands its host, and what it gives back.
    fn work(self: *Host, now: Timestamp) !void {
        const catalog = self.parts.catalog();
        const codec = &self.parts.codec;
        for (0..64) |_| {
            const job = switch (self.node.popUnverified()) {
                .job => |job| job,
                .again => continue,
                .empty => break,
            };
            const frame = job.chunk.frame;
            const verdict = codec.verify(&job.chunk);
            try testing.expectEqual(types.ValidationResult.accept, verdict);
            self.verified += 1;
            switch (self.node.onValidated(job.job, verdict, now, catalog)) {
                .kept => {},
                .returned => {
                    try self.takeBack(frame);
                    gpa.free(frame);
                },
                .stale => return error.StaleJob,
            }
        }
        for (0..8) |_| {
            var inputs: [16]Chunk = undefined;
            const job = self.node.popDecodeJob(&inputs) orelse break;
            const token = job.token;
            try codec.beginDecode(&self.group, job.chunks);
            try testing.expectEqual(segment.Step.complete, self.group.run());
            const n = self.group.descriptor.count;
            try testing.expectEqual(job.shape.n, n);

            const object = try gpa.alloc(u8, self.group.bodyLen().?);
            try testing.expectEqual(@as(?usize, object.len), self.group.bodyInto(object));
            var rebuilt: [16]Chunk = undefined;
            var made: [16]bool = @splat(false);
            for (job.chunks) |*held| rebuilt[held.index] = held.*;
            for (rebuilt[0..n], 0..) |*chunk, i| {
                const index: u32 = @intCast(i);
                if (self.group.wasGiven(index)) continue;
                const frame = try gpa.alloc(u8, payload.frameLen(&self.group, index));
                chunk.* = codec.writeFrame(&self.named, &self.group, index, frame, frame);
                made[i] = true;
            }
            const result = try self.node.onDecoded(token, object, rebuilt[0..n], now, catalog);
            try testing.expect(result.taken and result.object);
            try self.keep(object);
            for (rebuilt[0..n], 0..) |*chunk, i| {
                if (!made[i]) continue;
                if (result.chunks.has(@intCast(i))) {
                    try self.keep(chunk.frame);
                } else {
                    gpa.free(chunk.frame);
                }
            }
            self.decodes += 1;
        }
        while (self.node.popDelivery()) |delivery| {
            try self.takeBack(delivery.object);
            try testing.expect(self.delivered == null);
            self.delivered = delivery.object;
        }
        while (self.node.popRelease()) |buffer| {
            try self.takeBack(buffer);
            gpa.free(buffer);
        }
    }
};

const Options = struct {
    proofs_deferred: bool = false,
    /// The receiver installs the block only after the chunks have come.
    late_block: bool = false,
    seed: u64,
};

/// Node 0 publishes, node 1 receives. Each is the other's peer under its
/// own number.
const Net = struct {
    hosts: [2]Host = undefined,
    now: Timestamp = types.ns_per_s,
    /// Chunk frames on their way to node 1, as copies.
    wire: std.ArrayList([]u8) = .empty,
    dropped: u32,
    dropped_seen: usize = 0,
    carried: usize = 0,
    prng: std.Random.DefaultPrng,

    fn deinit(self: *Net) void {
        for (self.wire.items) |frame| gpa.free(frame);
        self.wire.deinit(gpa);
        for (&self.hosts) |*host| host.deinit();
    }

    /// Writes what node `from` has for its peer, and carries it: control
    /// at once, a chunk by way of `wire`.
    fn pump(self: *Net, from: usize) !void {
        const to = 1 - from;
        const sender = &self.hosts[from];
        const receiver = &self.hosts[to];
        for (0..256) |_| {
            const handle = sender.node.nextWritablePeer() orelse break;
            try testing.expectEqual(@as(PeerId, @intCast(to)), handle.peerId());
            var rpc = switch (sender.node.nextToSend(handle, self.now, sender.parts.catalog())) {
                .send => |entry| entry.intoRpc(),
                .again, .wait, .empty => continue,
            };
            for (rpc.wants.slice()) |*want| {
                want.track_promise = false;
                want.sample = false;
            }
            if (rpc.chunk) |chunk| {
                rpc.chunk = null;
                if (to == 1 and chunk.index == self.dropped) {
                    self.dropped_seen += 1;
                } else if (to == 1) {
                    try self.wire.append(gpa, try gpa.dupe(u8, chunk.frame));
                } else {
                    try receiver.receive(from, chunk.frame, self.now);
                }
            }
            if (!rpc.isEmpty()) _ = receiver.node.onFrame(receiver.node.slots.stamp(from), &rpc, self.now, receiver.parts.catalog());
        }
    }

    /// One frame of those on the wire arrives, whichever.
    fn arrive(self: *Net) !void {
        if (self.wire.items.len == 0) return;
        const at = self.prng.random().uintLessThan(usize, self.wire.items.len);
        const frame = self.wire.swapRemove(at);
        defer gpa.free(frame);
        self.carried += 1;
        try self.hosts[1].receive(0, frame, self.now);
    }

    fn round(self: *Net) !void {
        self.now += types.millis(10);
        for (&self.hosts, 0..) |*host, i| {
            _ = host.node.advance(self.now, 1 << 16, host.parts.catalog());
            try self.pump(i);
        }
        try self.arrive();
        for (&self.hosts) |*host| try host.work(self.now);
    }
};

fn expectDelivery(options: Options) !void {
    var prng = std.Random.DefaultPrng.init(options.seed);
    var body: [4 * unit + 1234]u8 = undefined;
    prng.random().bytes(&body);
    const named: Context = .{ .slot = 77, .beacon_block_root = @splat(0xb7) };

    var net: Net = .{ .dropped = prng.random().uintLessThan(u32, 10), .prng = prng };
    try net.hosts[0].init(false);
    net.hosts[1].init(options.proofs_deferred) catch |err| {
        net.hosts[0].deinit();
        return err;
    };
    defer net.deinit();
    for (&net.hosts) |*host| {
        host.named = named;
        host.node.start(net.now);
    }

    // The links: each subscribes, and each has the other in its mesh.
    for (&net.hosts, 0..) |*host, i| _ = try host.node.connectPeer(1 - i, true, net.now, host.parts.catalog());
    for (0..4) |_| try net.round();
    for (&net.hosts, 0..) |*host, i| {
        try testing.expect(host.node.isLinked(1 - i, payload.payload_type));
        try testing.expect(host.node.relationAdded(1 - i, payload.payload_type, 0, 0, net.now, host.parts.catalog()));
    }

    // The builder's block is installed at the publisher, and at the
    // receiver now or once the chunks have come.
    const publisher = &net.hosts[0];
    const receiver = &net.hosts[1];
    const group = try publisher.publish(&body, named, net.now);
    const descriptor = publisher.group.descriptor;
    const group_id = segment.groupId(&descriptor);
    publisher.chain.install(named.beacon_block_root, named.slot, group_id);
    if (!options.late_block) receiver.chain.install(named.beacon_block_root, named.slot, group_id);
    try testing.expectEqual(@as(u32, 10), descriptor.count);
    try testing.expectEqual(@as(u32, 5), descriptor.k());
    try testing.expect(group.eql(&payload.topicGroup(payload.payload_type, payload.groupKey(&group_id, named.slot))));

    for (0..40) |_| try net.round();
    if (options.late_block) {
        // Nothing of a group whose block is not installed is decoded.
        try testing.expectEqual(@as(usize, 0), receiver.decodes);
        try testing.expect(receiver.delivered == null);
        receiver.chain.install(named.beacon_block_root, named.slot, group_id);
        // The copies that came wait for the block they name; the group's
        // offers, for the domain's word on it.
        try testing.expect(!receiver.node.pending.isEmpty());
        try receiver.node.onAuthorityInstalled(named.beacon_block_root, net.now, receiver.parts.catalog());
        try receiver.node.onGroupsAuthenticated(&.{group}, net.now, receiver.parts.catalog());
        for (0..40) |_| try net.round();
        try testing.expect(receiver.node.pending.isEmpty() and receiver.node.tied.isEmpty());
    }

    // The receiver has the body, decoded once, and every chunk of the
    // group: the one that never came among them.
    const object = receiver.delivered orelse return error.NotDelivered;
    try testing.expectEqualSlices(u8, &body, object);
    try testing.expectEqual(@as(usize, 1), receiver.decodes);
    try testing.expect(net.dropped_seen >= 1);
    try testing.expect(net.carried >= descriptor.k());
    try testing.expectEqual(@as(usize, 0), net.wire.items.len);
    for (0..descriptor.count) |i| try testing.expect(receiver.node.accepted(&group, @intCast(i)));
    if (options.proofs_deferred) try testing.expect(receiver.verified >= descriptor.k());

    // The chunk that never came is the publisher's, byte for byte.
    const rebuilt = receiver.node.resolveChunk(&group, net.dropped).?;
    const sent = publisher.node.resolveChunk(&group, net.dropped).?;
    try testing.expectEqualSlices(u8, sent.frame, rebuilt.frame);
    try testing.expectEqualSlices(u8, &sent.cached_id, &rebuilt.cached_id);

    for (&net.hosts) |*host| {
        try testing.expect(host.node.popPenalty() == null);
        try testing.expectEqual(@as(u64, 0), host.node.penalties_dropped);
        host.node.auditBuffers();
        // What the node counts as kept is what the host has not got back.
        try testing.expectEqual(host.lent.items.len, host.node.buffers_kept);
    }
}

test "a payload published by one node is decoded and delivered by another" {
    try expectDelivery(.{ .seed = 1 });
    try expectDelivery(.{ .seed = 2 });
    try expectDelivery(.{ .seed = 3 });
}

test "with its proofs checked off the chunk path" {
    try expectDelivery(.{ .seed = 4, .proofs_deferred = true });
    try expectDelivery(.{ .seed = 5, .proofs_deferred = true });
}

test "with the block installed after the chunks came" {
    try expectDelivery(.{ .seed = 6, .late_block = true });
    try expectDelivery(.{ .seed = 7, .late_block = true, .proofs_deferred = true });
}

/// The indices of the chunks the node has for `peer`, written.
fn chunksFor(host: *Host, peer: PeerId, now: Timestamp) !u32 {
    var indices: u32 = 0;
    for (0..256) |_| {
        if (!host.node.hasPending(host.node.slots.stamp(peer))) break;
        const rpc = switch (host.node.nextToSend(host.node.slots.stamp(peer), now, host.parts.catalog())) {
            .send => |entry| entry.intoRpc(),
            .again, .wait, .empty => continue,
        };
        if (rpc.chunk) |chunk| indices |= @as(u32, 1) << @intCast(chunk.index);
    }
    return indices;
}

/// The frame of chunk `index` of the host's group, naming `named`, comes
/// from `from`.
fn receiveNaming(host: *Host, from: PeerId, named: *const Context, index: u32, now: Timestamp) !void {
    var bytes: [payload.max_frame_bytes]u8 = undefined;
    const frame = bytes[0..payload.frameLen(&host.group, index)];
    _ = host.parts.codec.writeFrame(named, &host.group, index, frame, frame);
    try host.receive(from, frame, now);
}

fn linkTwo(host: *Host, now: Timestamp) !void {
    const catalog = host.parts.catalog();
    host.node.start(now);
    for ([_]PeerId{ 0, 2 }) |peer| {
        _ = try host.node.connectPeer(peer, true, now, catalog);
        var rpc: Node.Rpc = .{};
        try rpc.joins.push(payload.topicJoin(payload.payload_type, fixtures.fork_digest));
        _ = host.node.onFrame(host.node.slots.stamp(peer), &rpc, now, catalog);
        try testing.expect(host.node.relationAdded(peer, payload.payload_type, 0, 0, now, catalog));
        _ = try chunksFor(host, peer, now);
    }
}

test "a copy that names a block not installed waits for that block: it is not forwarded, and is admitted once the block installs" {
    var host: Host = undefined;
    try host.init(false);
    defer host.deinit();
    const catalog = host.parts.catalog();
    const now: Timestamp = types.ns_per_s;
    try linkTwo(&host, now);

    var body: [4 * unit + 99]u8 = undefined;
    var prng = std.Random.DefaultPrng.init(8);
    prng.random().bytes(&body);
    try host.group.beginEncode(&body);
    try testing.expectEqual(segment.Step.complete, host.group.run());
    const group_id = segment.groupId(&host.group.descriptor);
    const slot: u64 = 77;
    const group = payload.topicGroup(payload.payload_type, payload.groupKey(&group_id, slot));
    const first: Context = .{ .slot = slot, .beacon_block_root = @splat(0xb7) };
    const second: Context = .{ .slot = slot, .beacon_block_root = @splat(0xc1) };
    const third: Context = .{ .slot = slot, .beacon_block_root = @splat(0xd3) };

    // One block of the slot is installed, and tells of the group.
    host.chain.install(first.beacon_block_root, slot, group_id);
    try receiveNaming(&host, 0, &first, 0, now);
    try testing.expect(host.node.accepted(&group, 0));
    try testing.expectEqual(@as(u32, 1 << 0), try chunksFor(&host, 2, now));

    // A copy that names another block of the slot, whose bid would commit
    // the same group, waits for that block.
    try receiveNaming(&host, 0, &second, 1, now);
    try testing.expect(!host.node.accepted(&group, 1));
    try testing.expectEqual(@as(usize, 1), host.node.pending.len());
    try testing.expect(!host.node.tiedToRoot(0, .init(group, 1)));
    try testing.expectEqual(@as(u32, 0), try chunksFor(&host, 2, now));
    try testing.expectEqual(@as(u32, 0), try chunksFor(&host, 0, now));
    // The word on its group, which is told of already, does not let it in.
    try host.node.onGroupsAuthenticated(&.{group}, now, catalog);
    _ = host.node.advance(now, 1 << 16, catalog);
    try testing.expect(!host.node.accepted(&group, 1) and host.node.pending.len() == 1);

    host.chain.install(second.beacon_block_root, slot, group_id);
    try host.node.onAuthorityInstalled(second.beacon_block_root, now, catalog);
    _ = host.node.advance(now, 1 << 16, catalog);
    try testing.expect(host.node.accepted(&group, 1) and host.node.pending.isEmpty());
    try testing.expectEqual(@as(u32, 1 << 1), try chunksFor(&host, 2, now));
    try testing.expect(host.node.popPenalty() == null);

    // A copy that names an installed block whose bid commits another
    // group is refused, and is its sender's.
    var other_id = group_id;
    other_id[0] ^= 1;
    host.chain.install(third.beacon_block_root, slot, other_id);
    try receiveNaming(&host, 0, &third, 2, now);
    try testing.expect(!host.node.accepted(&group, 2) and host.node.pending.isEmpty());
    try testing.expectEqual(@as(u32, 0), try chunksFor(&host, 2, now));
    try testing.expect(host.node.popPenalty() != null);

    host.node.auditBuffers();
    try testing.expectEqual(host.lent.items.len, host.node.buffers_kept);
}

test "nothing is kept of a group whose slot has left the live window, though its block is installed" {
    var host: Host = undefined;
    try host.init(false);
    defer host.deinit();
    const now: Timestamp = types.ns_per_s;
    try linkTwo(&host, now);

    var body: [2 * unit]u8 = undefined;
    var prng = std.Random.DefaultPrng.init(9);
    prng.random().bytes(&body);
    try host.group.beginEncode(&body);
    try testing.expectEqual(segment.Step.complete, host.group.run());
    const group_id = segment.groupId(&host.group.descriptor);
    const slot: u64 = 77;
    const group = payload.topicGroup(payload.payload_type, payload.groupKey(&group_id, slot));
    const named: Context = .{ .slot = slot, .beacon_block_root = @splat(0xb7) };
    host.chain.install(named.beacon_block_root, slot, group_id);
    host.chain.last_live = slot - 1;

    try receiveNaming(&host, 0, &named, 0, now);
    const unknown: Context = .{ .slot = slot, .beacon_block_root = @splat(0xee) };
    try receiveNaming(&host, 0, &unknown, 1, now);
    try testing.expect(!host.node.accepted(&group, 0) and host.node.groupState(&group) == null);
    try testing.expect(host.node.pending.isEmpty() and host.node.tied.isEmpty() and host.node.provisional.isEmpty());
    try testing.expectEqual(@as(usize, 0), host.node.buffers_kept);
    try testing.expect(host.node.popPenalty() == null);
}
