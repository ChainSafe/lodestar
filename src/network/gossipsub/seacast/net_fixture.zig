//! A test fixture: a few gossipsub nodes in one process, joined by byte queues
//! in place of QUIC streams. Every frame a node writes is encoded by its outbox
//! and decoded by its peer's frame reader and RPC decoder, as on a stream; only
//! the transport calls of `session_io` are stood in for here. A session may
//! also be a ghost: a peer the test speaks for.

const std = @import("std");
const Gossipsub = @import("../Gossipsub.zig");
const constants = @import("../constants.zig");
const session_io = @import("../session_io.zig");
const test_support = @import("../test_support.zig");
const turn_mod = @import("../turn.zig");
const varint = @import("../../wire/varint.zig");
const inbound = @import("inbound.zig");
const writer = @import("writer.zig");
const mirror_test = @import("chain_mirror_test.zig");
const Now = @import("../../types.zig").Now;
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const Credits = turn_mod.Credits;
const Turn = turn_mod.Turn;

pub const nodes_max = 4;
pub const sessions_max = 8;
const link_bytes = 512 * 1024;

/// What a test does with a frame on its way: `frame` is the RPC with its length prefix.
pub const Tap = struct {
    context: *anyopaque,
    /// False: the frame is lost.
    pass: *const fn (context: *anyopaque, frame: []const u8) bool,
};

pub const Link = struct {
    bytes: []u8 = &.{},
    len: usize = 0,
    /// The far end reads nothing: the queue fills and the writer blocks.
    stalled: bool = false,
    /// Bytes the far end takes in at most, in all: a stream's flow-control credit.
    credit: ?usize = null,
    tap: ?Tap = null,
    frames: usize = 0,
    lost: usize = 0,
    written: usize = 0,

    fn free(self: *const Link) usize {
        const room = self.bytes.len - self.len;
        return if (self.credit) |credit| @min(room, credit) else room;
    }

    fn push(self: *Link, bytes: []const u8) void {
        @memcpy(self.bytes[self.len..][0..bytes.len], bytes);
        self.len += bytes.len;
        self.written += bytes.len;
        if (self.credit) |*credit| credit.* -= bytes.len;
    }

    /// The first whole frame queued, with its prefix.
    fn front(self: *const Link) ?[]const u8 {
        const prefix = varint.decode(self.bytes[0..self.len]) catch return null;
        const total = prefix.length + @as(usize, @intCast(prefix.value));
        return if (total <= self.len) self.bytes[0..total] else null;
    }

    fn pop(self: *Link, count: usize) void {
        std.mem.copyForwards(u8, self.bytes[0 .. self.len - count], self.bytes[count..self.len]);
        self.len -= count;
    }
};

pub const Net = struct {
    /// What the nodes allocate through: `freeze` proves they allocate nothing more.
    counting: CountingAllocator = .{ .backing = testing.allocator },
    count: usize = 0,
    nodes: [nodes_max]Gossipsub = undefined,
    inboxes: [nodes_max]test_support.Inbox = undefined,
    /// By node and session: the node at the far end, or null for a ghost.
    far: [nodes_max][sessions_max]?usize = @splat(@splat(null)),
    used: [nodes_max][sessions_max]bool = @splat(@splat(false)),
    out: [nodes_max][sessions_max]Link = undefined,
    send_timeouts: [nodes_max]usize = @splat(0),
    start_mono_ms: u64 = 0,
    start_unix_ms: u64 = 0,
    elapsed_ms: u64 = 0,
    turns: usize = 0,

    /// `net` stays where it is. `slot` and `ms` place the first turn on the nodes' slot clock.
    pub fn init(net: *Net, count: usize, options: Gossipsub.Options, slot: u64, ms: u64) !void {
        net.* = .{};
        const clock = options.seacast.?.clock;
        net.start_mono_ms = 50_000 + slot * clock.slot_duration_ms + ms;
        net.start_unix_ms = clock.genesis_time_sec * 1000 + slot * clock.slot_duration_ms + ms;
        for (&net.out) |*row| for (row) |*queue| {
            queue.* = .{};
        };
        errdefer net.deinit();
        for (0..count) |at| {
            var own = options;
            own.random_seed = options.random_seed.? + at * 7919;
            own.connected_capacity = sessions_max;
            net.nodes[at] = try Gossipsub.init(net.counting.allocator(), own);
            net.inboxes[at] = .{};
            net.inboxes[at].attach(&net.nodes[at]);
            net.nodes[at].last_now_ms = net.now().millis();
            net.count += 1;
        }
    }

    pub fn deinit(net: *Net) void {
        for (&net.out) |*row| for (row) |*queue| testing.allocator.free(queue.bytes);
        const allocated = net.counting.bytes;
        for (0..net.count) |at| {
            net.nodes[at].deinit();
            net.inboxes[at].deinit();
        }
        std.debug.assert(net.counting.byte_limit == null or net.counting.byte_limit.? == allocated);
        std.debug.assert(net.counting.bytes == 0);
    }

    /// From here on a node that allocates fails.
    pub fn freeze(net: *Net) void {
        net.counting.byte_limit = net.counting.bytes;
    }

    /// One turn of every node with the clock held: for work a thread does in its own time.
    pub fn pumpStill(net: *Net) !void {
        for (0..net.count) |a| try net.turnOf(a);
    }

    pub fn now(net: *const Net) Now {
        return mirror_test.nowAt(net.start_mono_ms + net.elapsed_ms, net.start_unix_ms + net.elapsed_ms);
    }

    pub fn advance(net: *Net, ms: u64) void {
        net.elapsed_ms += ms;
    }

    pub fn subscribe(net: *Net, name: []const u8) !void {
        for (net.nodes[0..net.count]) |*g| try test_support.subscribe(g, name);
    }

    fn open(net: *Net, a: usize, tag: usize, far: ?usize) !u16 {
        const g = &net.nodes[a];
        const peer = test_support.addPeer(g, .{ .index = @intCast(tag), .generation = 1 }, .v1_2) orelse return error.NoSession;
        std.debug.assert(peer.index < sessions_max and !net.used[a][peer.index]);
        net.used[a][peer.index] = true;
        net.far[a][peer.index] = far;
        const queue = &net.out[a][peer.index];
        if (queue.bytes.len == 0) queue.bytes = try testing.allocator.alloc(u8, link_bytes);
        queue.* = .{ .bytes = queue.bytes };
        return peer.index;
    }

    /// Opens a session each way between `a` and `b`.
    pub fn connect(net: *Net, a: usize, b: usize) !void {
        _ = try net.open(a, b, b);
        _ = try net.open(b, a, a);
    }

    /// A session of `a` whose peer the test speaks for. What `a` writes to it is shown to
    /// its link's tap and goes nowhere.
    pub fn ghost(net: *Net, a: usize, tag: usize) !u16 {
        return net.open(a, 16 + tag, null);
    }

    pub fn session(net: *const Net, a: usize, b: usize) ?u16 {
        for (net.far[a], net.used[a], 0..) |far, used, index| {
            if (used and far == b) return @intCast(index);
        }
        return null;
    }

    pub fn link(net: *Net, a: usize, b: usize) *Link {
        return &net.out[a][net.session(a, b).?];
    }

    /// Closes `a`'s session with `b`, and `b`'s with `a`.
    pub fn disconnect(net: *Net, a: usize, b: usize) void {
        inline for (.{ .{ a, b }, .{ b, a } }) |pair| {
            const index = net.session(pair[0], pair[1]).?;
            const g = &net.nodes[pair[0]];
            g.connectionClosed(g.sessions.rows[index].conn);
            net.used[pair[0]][index] = false;
            net.far[pair[0]][index] = null;
            net.out[pair[0]][index].len = 0;
        }
    }

    fn flush(net: *Net, a: usize, index: u16, turn: *Turn) void {
        const g = &net.nodes[a];
        const row = &g.sessions.rows[index];
        if (!row.active or row.outStream() == null) return;
        const tx = &row.io.tx;
        const wire = &net.out[a][index];
        const now_ms = turn.now.millis();
        if (tx.active_deadline_ms) |deadline| if (now_ms >= deadline) {
            g.cancelWrites(g.sessions.ref(index));
            g.sessions.setOutbound(index, .send_timeout);
            net.send_timeouts[a] += 1;
            return;
        };
        if (!tx.ready and wire.free() > 0) tx.writable();
        if (tx.seacast_deadline_ms) |deadline| if (now_ms >= deadline) writer.due(g, g.seacast.?, index, turn.now);
        if (!tx.ready) return;
        defer if (g.seacast) |binding| writer.flushed(g, binding, index, turn.now);
        var peer = Credits.peer(&g.options);
        for (0..g.options.calls_per_peer) |_| {
            if (peer.output == 0 or turn.budget.output == 0) break;
            if (g.seacast) |binding| writer.prepare(g, binding, index, turn, &peer);
            const segment = g.writeSegment(g.sessions.ref(index));
            if (segment.len == 0) break;
            const offered = @min(segment.len, peer.output, turn.budget.output);
            const take = @min(offered, wire.free());
            if (take == 0) {
                tx.blocked(now_ms);
                break;
            }
            wire.push(segment[0..take]);
            peer.output -= take;
            turn.budget.output -= take;
            g.advanceWrite(g.sessions.ref(index), take, now_ms);
            if (take < offered) {
                tx.blocked(now_ms);
                break;
            }
        }
    }

    /// Gives `b`'s session `index` one whole frame through its frame reader and decoder.
    pub fn deliver(net: *Net, b: usize, index: u16, frame: []const u8) !void {
        const g = &net.nodes[b];
        const io = &g.sessions.rows[index].io;
        const at = net.now();
        var offset: usize = 0;
        for (0..frame.len + 1) |_| {
            if (offset == frame.len) break;
            const take = @min(frame.len - offset, io.unread.len);
            io.unread_start = 0;
            io.unread_end = 0;
            std.debug.assert(g.sessions.receiveHandoff(index, frame[offset..][0..take], false));
            offset += take;
            for (0..take + 1) |_| {
                if (io.unread_start == io.unread_end) break;
                _ = try io.feedUnread(&g.sessions.receive_pool, io.unread_end - io.unread_start, at.millis());
                if (io.rpc == null) continue;
                for (0..4096) |_| {
                    var turn = Turn.init(&g.options, at, g.msg_scratch);
                    turn.sink = g.message_sink;
                    var peer = Credits.peer(&g.options);
                    if (try session_io.processRpc(g, index, &turn, &peer) == .done) break;
                } else return error.RpcNotFinished;
                if (g.seacast) |binding| inbound.frameEnd(g, binding, index, at.nanos());
                _ = g.sessions.finishFrame(io);
            }
        }
        io.unread_start = 0;
        io.unread_end = 0;
        g.settle(index);
    }

    fn read(net: *Net, a: usize, index: u16) !void {
        const wire = &net.out[a][index];
        if (wire.stalled) return;
        for (0..4096) |_| {
            const frame = wire.front() orelse break;
            wire.frames += 1;
            const pass = if (wire.tap) |tap| tap.pass(tap.context, frame) else true;
            if (!pass) wire.lost += 1;
            if (net.far[a][index]) |b| {
                if (net.session(b, a)) |back| {
                    if (pass) try net.deliver(b, back, frame);
                }
            }
            wire.pop(frame.len);
        }
    }

    /// One turn of node `a`: its timers, its writes to every session, and what its peers
    /// then read of them.
    pub fn turnOf(net: *Net, a: usize) !void {
        const g = &net.nodes[a];
        const at = net.now();
        var turn = g.beginPump(at);
        const heartbeat_due = g.tick(at);
        if (g.seacast) |binding| {
            binding.advance(at);
            inbound.resync(g, binding, at.millis());
            writer.wake(g, binding);
        }
        for (0..sessions_max) |index| {
            if (!net.used[a][index]) continue;
            net.flush(a, @intCast(index), &turn);
            g.sessions.serviced(@intCast(index), &g.options);
        }
        if (g.seacast) |binding| {
            writer.wake(g, binding);
            inbound.drain(g, binding);
        }
        g.finishPump(at);
        if (heartbeat_due) g.expirePromises(at.millis());
        for (0..sessions_max) |index| {
            if (net.used[a][index]) try net.read(a, @intCast(index));
        }
        net.turns += 1;
        for (net.nodes[0..net.count]) |*node| if (node.seacast) |binding| binding.audit();
    }

    /// One turn of every node, a millisecond apart.
    pub fn pump(net: *Net) !void {
        for (0..net.count) |a| try net.turnOf(a);
        net.advance(1);
    }

    pub fn pumpFor(net: *Net, rounds: usize) !void {
        for (0..rounds) |_| try net.pump();
    }

    /// Pumps through two heartbeats, by which the meshes of what the nodes subscribe to
    /// have formed.
    pub fn settleMesh(net: *Net) !void {
        for (0..2) |_| {
            try net.pumpFor(8);
            net.advance(constants.heartbeat_interval_ms);
            try net.pumpFor(8);
        }
    }
};
