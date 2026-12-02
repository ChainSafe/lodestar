//! The send path: a two-lane queue a peer and the node-wide byte window (seacast.md 4.11, 4.12).
//!
//! Cancelling a group's sends is O(1) (rule R9): items carry the cancel epoch they were queued in and
//! are passed over once their group is cancelled. Every chunk written holds window bytes under a
//! record with a timer, or is not written (rule R11).

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const FiniteBitmap = bitmap.FiniteBitmap;
const collections = @import("collections.zig");
const Error = collections.Error;
const InlineVec = collections.InlineVec;
const PeerSlab = collections.PeerSlab;
const PreallocDeque = collections.PreallocDeque;
const PreallocMap = collections.PreallocMap;
const charge = collections.charge;
const max_entry_control = collections.max_entry_control;
const tableSeed = collections.tableSeed;
const message = @import("message.zig");
const Control = message.Control;
const Have = message.Have;
const Queued = message.Queued;
const Want = message.Want;
const state = @import("state.zig");
const GroupBitmap = state.GroupBitmap;
const Owed = state.Owed;
const OwedGroup = state.OwedGroup;
const PeerQueue = state.PeerQueue;
const Waiting = state.Waiting;
const timers_mod = @import("timers.zig");
const Token = timers_mod.Token;
const types = @import("types.zig");
const Ask = types.Ask;
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const NodeConfig = types.NodeConfig;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const TimerEvent = types.TimerEvent;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

pub const TimerTable = timers_mod.Timers(TimerEvent);

pub const SentKey = struct { PeerId, GroupId, u32 };

pub const Sent = struct {
    timer: Token,
    bytes: usize,
    /// Generation of the group's record at the write, zero for none.
    generation: u64,
};

/// `peer_full`: the node has its share of the records. `node_full`: no record or timer is free.
pub const TrackRoom = enum { free, peer_full, node_full };

pub const Owing = enum { kept, displaced };

pub const OwedAnswer = union(enum) {
    kept,
    merged,
    displaced: OwedGroup,
};

const Cancel = struct {
    epoch: u64,
    /// The reclaim lap after which no lane holds an item this cancelled.
    clean_lap: u64,
};

fn bit(peer: PeerId) u64 {
    return @as(u64, 1) << @intCast(peer % 64);
}

pub fn relationPair(control: *const Control) ?struct { TypeId, FamilyId, Colour } {
    return switch (control.*) {
        .graft => |graft| .{ graft.object_type, graft.family, graft.colour },
        .prune => |prune| .{ prune.object_type, prune.family, prune.colour },
        else => null,
    };
}

pub const SendQueues = struct {
    window_bytes: usize,
    peer_window_bytes: usize,
    sent_share: usize,
    /// The room a borrower leaves for a writer of another node ahead of it
    /// in the line: one frame (`chunk_bytes`).
    max_frame: usize,
    max_credit: usize,
    window_timeout: types.Duration,
    queue: PeerSlab(PeerQueue),
    in_flight: usize = 0,
    in_flight_of: []usize,
    sent_of: []usize,
    ident_of: []u32,
    ident_node: []NodeId,
    ident_refs: []u32,
    in_flight_id: []usize,
    sent_id: []usize,
    /// Writers waiting on their node's own share: they keep their place in line and hold up nobody.
    blocked: []u64,
    held_since: []Timestamp,
    /// Bytes each node acknowledged and has not borrowed against since; zeroed by a timeout.
    credit: []usize,
    /// What the last `acquireRoom` borrowed, for `returnRoom`.
    borrow_debit: usize = 0,
    borrow_after: types.Duration,
    waiters: PreallocDeque(PeerId),
    sent: PreallocMap(SentKey, Sent),
    owed: Owed,
    owed_answers: Owed,
    dropped_answers: u64 = 0,
    dropped_offers: u64 = 0,
    ready: []u64,
    writing: []u64,
    ready_cursor: usize = 0,
    epoch: u64 = 1,
    cancel_count: u64 = 0,
    cancelled: PreallocMap(GroupId, Cancel),

    pub fn init(allocator: Allocator, config: *const NodeConfig) Allocator.Error!SendQueues {
        const cap = &config.capacities;
        const seed = tableSeed(config.hash_seed, 0x5e4d);
        var queue = try PeerSlab(PeerQueue).init(allocator, cap.max_peers);
        errdefer queue.deinit(allocator);
        var made: usize = 0;
        errdefer for (queue.slots[0..made]) |*q| q.deinit(allocator);
        for (queue.slots) |*q| {
            q.* = try PeerQueue.init(
                allocator,
                cap.max_queue_entries_per_peer,
                cap.max_owed_single_per_peer,
                cap.max_types,
            );
            made += 1;
        }
        const in_flight_of = try allocator.alloc(usize, cap.max_peers);
        errdefer allocator.free(in_flight_of);
        const sent_of = try allocator.alloc(usize, cap.max_peers);
        errdefer allocator.free(sent_of);
        const blocked = try allocator.alloc(u64, collections.peerWords(cap.max_peers));
        errdefer allocator.free(blocked);
        const held_since = try allocator.alloc(Timestamp, cap.max_peers);
        errdefer allocator.free(held_since);
        const credit = try allocator.alloc(usize, cap.max_peers);
        errdefer allocator.free(credit);
        const ident_of = try allocator.alloc(u32, cap.max_peers);
        errdefer allocator.free(ident_of);
        const ident_node = try allocator.alloc(NodeId, cap.max_peers);
        errdefer allocator.free(ident_node);
        const ident_refs = try allocator.alloc(u32, cap.max_peers);
        errdefer allocator.free(ident_refs);
        const in_flight_id = try allocator.alloc(usize, cap.max_peers);
        errdefer allocator.free(in_flight_id);
        const sent_id = try allocator.alloc(usize, cap.max_peers);
        errdefer allocator.free(sent_id);
        var waiters = try PreallocDeque(PeerId).init(allocator, cap.max_peers);
        errdefer waiters.deinit(allocator);
        var sent = try PreallocMap(SentKey, Sent).init(allocator, cap.max_sent, tableSeed(seed, 0));
        errdefer sent.deinit(allocator);
        var owed = try Owed.init(allocator, cap.max_owed_pairs, cap.max_peers);
        errdefer owed.deinit(allocator);
        var owed_answers = try Owed.init(allocator, cap.max_owed_pairs, cap.max_peers);
        errdefer owed_answers.deinit(allocator);
        const words = collections.peerWords(cap.max_peers);
        const ready = try allocator.alloc(u64, words);
        errdefer allocator.free(ready);
        const writing = try allocator.alloc(u64, words);
        errdefer allocator.free(writing);
        const markers = std.math.mul(usize, cap.max_groups, 2) catch return error.OutOfMemory;
        const cancelled = try PreallocMap(GroupId, Cancel).init(allocator, markers, tableSeed(seed, 1));
        @memset(in_flight_of, 0);
        @memset(sent_of, 0);
        @memset(blocked, 0);
        @memset(held_since, 0);
        @memset(credit, 0);
        @memset(ident_of, 0);
        @memset(ident_node, @splat(0));
        @memset(ident_refs, 0);
        @memset(in_flight_id, 0);
        @memset(sent_id, 0);
        @memset(ready, 0);
        @memset(writing, 0);
        return .{
            .window_bytes = config.windowBytes(),
            .peer_window_bytes = config.peerWindowBytes(),
            .sent_share = cap.max_sent_per_peer orelse cap.peerShare(cap.max_sent),
            .max_frame = config.chunk_bytes,
            .max_credit = config.windowBytes() -| config.peerWindowBytes(),
            .window_timeout = config.window_timeout,
            .queue = queue,
            .in_flight_of = in_flight_of,
            .sent_of = sent_of,
            .ident_of = ident_of,
            .ident_node = ident_node,
            .ident_refs = ident_refs,
            .in_flight_id = in_flight_id,
            .sent_id = sent_id,
            .blocked = blocked,
            .held_since = held_since,
            .credit = credit,
            .borrow_after = config.window_borrow_after,
            .waiters = waiters,
            .sent = sent,
            .owed = owed,
            .owed_answers = owed_answers,
            .ready = ready,
            .writing = writing,
            .cancelled = cancelled,
        };
    }

    pub fn deinit(self: *SendQueues, allocator: Allocator) void {
        self.cancelled.deinit(allocator);
        allocator.free(self.writing);
        allocator.free(self.ready);
        self.owed_answers.deinit(allocator);
        self.owed.deinit(allocator);
        self.sent.deinit(allocator);
        self.waiters.deinit(allocator);
        allocator.free(self.sent_id);
        allocator.free(self.in_flight_id);
        allocator.free(self.ident_refs);
        allocator.free(self.ident_node);
        allocator.free(self.ident_of);
        allocator.free(self.credit);
        allocator.free(self.held_since);
        allocator.free(self.blocked);
        allocator.free(self.sent_of);
        allocator.free(self.in_flight_of);
        for (self.queue.slots) |*q| q.deinit(allocator);
        self.queue.deinit(allocator);
        self.* = undefined;
    }

    pub fn connect(self: *SendQueues, peer: PeerId, node_id: NodeId) void {
        if (!self.queue.open(peer)) return;
        const q = self.queue.getMut(peer).?;
        q.clear();
        q.cleared = self.cancel_count;
        assert(self.in_flight_of[@intCast(peer)] == 0 and !self.isBlocked(peer));
        var free: ?usize = null;
        const found = for (self.ident_refs, self.ident_node, 0..) |refs, *held, at| {
            if (refs == 0) {
                if (free == null) free = at;
            } else if (std.mem.eql(u8, held, &node_id)) break at;
        } else null;
        // A place a connection: one is free for a node that has none.
        const id = found orelse free.?;
        if (found == null) {
            assert(self.in_flight_id[id] == 0 and self.sent_id[id] == 0);
            self.ident_node[id] = node_id;
            self.held_since[id] = 0;
            self.credit[id] = 0;
        }
        self.ident_refs[id] += 1;
        self.ident_of[@intCast(peer)] = @intCast(id);
    }

    fn identOf(self: *const SendQueues, peer: PeerId) usize {
        assert(self.queue.contains(peer));
        const id = self.ident_of[@intCast(peer)];
        assert(self.ident_refs[id] > 0);
        return id;
    }

    /// Its records in `sent` stay, holding nothing, until `sweepSent`.
    pub fn disconnect(self: *SendQueues, peer: PeerId) void {
        const q = self.queue.close(peer) orelse return;
        q.clear();
        self.owed.dropPeer(peer);
        self.owed_answers.dropPeer(peer);
        self.ready[@intCast(peer / 64)] &= ~bit(peer);
        self.writing[@intCast(peer / 64)] &= ~bit(peer);
        self.blocked[@intCast(peer / 64)] &= ~bit(peer);
        if (self.waiters.position(peer)) |at| _ = self.waiters.remove(at);
        const freed = self.in_flight_of[@intCast(peer)];
        const id = self.ident_of[@intCast(peer)];
        assert(self.ident_refs[id] > 0 and self.in_flight_id[id] >= freed);
        assert(self.sent_id[id] >= self.sent_of[@intCast(peer)]);
        self.in_flight_id[id] -= freed;
        self.sent_id[id] -= self.sent_of[@intCast(peer)];
        self.ident_refs[id] -= 1;
        if (self.ident_refs[id] == 0) {
            assert(self.in_flight_id[id] == 0 and self.sent_id[id] == 0);
            self.held_since[id] = 0;
            self.credit[id] = 0;
        }
        self.in_flight_of[@intCast(peer)] = 0;
        self.sent_of[@intCast(peer)] = 0;
        assert(self.in_flight >= freed);
        self.in_flight -= freed;
        self.wakeNode(id);
        self.wakeFront();
    }

    pub fn wake(self: *SendQueues, peer: PeerId) void {
        if (self.queue.contains(peer)) self.ready[@intCast(peer / 64)] |= bit(peer);
    }

    fn rest(self: *SendQueues, peer: PeerId) void {
        self.ready[@intCast(peer / 64)] &= ~bit(peer);
    }

    pub fn hasPending(self: *const SendQueues, peer: PeerId) bool {
        assert(peer < self.in_flight_of.len);
        return self.ready[@intCast(peer / 64)] & bit(peer) != 0;
    }

    pub fn isWriting(self: *const SendQueues, peer: PeerId) bool {
        assert(peer < self.in_flight_of.len);
        return self.writing[@intCast(peer / 64)] & bit(peer) != 0;
    }

    pub fn nextWritablePeer(self: *SendQueues) ?PeerId {
        const words = self.ready.len;
        const start = self.ready_cursor;
        assert(start < words * 64);
        for (0..words + 1) |step| {
            const w = (start / 64 + step) % words;
            var free = self.ready[w] & ~self.writing[w];
            if (step == 0) free &= ~@as(u64, 0) << @intCast(start % 64);
            if (step == words) free &= ~(~@as(u64, 0) << @intCast(start % 64));
            if (free == 0) continue;
            const peer = w * 64 + @ctz(free);
            self.ready_cursor = (peer + 1) % (words * 64);
            return peer;
        }
        return null;
    }

    /// While `peer` has an unfinished write the window's line passes it over without taking its place.
    pub fn setWriting(self: *SendQueues, peer: PeerId, is_writing: bool) void {
        if (!self.queue.contains(peer)) return;
        if (is_writing) {
            self.writing[@intCast(peer / 64)] |= bit(peer);
            if (self.waiters.contains(peer)) self.wakeFront();
        } else {
            self.writing[@intCast(peer / 64)] &= ~bit(peer);
            self.wakeFront();
        }
    }

    fn cancelEpoch(self: *const SendQueues, group: *const GroupId) u64 {
        const marker = self.cancelled.get(group.*) orelse return 0;
        return marker.epoch;
    }

    pub fn liveEpoch(self: *const SendQueues, group: *const GroupId, epoch: u64) bool {
        return epoch > self.cancelEpoch(group);
    }

    pub fn live(self: *const SendQueues, waiting: *const Waiting) bool {
        const group = waiting.cancelGroup() orelse return true;
        return self.liveEpoch(&group, waiting.epoch);
    }

    pub fn canCancel(self: *const SendQueues, group: *const GroupId) bool {
        return self.cancelled.hasRoom(group.*);
    }

    /// `error.Full`, with nothing cancelled, while too many cancellations are being cleared.
    pub fn cancelGroup(self: *SendQueues, group: GroupId, clean_lap: u64) Error!void {
        const marker: Cancel = .{ .epoch = self.epoch, .clean_lap = clean_lap };
        _ = try self.cancelled.put(group, marker);
        self.epoch += 1;
        self.cancel_count += 1;
        assert(!self.liveEpoch(&group, self.epoch - 1));
    }

    pub fn clearCancelled(self: *SendQueues, peer: PeerId) void {
        const q = self.queue.getMut(peer) orelse return;
        if (q.cleared == self.cancel_count) return;
        const Live = struct {
            fn waiting(sends: *const SendQueues, item: *Waiting) bool {
                return sends.live(item);
            }
            fn owedGroup(sends: *const SendQueues, item: *OwedGroup) bool {
                return sends.liveEpoch(&item.group, item.epoch);
            }
        };
        const sends: *const SendQueues = self;
        q.normal.retain(sends, Live.waiting);
        q.urgent.retain(sends, Live.waiting);
        q.owed_single.retain(sends, Live.owedGroup);
        q.owed_single_answers.retain(sends, Live.owedGroup);
        for ([_]*Owed{ &self.owed, &self.owed_answers }) |owed| {
            var at: usize = 0;
            const bound = owed.count(peer);
            for (0..bound) |_| {
                const entry = owed.of(peer)[at];
                if (self.liveEpoch(&entry.group, entry.epoch)) {
                    at += 1;
                } else {
                    _ = owed.take(peer, &entry.group);
                }
            }
        }
        q.cleared = self.cancel_count;
    }

    pub fn sweepCancelled(self: *SendQueues, budget: *u32, finished: u64) bool {
        const Done = struct {
            fn keep(lap: u64, _: *const GroupId, marker: *Cancel) bool {
                return marker.clean_lap > lap;
            }
        };
        return self.cancelled.sweep(.reclaim, budget, finished, Done.keep);
    }

    pub fn sweepSent(self: *SendQueues, budget: *u32, live_words: []const u64, timers: *TimerTable) bool {
        const Step = struct {
            live_words: []const u64,
            timers: *TimerTable,

            fn keep(step: *@This(), key: *const SentKey, record: *Sent) bool {
                if (step.live_words[@intCast(key[0] / 64)] & bit(key[0]) != 0) return true;
                _ = step.timers.cancel(record.timer);
                return false;
            }
        };
        var step: Step = .{ .live_words = live_words, .timers = timers };
        return self.sent.sweep(.reclaim, budget, &step, Step.keep);
    }

    /// The urgent lane refuses chunks: its writer takes no window room.
    pub fn send(self: *SendQueues, peer: PeerId, item: Queued, urgent: bool) bool {
        const q = self.queue.getMut(peer) orelse return false;
        if (!q.hasRoom() or (urgent and item == .chunk)) return false;
        const waiting: Waiting = .{ .item = item, .epoch = self.epoch };
        if (urgent) {
            q.urgent.pushBack(waiting) catch unreachable;
        } else {
            q.normal.push(waiting) catch unreachable;
        }
        self.wake(peer);
        return true;
    }

    fn sameRelation(a: *const Control, b: *const Control) bool {
        const of_a = relationPair(a) orelse return false;
        const of_b = relationPair(b) orelse return false;
        if (of_a[0] != of_b[0] or of_a[1] != of_b[1] or of_a[2] != of_b[2]) return false;
        const d_a = if (a.* == .graft) a.graft.direction else a.prune.direction;
        const d_b = if (b.* == .graft) b.graft.direction else b.prune.direction;
        return (d_a.includesIn() and d_b.includesIn()) or (d_a.includesOut() and d_b.includesOut());
    }

    fn sameMessage(a: *const Control, b: *const Control) bool {
        return switch (a.*) {
            .graft => |graft| b.* == .graft and std.meta.eql(graft, b.graft),
            .prune => |prune| b.* == .prune and std.meta.eql(prune, b.prune),
            .join, .have, .want => false,
        };
    }

    /// Queues a JOIN, GRAFT or PRUNE, or owes it in order (seacast.md 4.1 `send_relation`). A JOIN is
    /// always owed. A GRAFT or PRUNE equal to the last one waiting for its relation is not kept twice
    /// (rule R10). `false`: no room to owe it, dropped.
    pub fn sendRelation(self: *SendQueues, peer: PeerId, control: Control) bool {
        assert(control == .join or control == .graft or control == .prune);
        const urgent = control == .join;
        const q = self.queue.getMut(peer) orelse return false;
        if (!urgent) {
            var last: ?*const Control = null;
            for (q.normal.constSlice()) |*waiting| {
                if (waiting.item != .control) continue;
                if (sameRelation(&waiting.item.control, &control)) last = &waiting.item.control;
            }
            var it = q.owed_relations.iterator();
            while (it.next()) |held| {
                if (sameRelation(held, &control)) last = held;
            }
            if (last) |held| {
                if (sameMessage(held, &control)) return true;
            }
        }
        if (q.owed_relations.isEmpty() and self.send(peer, .{ .control = control }, urgent)) return true;
        var is_owed = false;
        if (urgent or q.owed_relations.len < q.max_entries) {
            is_owed = if (q.owed_relations.pushBack(control)) |_| true else |_| false;
        }
        self.wake(peer);
        return is_owed;
    }

    pub fn queueOwedRelations(self: *SendQueues, peer: PeerId) bool {
        var joined = false;
        const q = self.queue.getMut(peer) orelse return false;
        const bound = q.owed_relations.len;
        for (0..bound) |_| {
            if (!q.hasRoom()) break;
            const control = q.owed_relations.popFront().?;
            const urgent = control == .join;
            joined = joined or urgent;
            const queued = self.send(peer, .{ .control = control }, urgent);
            assert(queued);
        }
        return joined;
    }

    pub fn joinOwed(self: *const SendQueues, peer: PeerId, t: TypeId) bool {
        const q = self.queue.get(peer) orelse return false;
        var it = q.owed_relations.iterator();
        while (it.next()) |control| {
            if (control.* == .join and control.join.object_type == t) return true;
        }
        return false;
    }

    /// `error.Full`: the ring has no place at all. `displaced`: the oldest
    /// owed went for this one.
    fn oweSingle(
        self: *const SendQueues,
        owed: *PreallocDeque(OwedGroup),
        group: GroupId,
        index: u32,
        credit: message.ServeCredit,
    ) Error!OwedAnswer {
        var it = owed.iterator();
        while (it.next()) |held| {
            if (held.group.eql(&group) and held.index == index and self.liveEpoch(&held.group, held.epoch)) {
                return .merged;
            }
        }
        if (owed.capacity() == 0 or index >= bitmap.max_bitmap_bits) return error.Full;
        const displaced: ?OwedGroup = if (owed.isFull()) owed.popFront() else null;
        owed.pushBack(.{
            .group = group,
            .epoch = self.epoch,
            .credit = credit,
            .index = @intCast(index),
        }) catch unreachable;
        return if (displaced) |old| .{ .displaced = old } else .kept;
    }

    fn oweBits(self: *SendQueues, owed: *Owed, peer: PeerId, group: GroupId, bits: *const Bitmap) Error!void {
        if (owed.get(peer, &group)) |entry| {
            if (!self.liveEpoch(&group, entry.epoch)) _ = owed.take(peer, &group);
        }
        try owed.add(peer, group, bits, self.epoch);
    }

    pub fn owe(self: *SendQueues, peer: PeerId, group: GroupId, bits: Bitmap, single: bool) Error!void {
        const q = self.queue.getMut(peer) orelse return;
        defer self.wake(peer);
        errdefer self.dropped_offers += 1;
        if (single) {
            if (try self.oweSingle(&q.owed_single, group, 0, .{}) == .displaced) self.dropped_offers += 1;
            return;
        }
        try self.oweBits(&self.owed, peer, group, &bits);
    }

    pub fn oweAnswer(self: *SendQueues, peer: PeerId, group: GroupId, index: u32, single: bool) Error!Owing {
        return switch (try self.oweAnswerFor(peer, group, index, single, .{})) {
            .kept, .merged => .kept,
            .displaced => .displaced,
        };
    }

    /// An answer counted for `credit` is owed in the ring, whatever its group's size; a displaced one
    /// comes back for the caller to give its credit back (rule R11).
    pub fn oweAnswerFor(
        self: *SendQueues,
        peer: PeerId,
        group: GroupId,
        index: u32,
        single: bool,
        credit: message.ServeCredit,
    ) Error!OwedAnswer {
        const q = self.queue.getMut(peer) orelse return .kept;
        errdefer self.dropped_answers += 1;
        defer self.wake(peer);
        const was_owed = if (self.owed_answers.get(peer, &group)) |entry|
            entry.bits.has(index) and self.liveEpoch(&group, entry.epoch)
        else
            false;
        if (was_owed) return .merged;
        if (single or credit.any()) {
            assert(!single or index == 0);
            const owing = try self.oweSingle(&q.owed_single_answers, group, index, credit);
            if (owing == .displaced) self.dropped_answers += 1;
            return owing;
        }
        var ring = q.owed_single_answers.iterator();
        while (ring.next()) |held| {
            if (held.group.eql(&group) and held.index == index and self.liveEpoch(&held.group, held.epoch)) {
                return .merged;
            }
        }
        var bits: Bitmap = .empty;
        if (!bits.setChecked(index)) return error.Full;
        try self.oweBits(&self.owed_answers, peer, group, &bits);
        return .kept;
    }

    pub fn askWaiting(self: *const SendQueues, peer: PeerId, ask: Ask) bool {
        const q = self.queue.get(peer) orelse return false;
        for (q.normal.constSlice()) |*waiting| {
            if (waiting.item != .control or waiting.item.control != .want) continue;
            const want = &waiting.item.control.want;
            if (want.group.eql(&ask.group) and want.bits.has(ask.index) and self.live(waiting)) return true;
        }
        return false;
    }

    /// Standing requests are left.
    pub fn cancelAsks(self: *SendQueues, peer: PeerId, group: GroupId, bits: *const Bitmap) void {
        const q = self.queue.getMut(peer) orelse return;
        const Cut = struct {
            group: GroupId,
            bits: *const Bitmap,

            fn keep(cut: *const @This(), waiting: *Waiting) bool {
                if (waiting.item != .control or waiting.item.control != .want) return true;
                const want = &waiting.item.control.want;
                if (!want.track_promise or !want.group.eql(&cut.group)) return true;
                want.bits = want.bits.toBitmap().andNot(cut.bits).finite().?;
                return !want.bits.isEmpty();
            }
        };
        const cut: Cut = .{ .group = group, .bits = bits };
        q.normal.retain(&cut, Cut.keep);
    }

    pub fn takeAsks(self: *SendQueues, peer: PeerId, group: GroupId) FiniteBitmap {
        var taken: FiniteBitmap = .empty;
        const q = self.queue.getMut(peer) orelse return taken;
        const Cut = struct {
            owner: *const SendQueues,
            group: GroupId,
            taken: *FiniteBitmap,

            fn keep(cut: *const @This(), waiting: *Waiting) bool {
                if (waiting.item != .control or waiting.item.control != .want) return true;
                const want = &waiting.item.control.want;
                if (!want.track_promise or want.probe or want.sample or want.standing) return true;
                if (!want.group.eql(&cut.group) or !cut.owner.live(waiting)) return true;
                for (&cut.taken.words, want.bits.words) |*word, more| word.* |= more;
                return false;
            }
        };
        const cut: Cut = .{ .owner = self, .group = group, .taken = &taken };
        q.normal.retain(&cut, Cut.keep);
        return taken;
    }

    fn front(self: *const SendQueues) ?PeerId {
        var it = self.waiters.iterator();
        while (it.next()) |peer| {
            if (!self.isWriting(peer.*) and !self.isBlocked(peer.*)) return peer.*;
        }
        return null;
    }

    fn otherAhead(self: *const SendQueues, peer: PeerId) bool {
        const id = self.identOf(peer);
        var it = self.waiters.iterator();
        while (it.next()) |ahead| {
            if (ahead.* == peer) return false;
            if (self.ident_of[@intCast(ahead.*)] != id) return true;
        }
        return false;
    }

    fn wakeNode(self: *SendQueues, id: usize) void {
        for (self.blocked, 0..) |*word, w| {
            var held = collections.wordBits(w, word.*);
            while (held.next()) |peer| {
                if (self.ident_of[@intCast(peer)] != id) continue;
                word.* &= ~bit(peer);
                self.wake(peer);
            }
        }
    }

    fn wakeCredited(self: *SendQueues) void {
        for (self.blocked, 0..) |word, w| {
            var held = collections.wordBits(w, word);
            while (held.next()) |peer| {
                if (self.credit[self.ident_of[@intCast(peer)]] > 0) self.wake(peer);
            }
        }
    }

    pub fn wakeFront(self: *SendQueues) void {
        if (self.in_flight >= self.window_bytes) return;
        if (self.front()) |peer| self.wake(peer);
    }

    pub fn inLine(self: *const SendQueues, peer: PeerId) bool {
        return self.waiters.contains(peer) and !self.isBlocked(peer);
    }

    pub fn trackRoom(self: *const SendQueues, key: SentKey, timers: *const TimerTable) TrackRoom {
        if (self.sent.containsKey(key)) return .free;
        if (self.sent_id[self.identOf(key[0])] >= self.sent_share) return .peer_full;
        return if (self.sent.hasRoom(key) and !timers.isFull()) .free else .node_full;
    }

    fn isBlocked(self: *const SendQueues, peer: PeerId) bool {
        return self.blocked[@intCast(peer / 64)] & bit(peer) != 0;
    }

    /// `acquire_room` (seacast.md 4.11). `false`: the writer waits and is woken to try again. A write
    /// past its node's share of the records or the window keeps its place in line and holds up nobody,
    /// until the node frees room or may borrow (`window_borrow_after`). A share is a node's, whatever its
    /// connections.
    pub fn acquireRoom(self: *SendQueues, peer: PeerId, need: usize, room: TrackRoom, now: Timestamp) bool {
        const p: usize = @intCast(peer);
        const id = self.identOf(peer);
        const mine = self.in_flight_id[id];
        assert(self.in_flight_of[p] <= mine and mine <= self.in_flight);
        self.blocked[p / 64] &= ~bit(peer);
        self.borrow_debit = 0;
        // Checked: a sum past `usize` fits no window.
        const total: ?usize = std.math.add(usize, self.in_flight, need) catch null;
        const fits = if (total) |sum| sum <= self.window_bytes or self.in_flight == 0 else false;
        const first = self.front();
        const turn = first == null or first.? == peer;
        const own = mine == 0 or mine +| need <= self.peer_window_bytes;
        var borrowed: usize = 0;
        var borrows = false;
        if (own) {
            self.held_since[id] = 0;
        } else if (room != .peer_full) {
            if (self.held_since[id] == 0) self.held_since[id] = @max(1, now);
            const waited = now -| self.held_since[id] >= self.borrow_after;
            borrowed = (mine +| need) - @max(mine, self.peer_window_bytes);
            const spare = !self.otherAhead(peer) or
                (if (total) |sum| sum +| self.max_frame <= self.window_bytes else false);
            borrows = fits and turn and waited and self.credit[id] >= borrowed and spare;
        }
        if (room == .peer_full or (!own and !borrows)) {
            if (!self.waiters.contains(peer)) self.waiters.pushBack(peer) catch unreachable;
            self.blocked[p / 64] |= bit(peer);
            self.wakeFront();
            return false;
        }
        if (room == .free and fits and turn) {
            if (self.waiters.position(peer)) |at| _ = self.waiters.remove(at);
            if (!own) {
                self.credit[id] -= borrowed;
                self.borrow_debit = borrowed;
            }
            self.in_flight = total.?;
            self.in_flight_of[p] += need;
            self.in_flight_id[id] = mine + need;
            self.wakeFront();
            self.wakeCredited();
            return true;
        }
        if (!self.waiters.contains(peer)) self.waiters.pushBack(peer) catch unreachable;
        return false;
    }

    fn borrowAt(self: *const SendQueues, peer: PeerId) ?Timestamp {
        const id = self.ident_of[@intCast(peer)];
        const since = self.held_since[id];
        if (since == 0 or self.credit[id] == 0) return null;
        return since +| self.borrow_after;
    }

    pub fn borrowDue(self: *const SendQueues, clock: Timestamp) ?Timestamp {
        var soonest: ?Timestamp = null;
        for (self.blocked, 0..) |blocked, w| {
            var held = collections.wordBits(w, blocked);
            while (held.next()) |peer| {
                const at = self.borrowAt(peer) orelse continue;
                if (at > clock) soonest = @min(soonest orelse at, at);
            }
        }
        return soonest;
    }

    pub fn wakeBorrowers(self: *SendQueues, now: Timestamp) void {
        for (self.blocked, 0..) |blocked, w| {
            var held = collections.wordBits(w, blocked);
            while (held.next()) |peer| {
                const at = self.borrowAt(peer) orelse continue;
                if (now >= at) self.wake(peer);
            }
        }
    }

    pub fn leaveLine(self: *SendQueues, peer: PeerId) void {
        const at = self.waiters.position(peer) orelse return;
        _ = self.waiters.remove(at);
        self.blocked[@intCast(peer / 64)] &= ~bit(peer);
        self.wakeFront();
        self.wakeCredited();
    }

    /// `trackRoom` was free for the key. A second copy in flight adds to the first's record.
    pub fn trackInFlight(
        self: *SendQueues,
        stamp: GenerationPeerId,
        group: GroupId,
        index: u32,
        need: usize,
        generation: u64,
        now: Timestamp,
        timers: *TimerTable,
    ) void {
        const peer = stamp.peerId();
        const key: SentKey = .{ peer, group, index };
        if (self.sent.getMut(key)) |record| {
            if (record.generation == generation) {
                record.bytes += need;
                return;
            }
            // The write is its own: the old record's bytes are free, and
            // the timer and record it had are this one's.
            const stale = record.bytes;
            _ = timers.cancel(record.timer);
            _ = self.sent.remove(key);
            self.sent_of[@intCast(peer)] -= 1;
            self.sent_id[self.identOf(peer)] -= 1;
            self.freeRoom(peer, stale);
        }
        const event: TimerEvent = .{
            .window_timeout = .{ .peer = stamp, .group = group, .index = index, .generation = generation },
        };
        const timer = timers.arm(now +| self.window_timeout, event) catch unreachable;
        _ = self.sent.put(key, .{ .timer = timer, .bytes = need, .generation = generation }) catch unreachable;
        self.sent_of[@intCast(peer)] += 1;
        self.sent_id[self.identOf(peer)] += 1;
    }

    pub fn windowRelease(self: *SendQueues, peer: PeerId, group: GroupId, index: u32, timers: *TimerTable) ?u64 {
        if (!self.queue.contains(peer)) return null;
        const record = self.sent.remove(.{ peer, group, index }) orelse return null;
        _ = timers.cancel(record.timer);
        self.sent_of[@intCast(peer)] -= 1;
        const id = self.identOf(peer);
        self.sent_id[id] -= 1;
        self.credit[id] = @min(self.max_credit, self.credit[id] +| record.bytes);
        self.freeRoom(peer, record.bytes);
        return record.generation;
    }

    pub fn windowTimeout(self: *SendQueues, key: SentKey, token: Token) ?u64 {
        if (!self.queue.contains(key[0])) return null;
        const record = self.sent.get(key) orelse return null;
        if (!record.timer.eql(token)) return null;
        const held = record.*;
        _ = self.sent.remove(key);
        self.sent_of[@intCast(key[0])] -= 1;
        // A chunk that timed out: the node's credit is gone, and its wait
        // at its share, if it has one, begins again.
        const id = self.identOf(key[0]);
        self.sent_id[id] -= 1;
        self.credit[id] = 0;
        self.held_since[id] = 0;
        self.freeRoom(key[0], held.bytes);
        return held.generation;
    }

    /// The write the last `acquireRoom` was for is not made: its borrow is returned to the byte (rule R11).
    pub fn returnRoom(self: *SendQueues, peer: PeerId, need: usize) void {
        const id = self.identOf(peer);
        self.credit[id] = @min(self.max_credit, self.credit[id] +| self.borrow_debit);
        self.borrow_debit = 0;
        self.freeRoom(peer, need);
    }

    pub fn freeRoom(self: *SendQueues, peer: PeerId, need: usize) void {
        const held = &self.in_flight_of[@intCast(peer)];
        const id = self.identOf(peer);
        assert(held.* >= need and self.in_flight >= need);
        assert(self.in_flight_id[id] >= need);
        held.* -= need;
        self.in_flight_id[id] -= need;
        self.in_flight -= need;
        self.wakeNode(id);
        self.wakeFront();
        self.wakeCredited();
    }

    pub fn hasOwedOffers(self: *const SendQueues, peer: PeerId) bool {
        const q = self.queue.get(peer) orelse return false;
        return self.owed.any(peer) or !q.owed_single.isEmpty();
    }

    pub fn hasOwedAnswers(self: *const SendQueues, peer: PeerId) bool {
        const q = self.queue.get(peer) orelse return false;
        return self.owed_answers.any(peer) or !q.owed_single_answers.isEmpty();
    }

    pub fn hasQueueRoom(self: *const SendQueues, peer: PeerId) bool {
        const q = self.queue.get(peer) orelse return false;
        return q.hasRoom();
    }
};

pub fn Methods(comptime Self: type) type {
    return struct {
        const Catalog = Self.Catalog;
        const Chunk = Self.Chunk;
        const D = Self.D;
        const Entry = Self.Entry;
        const Outcome = Self.Outcome;

        pub fn enqueue(self: *Self, peer: PeerId, item: Queued, urgent: bool) bool {
            return self.sends.send(peer, item, urgent);
        }

        pub fn ownChunk(self: *const Self, item: *const Queued) bool {
            if (item.* != .chunk or item.chunk.solicited) return false;
            const group = &item.chunk.group;
            const index = item.chunk.index;
            return !self.groups.hasBit(group, .received, index) and !self.groups.hasBit(group, .rebuilt, index);
        }

        pub fn armPromise(self: *Self, ask: Ask, peer: PeerId, deadline: Timestamp, now: Timestamp) Error!void {
            const held = self.promises.get(ask, peer);
            if (held == null) {
                if (!self.promises.hasRoom(&self.accounts, ask, peer) or self.timers.isFull()) return error.Full;
            }
            if (held) |token| _ = self.timers.cancel(token);
            const event: TimerEvent = .{
                .promise_due = .{ .ask = ask, .peer = self.slots.stamp(peer), .due = deadline },
            };
            const token = self.timers.arm(self.capAtExpiry(&ask.group, deadline, now), event) catch unreachable;
            self.promises.insert(&self.accounts, ask, peer, token) catch unreachable;
        }

        fn promiseAsks(self: *Self, peer: PeerId, want: *const Want, now: Timestamp, catalog: Catalog) FiniteBitmap {
            const group = want.group;
            if (self.ended(&group)) return .empty;
            const params = D.params(catalog, group.type_id) orelse return .empty;
            // Our probe of the group, settled while queued, is not written
            // (seacast.md 4.6).
            if (want.probe) {
                if (self.groups.get(&group)) |record| {
                    if (record.probe_ok != null) return .empty;
                }
            }
            var asked: FiniteBitmap = .empty;
            var it = want.bits.iterator();
            while (it.next()) |index| {
                const ask: Ask = .init(group, index);
                const waits = self.probeWaits(peer, want, index);
                const is_held = self.held(ask) and !waits;
                if (is_held or self.gated(ask) or self.tiedToRoot(peer, ask)) continue;
                const probe_sent = if (self.groups.get(&group)) |record| record.probe_sent else false;
                if (waits and !probe_sent) {
                    // Our probe, written now: its promise and the verdict's
                    // wait start here, both or neither.
                    if (self.timers.capacity() - self.timers.len() < 2) continue;
                    self.armPromise(ask, peer, now +| params.defer_window, now) catch continue;
                    const record = self.groups.getMut(&group).?;
                    record.probe_sent = true;
                    record.probe_written_at = now;
                    const at = @max(record.duty_at orelse now, now +| params.defer_window);
                    self.armWait(group, record, at, params, now) catch {};
                } else if (want.track_promise and !self.promises.contains(ask, peer)) {
                    // An ask whose promise cannot be recorded is not
                    // written: its retry takes it up. Nor one that is no
                    // longer the ask reserved for the peer.
                    if (!self.askQueuedFor(peer, want, ask)) continue;
                    self.armPromise(ask, peer, now +| params.promise, now) catch continue;
                    self.noteWritten(peer, ask, now +| params.promise, now);
                }
                if (want.sample) self.sampleWritten(peer, ask, params, now);
                const set = asked.setChecked(index);
                assert(set);
            }
            return asked;
        }

        fn filterEntry(self: *Self, peer: PeerId, entry: *Entry, now: Timestamp, catalog: Catalog) bool {
            if (entry.chunk) |*chunk| {
                const group = chunk.group;
                const index = chunk.index;
                const key: state.PairKey = .{ peer, group };
                // A chunk kept at more places than its own is held by a
                // peer that holds it at any of them.
                const peer_holds = self.pairs.hasBits(key).has(index) or held: {
                    const places = D.project(catalog, chunk);
                    for (places.constSlice()) |place| {
                        if (!self.acceptedId(&chunk.cached_id, &place[0], place[1])) continue;
                        if (self.pairs.hasBits(.{ peer, place[0] }).has(place[1])) break :held true;
                    }
                    break :held false;
                };
                // Our answer to the peer's probe is written whatever it holds, once, and only against a claim it
                // was sent (seacast.md 4.6; rule R11).
                const claim = if (entry.solicited) self.takeProbeAnswer(peer, group, index) else null;
                const exempt = if (claim) |probed| under: {
                    const record = self.groups.get(&probed.group) orelse break :under false;
                    if (probed.generation == 0 or record.generation != probed.generation) break :under false;
                    break :under self.pairs.claimSent(.{ peer, probed.group }, probed.generation);
                } else false;
                if (peer_holds and !exempt) {
                    entry.chunk = null;
                } else if (!entry.solicited and self.projected(peer, &group)) {
                    entry.chunk = null;
                    self.unpush(peer, group, index, catalog);
                } else {
                    var sent = self.pairs.sentTo(key) orelse Bitmap.empty;
                    if (sent.setChecked(index)) self.pairs.setSentTo(key, sent) catch {};
                }
            }
            // Nothing is offered of a group that failed level 2 or 3, or
            // ended, since the offer was queued (seacast.md 4.6
            // `drop_group`).
            const Offered = struct {
                fn keep(node: *const Self, have: *const Have) bool {
                    return !have.offer or !(node.dropped(&have.group) or node.ended(&have.group));
                }
            };
            entry.haves.retain(@as(*const Self, self), Offered.keep);
            for (entry.wants.slice()) |*want| want.bits = promiseAsks(self, peer, want, now, catalog);
            const Asked = struct {
                fn keep(_: void, want: *const Want) bool {
                    return !want.bits.isEmpty();
                }
            };
            entry.wants.retain({}, Asked.keep);
            return !entry.isEmpty();
        }

        /// An entry returned is committed: the binding writes it whole or disconnects. Its chunk is lent
        /// until the host's next call into the node. `wait` and `empty` take the peer out of
        /// `nextWritablePeer` until it has something to take.
        pub fn nextToSend(self: *Self, stamp: GenerationPeerId, now: Timestamp, catalog: Catalog) Outcome {
            self.tick(now);
            const peer = self.slots.resolve(stamp) orelse return .empty;
            const q = self.sends.queue.getMut(peer) orelse return .empty;
            assert(self.slots.contains(peer));
            assert(self.config.writer_steps > 0);
            self.sends.clearCancelled(peer);
            var out: Outcome = .{ .send = .{} };
            const entry = &out.send;
            for (0..self.config.writer_steps) |_| {
                if (self.sends.queueOwedRelations(peer)) {
                    // A link counts once our JOIN is queued (seacast.md 4.1
                    // `links`).
                    for (D.joinedTypes(catalog)) |t| self.relink(peer, t);
                }
                if (self.sends.hasOwedAnswers(peer) and q.hasRoom()) {
                    if (popOwedAnswer(self, peer)) |owed| {
                        const answer = owed.place;
                        const item: Queued = .{
                            .chunk = .{
                                .group = answer[0],
                                .index = answer[1],
                                .solicited = true,
                                .credit = owed.credit,
                            },
                        };
                        const queued = self.sends.send(peer, item, false);
                        assert(queued);
                    }
                }
                switch (takeHead(self, peer, true, entry)) {
                    .entry => {
                        if (withOffers(self, peer, entry)) return out;
                        continue;
                    },
                    .passed => continue,
                    .none => {},
                }
                if (q.normal.isEmpty()) {
                    if (self.sends.hasOwedAnswers(peer)) continue;
                    if (self.sends.hasOwedOffers(peer)) {
                        entry.clear();
                        if (withOffers(self, peer, entry)) return out;
                        continue;
                    }
                    self.sends.leaveLine(peer);
                    self.sends.rest(peer);
                    self.joinsDrained(peer);
                    return .empty;
                }

                const k = self.chooseNormalIndex(peer);
                const item = q.normal.constSlice()[k].item;
                var need: usize = 0;
                var acquired = false;
                var wire: SentKey = undefined;
                switch (item) {
                    .chunk => |queued| {
                        const chunk = self.resolveChunk(&queued.group, queued.index) orelse {
                            _ = q.normal.remove(k);
                            self.refundAnswer(peer, queued.group, queued.index, queued.credit, false);
                            continue;
                        };
                        // The chunk's own place is what the wire names,
                        // whichever of its places it was queued at: its
                        // size, its room and its record are all of that
                        // one key (rule R11).
                        wire = .{ peer, chunk.group, chunk.index };
                        const first = !queued.solicited and !self.pairs.firstWritten(.{ peer, chunk.group });
                        need = D.wireSize(catalog, &chunk, first);
                        const room = self.sends.trackRoom(wire, &self.timers);
                        if (need > 0 or room != .free) {
                            if (!self.sends.acquireRoom(peer, need, room, now)) {
                                self.sends.rest(peer);
                                return .wait;
                            }
                            acquired = true;
                        }
                        _ = q.normal.remove(k);
                        entry.clear();
                        entry.chunk = chunk;
                        entry.solicited = queued.solicited;
                        entry.first_of_group = first;
                    },
                    .control => switch (takeHead(self, peer, false, entry)) {
                        .entry => {},
                        .passed, .none => continue,
                    },
                }
                const kept = filterEntry(self, peer, entry, now, catalog);
                const has_chunk = kept and entry.chunk != null;
                if (acquired and !has_chunk) self.sends.returnRoom(peer, need);
                // An answer cut at the write gives back what it was
                // counted for (rule R11).
                if (item == .chunk and !has_chunk) {
                    self.refundAnswer(peer, item.chunk.group, item.chunk.index, item.chunk.credit, false);
                }
                if (!kept) continue;
                if (entry.chunk) |*chunk| {
                    assert(wire[0] == peer and wire[1].eql(&chunk.group) and wire[2] == chunk.index);
                    assert(self.sends.trackRoom(wire, &self.timers) == .free);
                    const generation = if (self.groups.get(&chunk.group)) |record| record.generation else 0;
                    self.sends.trackInFlight(stamp, chunk.group, chunk.index, need, generation, now, &self.timers);
                    if (entry.first_of_group) self.pairs.setFirstWritten(.{ peer, chunk.group });
                }
                if (withOffers(self, peer, entry)) return out;
            }
            self.sends.wake(peer);
            return .again;
        }

        fn withOffers(self: *Self, peer: PeerId, entry: *Entry) bool {
            if (!withOwed(self, peer, entry)) return false;
            if (entry.isEmpty()) return false;
            noteWritten(self, peer, entry);
            assert(!entry.isEmpty());
            return true;
        }

        /// Records the offers written, so that answers to asks on them are exempt from `SERVE_BUDGET`
        /// (seacast.md 4.5 `offers_in`).
        fn noteWritten(self: *Self, peer: PeerId, entry: *Entry) void {
            for (entry.haves.slice()) |*have| {
                const key: state.PairKey = .{ peer, have.group };
                if (have.offer) {
                    self.pairs.addOfferedTo(key, &have.bits.toBitmap()) catch {};
                } else if (have.claim_all) {
                    const record = self.groups.get(&have.group);
                    const live = record != null and !self.expired(&have.group);
                    const reserved = live and
                        if (self.pairs.setClaimSent(key, record.?.generation)) |_| true else |_| false;
                    if (!reserved) have.claim_all = false;
                }
            }
        }

        pub fn chooseNormalIndex(self: *const Self, peer: PeerId) usize {
            const q = self.sends.queue.get(peer) orelse return 0;
            const lane = q.normal.constSlice();
            if (lane.len == 0 or !lane[0].item.isChunk()) return 0;
            return rarestOwn(self, lane) orelse rarest(self, lane);
        }

        fn rarestOwn(self: *const Self, lane: []const Waiting) ?usize {
            var best: ?usize = null;
            var best_holders: usize = std.math.maxInt(usize);
            for (lane, 0..) |*waiting, k| {
                if (waiting.item != .chunk) continue;
                if (!self.ownChunk(&waiting.item)) continue;
                const holders = self.holderCount(&waiting.item.chunk.group, waiting.item.chunk.index);
                if (best == null or holders < best_holders) {
                    best_holders = holders;
                    best = k;
                }
            }
            return best;
        }

        fn rarest(self: *const Self, lane: []const Waiting) usize {
            var best_holders: usize = std.math.maxInt(usize);
            var best: usize = 0;
            for (lane, 0..) |*waiting, i| {
                if (waiting.item != .chunk) break;
                const holders = self.holderCount(&waiting.item.chunk.group, waiting.item.chunk.index);
                if (holders < best_holders) {
                    best_holders = holders;
                    best = i;
                }
            }
            return best;
        }

        fn withOwed(self: *Self, peer: PeerId, entry: *Entry) bool {
            const room = max_entry_control - entry.haves.len;
            var owed_groups: InlineVec(GroupBitmap, max_entry_control) = .{};
            // The lowest group id first: the order is not the table's.
            for (0..self.sends.owed.share) |_| {
                if (owed_groups.len >= room) break;
                const lowest = self.sends.owed.lowest(peer) orelse break;
                const taken = self.sends.owed.take(peer, &lowest[0]).?;
                if (!self.sends.liveEpoch(&taken.group, taken.epoch)) continue;
                if (self.dropped(&taken.group) or self.ended(&taken.group)) continue;
                owed_groups.push(.{ .group = taken.group, .bits = taken.bits }) catch unreachable;
            }
            if (self.sends.queue.getMut(peer)) |q| {
                const bound = q.owed_single.len;
                for (0..bound) |_| {
                    if (owed_groups.len >= room) break;
                    const single = q.owed_single.popFront().?;
                    if (!self.sends.liveEpoch(&single.group, single.epoch)) continue;
                    if (self.dropped(&single.group) or self.ended(&single.group)) continue;
                    if (!self.groups.hasBits(&single.group, .mine)) continue;
                    owed_groups.push(.{ .group = single.group, .bits = .singleton(0) }) catch unreachable;
                }
            }
            for (owed_groups.constSlice()) |*owed| {
                const key: state.PairKey = .{ peer, owed.group };
                var bits = owed.bits.andNot(&self.pairs.pushedBits(key)).andNot(&self.pairs.hasBits(key));
                if (entry.chunk) |*chunk| {
                    if (chunk.group.eql(&owed.group)) bits.clear(chunk.index);
                }
                const finite = bits.finite() orelse continue;
                if (!finite.isEmpty()) entry.haves.push(.initOffer(owed.group, finite)) catch unreachable;
            }
            return !entry.isEmpty();
        }

        const Head = enum {
            none,
            passed,
            entry,
        };

        fn takeHead(self: *Self, peer: PeerId, urgent: bool, entry: *Entry) Head {
            const q = self.sends.queue.getMut(peer) orelse return .none;
            const waiting = if (urgent)
                q.urgent.popFront() orelse return .none
            else if (q.normal.isEmpty())
                return .none
            else
                q.normal.remove(0);
            if (!self.sends.live(&waiting)) return .passed;
            switch (waiting.item) {
                .control => |control| {
                    entry.clear();
                    entry.pushControl(control) catch unreachable;
                    const run = q.len();
                    for (0..run) |_| {
                        const next: ?*const Waiting = if (urgent)
                            q.urgent.front()
                        else if (q.normal.isEmpty())
                            null
                        else
                            &q.normal.constSlice()[0];
                        const behind = next orelse break;
                        if (behind.item != .control) break;
                        if (self.sends.live(behind)) entry.pushControl(behind.item.control) catch break;
                        if (urgent) _ = q.urgent.popFront() else _ = q.normal.remove(0);
                    }
                    return .entry;
                },
                .chunk => |queued| {
                    // The urgent lane holds none: its writer takes no room.
                    assert(!urgent);
                    const chunk = self.resolveChunk(&queued.group, queued.index) orelse return .passed;
                    entry.clear();
                    entry.chunk = chunk;
                    entry.solicited = queued.solicited;
                    return .entry;
                },
            }
        }

        /// Lowest group id, then lowest index, then the single-chunk ring. Null with answers still owed:
        /// the one taken was of a group that ended.
        const OwedPlace = struct { place: GroupIndex, credit: message.ServeCredit };

        fn popOwedAnswer(self: *Self, peer: PeerId) ?OwedPlace {
            const q = self.sends.queue.getMut(peer) orelse return null;
            const answers = &self.sends.owed_answers;
            var answer: OwedPlace = undefined;
            if (answers.lowest(peer)) |lowest| {
                const epoch = answers.get(peer, &lowest[0]).?.epoch;
                if (!self.sends.liveEpoch(&lowest[0], epoch)) {
                    _ = answers.take(peer, &lowest[0]);
                    return null;
                }
                answers.takeIndex(peer, &lowest[0], lowest[1]);
                answer = .{ .place = lowest, .credit = .{} };
            } else {
                const single = q.owed_single_answers.popFront() orelse return null;
                if (!self.sends.liveEpoch(&single.group, single.epoch)) return null;
                answer = .{ .place = .{ single.group, single.index }, .credit = single.credit };
            }
            if (self.chunks.containsKey(answer.place)) return answer;
            self.refundAnswer(peer, answer.place[0], answer.place[1], answer.credit, false);
            return null;
        }
    };
}

test {
    _ = @import("queue_test.zig");
}
