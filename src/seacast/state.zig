//! The records the node's tables are made of (seacast.md 3,
//! seacast-lite.md 8.1).

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const bitmap_words = bitmap.bitmap_words;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const Error = collections.Error;
const InlineVec = collections.InlineVec;
const PeerBits = collections.PeerBits;
const PeerSets = collections.PeerSets;
const PreallocDeque = collections.PreallocDeque;
const PreallocMap = collections.PreallocMap;
const PreallocVec = collections.PreallocVec;
const Pass = collections.Pass;
const tableSeed = collections.tableSeed;
const message = @import("message.zig");
const Control = message.Control;
const Join = message.Join;
const Queued = message.Queued;
const Token = @import("timers.zig").Token;
const types = @import("types.zig");
const Ask = types.Ask;
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const GroupState = types.GroupState;
const GroupToken = types.GroupToken;
const HaveEntry = types.HaveEntry;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const PushEntry = types.PushEntry;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

pub const max_gossip_groups: usize = 64;
pub const max_gossip_windows: usize = 8;

/// What `nextToSend` gives a peer's writer (seacast.md 4.11).
pub fn DispatchOutcome(comptime Buffer: type) type {
    return union(enum) {
        send: message.QueueEntry(Buffer),
        /// In the line for window bytes: the peer is made ready again when
        /// its turn comes.
        wait,
        /// The call's steps ran out with more to look at (`writer_steps`):
        /// the peer stays ready and nothing owed to it is lost.
        again,
        empty,
    };
}

/// What waits in a lane, with the cancel epoch it was queued in: one whose
/// group was cancelled in that epoch or a later one is never written.
pub const Waiting = struct {
    item: Queued,
    epoch: u64,

    /// The group whose cancelling takes the item with it. A holding still
    /// leaves (seacast-lite.md 8.1).
    pub fn cancelGroup(self: *const Waiting) ?GroupId {
        return switch (self.item) {
            .chunk => |chunk| chunk.group,
            .control => |control| switch (control) {
                .have => |have| if (have.offer) have.group else null,
                .want => |want| want.group,
                .join, .graft, .prune => null,
            },
        };
    }
};

pub const OwedGroup = struct {
    group: GroupId,
    epoch: u64,
    /// Of an answer: what it was counted for (`message.ServeCredit`).
    credit: message.ServeCredit = .{},
    /// Of an answer: its index. An answer that was counted for something
    /// is owed here whatever its group's size, so that what it was
    /// counted for stays with it (rule R11). Below `max_bitmap_bits`.
    index: u16 = 0,
};

/// The two-lane send queue of one peer (seacast-lite.md 7, 8.2).
pub const PeerQueue = struct {
    urgent: PreallocDeque(Waiting),
    normal: PreallocVec(Waiting),
    max_entries: usize,
    /// The offers and the answers a full queue refused, of the groups of one
    /// chunk, oldest first. Full, the oldest goes.
    owed_single: PreallocDeque(OwedGroup),
    owed_single_answers: PreallocDeque(OwedGroup),
    /// JOINs, GRAFTs and PRUNEs a full queue refused, and those handed over
    /// since, in order.
    owed_relations: PreallocDeque(Control),
    /// The cancellations the lanes were last cleared of.
    cleared: u64 = 0,

    pub fn init(
        allocator: Allocator,
        max_entries: usize,
        max_single: usize,
        max_types: usize,
    ) Allocator.Error!PeerQueue {
        var urgent = try PreallocDeque(Waiting).init(allocator, max_entries);
        errdefer urgent.deinit(allocator);
        var normal = try PreallocVec(Waiting).init(allocator, max_entries);
        errdefer normal.deinit(allocator);
        var owed_single = try PreallocDeque(OwedGroup).init(allocator, max_single);
        errdefer owed_single.deinit(allocator);
        var owed_single_answers = try PreallocDeque(OwedGroup).init(allocator, max_single);
        errdefer owed_single_answers.deinit(allocator);
        // A JOIN a type besides: a link's JOINs are never dropped.
        const relations = std.math.add(usize, max_entries, max_types) catch return error.OutOfMemory;
        const owed_relations = try PreallocDeque(Control).init(allocator, relations);
        return .{
            .urgent = urgent,
            .normal = normal,
            .max_entries = max_entries,
            .owed_single = owed_single,
            .owed_single_answers = owed_single_answers,
            .owed_relations = owed_relations,
        };
    }

    pub fn deinit(self: *PeerQueue, allocator: Allocator) void {
        self.owed_relations.deinit(allocator);
        self.owed_single_answers.deinit(allocator);
        self.owed_single.deinit(allocator);
        self.normal.deinit(allocator);
        self.urgent.deinit(allocator);
        self.* = undefined;
    }

    pub fn clear(self: *PeerQueue) void {
        self.urgent.clear();
        self.normal.clear();
        self.owed_single.clear();
        self.owed_single_answers.clear();
        self.owed_relations.clear();
        self.cleared = 0;
    }

    pub fn len(self: *const PeerQueue) usize {
        return self.urgent.len + self.normal.len;
    }

    pub fn isEmpty(self: *const PeerQueue) bool {
        return self.urgent.isEmpty() and self.normal.isEmpty();
    }

    pub fn hasRoom(self: *const PeerQueue) bool {
        return self.len() < self.max_entries;
    }

    pub fn hasChunks(self: *const PeerQueue) bool {
        for (self.normal.constSlice()) |waiting| {
            if (waiting.item.isChunk()) return true;
        }
        return false;
    }
};

/// Indices of groups of more than one chunk owed to peers. Every peer has
/// its own equal share of the pairs, so what is owed to one takes no room
/// of another's, and a peer's lowest pair is found in its share alone.
pub const Owed = struct {
    entries: []Entry,
    counts: []u32,
    share: usize,

    pub const Entry = struct {
        group: GroupId,
        bits: Bitmap,
        epoch: u64,
    };

    pub fn init(allocator: Allocator, pairs: usize, max_peers: usize) Allocator.Error!Owed {
        const share = if (max_peers == 0) 0 else pairs / max_peers;
        const total = std.math.mul(usize, share, max_peers) catch return error.OutOfMemory;
        const entries = try allocator.alloc(Entry, total);
        errdefer allocator.free(entries);
        const counts = try allocator.alloc(u32, max_peers);
        @memset(counts, 0);
        return .{ .entries = entries, .counts = counts, .share = share };
    }

    pub fn deinit(self: *Owed, allocator: Allocator) void {
        allocator.free(self.counts);
        allocator.free(self.entries);
        self.* = undefined;
    }

    /// What `peer` is owed, in no order.
    pub fn of(self: *const Owed, peer: PeerId) []Entry {
        assert(peer < self.counts.len);
        const p: usize = @intCast(peer);
        assert(self.counts[p] <= self.share);
        return self.entries[p * self.share ..][0..self.counts[p]];
    }

    fn find(self: *const Owed, peer: PeerId, group: *const GroupId) ?usize {
        for (self.of(peer), 0..) |*entry, i| {
            if (entry.group.eql(group)) return i;
        }
        return null;
    }

    pub fn any(self: *const Owed, peer: PeerId) bool {
        return self.of(peer).len > 0;
    }

    pub fn count(self: *const Owed, peer: PeerId) usize {
        return self.of(peer).len;
    }

    pub fn get(self: *const Owed, peer: PeerId, group: *const GroupId) ?*Entry {
        const at = self.find(peer, group) orelse return null;
        return &self.of(peer)[at];
    }

    /// `error.Full`: the pair is past the peer's share, and nothing is owed
    /// of it.
    pub fn add(self: *Owed, peer: PeerId, group: GroupId, bits: *const Bitmap, epoch: u64) Error!void {
        if (bits.isEmpty()) return;
        if (self.get(peer, &group)) |entry| {
            entry.bits.bitOrAssign(bits);
            entry.epoch = @max(entry.epoch, epoch);
            return;
        }
        const p: usize = @intCast(peer);
        if (self.counts[p] >= self.share) return error.Full;
        self.entries[p * self.share + self.counts[p]] = .{ .group = group, .bits = bits.*, .epoch = epoch };
        self.counts[p] += 1;
    }

    /// The lowest group id owed to `peer` and the lowest index owed of it.
    pub fn lowest(self: *const Owed, peer: PeerId) ?GroupIndex {
        var best: ?GroupIndex = null;
        for (self.of(peer)) |*entry| {
            const index = entry.bits.firstIndex() orelse continue;
            if (best == null or entry.group.order(&best.?[0]) == .lt) best = .{ entry.group, index };
        }
        return best;
    }

    pub fn take(self: *Owed, peer: PeerId, group: *const GroupId) ?Entry {
        const at = self.find(peer, group) orelse return null;
        const held = self.of(peer);
        const entry = held[at];
        held[at] = held[held.len - 1];
        self.counts[@intCast(peer)] -= 1;
        return entry;
    }

    pub fn takeIndex(self: *Owed, peer: PeerId, group: *const GroupId, index: u32) void {
        const entry = self.get(peer, group) orelse return;
        entry.bits.clear(index);
        if (entry.bits.isEmpty()) _ = self.take(peer, group);
    }

    pub fn dropPeer(self: *Owed, peer: PeerId) void {
        assert(peer < self.counts.len);
        self.counts[@intCast(peer)] = 0;
    }
};

/// Everything kept of one connection by the peer alone, or by peer and type
/// (seacast.md 3). Reset when the connection closes.
pub const Peer = struct {
    /// The connection's node, taken at `connectPeer`.
    node_id: NodeId = @splat(0),
    join_recv: PreallocMap(TypeId, Join),
    join_sent: PreallocMap(TypeId, Join),
    /// The last pass over peers that took this one (`Node.mark`).
    mark: u64 = 0,
    /// The host's word on the link: behind on what it is sent.
    slow: bool = false,
    /// What this node holds was not all told the peer when it entered a
    /// relation, its queue and what it is owed having had no room
    /// (`Node.joins_unserved`); its writer has taken everything since;
    /// and the pass under way tells it the rest.
    joins_unserved: bool = false,
    joins_drained: bool = false,
    joins_retold: bool = false,
    /// A table of the join announcements had no room for the peer: the
    /// relations it is in are looked through for it again, a heartbeat on
    /// (`gossip.rescanJoins`), and `joins_refused` says the tables had
    /// none then either.
    joins_dirty: bool = false,
    joins_refused: bool = false,
    /// The types the peer took its JOIN back for (`onLeave`), a bit a type
    /// id, whose relations, GRAFTs and backoffs are still being cleared,
    /// and the reclaim lap they are clean after. Such a link does not count
    /// again before.
    leaving: [4]u64 = @splat(0),
    leaving_lap: u64 = 0,

    pub fn init(allocator: Allocator, max_types: usize, seed: u64) Allocator.Error!Peer {
        var join_recv = try PreallocMap(TypeId, Join).init(allocator, max_types, tableSeed(seed, 0));
        errdefer join_recv.deinit(allocator);
        const join_sent = try PreallocMap(TypeId, Join).init(allocator, max_types, tableSeed(seed, 1));
        return .{ .join_recv = join_recv, .join_sent = join_sent };
    }

    pub fn deinit(self: *Peer, allocator: Allocator) void {
        self.join_sent.deinit(allocator);
        self.join_recv.deinit(allocator);
        self.* = undefined;
    }

    pub fn reset(self: *Peer) void {
        self.join_recv.clear();
        self.join_sent.clear();
        self.* = .{ .join_recv = self.join_recv, .join_sent = self.join_sent };
    }
};

/// A set of peers, named by how it is read from the node's bitmasks, a word
/// at a time: nothing is copied out of the node.
pub const PeerSet = union(enum) {
    /// The links of a type (`links(T)`).
    links: TypeId,
    /// The peers that push us a type, family and colour (`in_pushers`).
    in: RelationSet,
    /// The peers we push a type, family and colour (`out_pushees`).
    out: RelationSet,
    /// The peers in one direction only of a type, family and colour.
    one_way: RelationSet,
    /// The links that push us a family in any of the type's colours
    /// (`suppression_scope`); the last field is the number of colours.
    scope: RelationSet,
    /// The links in no relation of a family, in any of the type's colours.
    unrelated: RelationSet,
    /// The peers with a standing request for a chunk.
    standing: GroupIndex,
    /// The peers that claim a whole group.
    claims: GroupId,
    /// The askers whose probe of our claim waits for a chunk not yet stored.
    probe_waiting: GroupIndex,
};

/// A candidate of a push, with what `choosePush` orders it by.
pub const PushCand = struct {
    /// On a link the host called slow: after those that are not.
    slow: bool,
    unproven: bool,
    known: u32,
    tie: struct { u64, NodeId },
    peer: PeerId,
};

/// A type, family and colour.
pub const RelationSet = struct { TypeId, FamilyId, Colour };

/// A push relation: peer, type, family, colour.
pub const RelationKey = struct { PeerId, TypeId, FamilyId, Colour };

/// One direction of the push relations (`push_in` or `push_out`,
/// seacast.md 3): the peers of each type, family and colour as a bitmask.
pub const Relations = struct {
    sets: PeerSets(RelationSet),
    count_held: usize = 0,

    pub fn init(allocator: Allocator, key_count: usize, max_peers: usize, seed: u64) Allocator.Error!Relations {
        return .{ .sets = try PeerSets(RelationSet).init(allocator, key_count, max_peers, seed) };
    }

    pub fn deinit(self: *Relations, allocator: Allocator) void {
        self.sets.deinit(allocator);
        self.* = undefined;
    }

    pub fn len(self: *const Relations) usize {
        return self.count_held;
    }

    pub fn isEmpty(self: *const Relations) bool {
        return self.count_held == 0;
    }

    pub fn contains(self: *const Relations, key: RelationKey) bool {
        return self.sets.contains(.{ key[1], key[2], key[3] }, key[0]);
    }

    /// Whether `insert` would keep the relation: admission, before a yes.
    pub fn hasRoom(self: *const Relations, key: RelationKey) bool {
        return self.sets.hasRoom(.{ key[1], key[2], key[3] });
    }

    /// `true` if added, `false` if it was held.
    pub fn insert(self: *Relations, key: RelationKey) Error!bool {
        const set: RelationSet = .{ key[1], key[2], key[3] };
        if (self.sets.contains(set, key[0])) return false;
        try self.sets.insert(set, key[0]);
        self.count_held += 1;
        return true;
    }

    /// Whether the relation was held.
    pub fn remove(self: *Relations, key: RelationKey) bool {
        const held = self.sets.remove(.{ key[1], key[2], key[3] }, key[0]);
        if (held) self.count_held -= 1;
        return held;
    }

    /// Takes out of every relation the peers that are not linked for its
    /// type, in steps: a relation is a link's, and goes with it.
    pub fn sweepPeers(self: *Relations, which: Pass, budget: *u32, linked: *const PeerSets(TypeId)) bool {
        const Step = struct {
            linked: *const PeerSets(TypeId),
            removed: usize = 0,

            fn keep(step: *@This(), key: *const RelationSet, row: []u64) bool {
                const links = step.linked.row(key[0]);
                for (row, 0..) |*row_word, w| {
                    const mask: u64 = if (links) |words| words[w] else 0;
                    step.removed += @popCount(row_word.* & ~mask);
                    row_word.* &= mask;
                }
                return true;
            }
        };
        assert(linked.width() == self.sets.width());
        var step: Step = .{ .linked = linked };
        const done = self.sets.sweep(which, budget, &step, Step.keep);
        self.count_held -= step.removed;
        return done;
    }

    /// Word `w` of the peers of a type, family and colour.
    pub fn word(self: *const Relations, set: RelationSet, w: usize) u64 {
        return self.sets.word(set, w);
    }

    /// Word `w` of the peers of a type and family in any of its `m` colours.
    pub fn familyWord(self: *const Relations, t: TypeId, fam: FamilyId, m: Colour, w: usize) u64 {
        var result: u64 = 0;
        for (0..m) |c| result |= self.sets.word(.{ t, fam, @intCast(c) }, w);
        return result;
    }

    pub fn count(self: *const Relations, set: RelationSet) usize {
        return self.sets.count(set);
    }

    /// Whether `peer` is in the relation of a type and family in any of its
    /// `m` colours.
    pub fn anyColour(self: *const Relations, peer: PeerId, t: TypeId, fam: FamilyId, m: Colour) bool {
        for (0..m) |c| {
            if (self.sets.contains(.{ t, fam, @intCast(c) }, peer)) return true;
        }
        return false;
    }

    /// Whether `peer` is in any relation. A walk over the keys.
    pub fn related(self: *const Relations, peer: PeerId) bool {
        var it = self.sets.keys();
        while (it.next()) |key| {
            if (self.sets.contains(key.*, peer)) return true;
        }
        return false;
    }

    /// The relations of `peer`, of type `t` only if one is given, by a walk
    /// over the keys.
    pub fn of(self: *const Relations, peer: PeerId, t: ?TypeId) OfPeer {
        return .{ .relations = self, .keys = self.sets.keys(), .peer = peer, .type_id = t };
    }

    pub const OfPeer = struct {
        relations: *const Relations,
        keys: PeerSets(RelationSet).KeyIterator,
        peer: PeerId,
        type_id: ?TypeId,

        pub fn next(it: *OfPeer) ?RelationSet {
            while (it.keys.next()) |key| {
                if (it.type_id) |t| {
                    if (key[0] != t) continue;
                }
                if (it.relations.sets.contains(key.*, it.peer)) return key.*;
            }
            return null;
        }
    };

    pub fn keys(self: *const Relations) PeerSets(RelationSet).KeyIterator {
        return self.sets.keys();
    }

    /// The peers of a type, family and colour, in peer id order.
    pub fn peers(self: *const Relations, set: RelationSet) PeerBits {
        return self.sets.iterator(set);
    }
};

/// The bitmaps of a group's record. Each is unset until it is first written.
pub const GroupBits = enum(u3) {
    received,
    rebuilt,
    mine,
    interest,
    /// As a source: the indices acknowledged.
    origin,

    const count: usize = 5;
};

/// Where one of a record's bitmaps is: in the record while it names no index
/// past 63, else in the record's row of `Groups.wide`.
const KeptBits = union(enum) {
    unset,
    narrow: struct { inverted: bool, word: u64 },
    wide,
};

/// How our probe of a claimant ended (`settle_probe`).
pub const ProbeOutcome = enum {
    /// No verdict: the probe was not written in time, or the claimant left.
    none,
    passed,
    failed,
};

pub const max_ask_spread: usize = 4;

/// A node the asks of a group are given to: its account, the connection
/// last asked, the asks given it in this run and the time of the last: when
/// it was queued, and from its write when it was written.
pub const AskSpread = struct {
    account: u32 = Accounts.none,
    peer: PeerId = 0,
    count: u16 = 0,
    at: Timestamp = 0,
};

/// How a node did with the asks of a group, until `until`
/// (`Node.kept_parks`).
pub const Provider = struct {
    state: enum { asked, proven, parked },
    until: Timestamp,
};

/// The one ask of a `(group, index)` that is out, and what is kept for its
/// answer (rule R10). `queued`: it waits unwritten with `peer`, and is
/// taken back before another is made. `promised`: it was written and its
/// promise is open. `written`: it was written and its promise closed with
/// the place still empty; the answer may come until `deadline`. Until
/// `deadline`, or while the promise is open, no other peer is asked for
/// the index. `verifying`: a copy of the chunk waits for the host's verdict;
/// `deadline` is then the number of that copy's job, and the index is kept
/// until the job is done with, whatever the time (`pull.zig`
/// `holdVerifying`). `account` is charged for it and `bytes` are kept free
/// for its answer; both go with the record.
pub const Reservation = struct {
    peer: GenerationPeerId,
    deadline: Timestamp,
    account: u32,
    held: Held,

    pub const State = enum(u2) { queued, written, promised, verifying };
    pub const Held = packed struct(u32) { bytes: u30, state: State };
    pub const max_bytes: usize = std.math.maxInt(u30);
};

/// Everything kept of one group. A field is null until it is first written.
pub const Group = struct {
    /// Of this record among all the node has made: what a job names with
    /// the group (rule R5). 64 bits, from one: it does not wrap.
    generation: u64,
    /// The group's object type: set when the group is opened.
    t_of: ?TypeId = null,
    hdr: ?Shape = null,
    /// Whether the domain has authenticated the group: asked once.
    authentic: bool = false,
    /// When the group leaves the domain's window (`deadline`).
    deadline: ?Timestamp = null,
    state: ?GroupState = null,
    bits: [GroupBits.count]KeptBits = @splat(.unset),
    wide: ?u32 = null,
    stop_pull: ?bool = null,
    /// The indices asked for whose ask is out (`Node.reserved`).
    asks_open: u16 = 0,
    /// Whether a holding of this group has gone out with `claim_all`.
    claimed_all: bool = false,
    known_at: ?Timestamp = null,
    last_activity: ?Timestamp = null,
    reconsider_at: ?Timestamp = null,
    /// The one timer of the delayed decode duty.
    reconsider_timer: ?Token = null,
    /// The number of the decode the host was last asked for, which its
    /// result names; zero while none is awaited.
    decode_job: u64 = 0,
    deferred: ?bool = null,
    waited: ?bool = null,
    probe: ?u32 = null,
    /// The claimant probed: its connection, so that one that closed is not
    /// taken for the next with its id.
    probed: ?GenerationPeerId = null,
    probe_ok: ?ProbeOutcome = null,
    /// Whether the probe's WANT was written: its promise and the verdict's
    /// wait start there (`probe_sent`).
    probe_sent: bool = false,
    /// The claimant's copy of the probed chunk came and got no verdict
    /// here, for want of room or of time: the probe gets none (rule R10).
    probe_inconclusive: bool = false,
    /// The duty's own time when the claim deferred it (`duty_at`).
    duty_at: ?Timestamp = null,
    rsample_step: ?usize = null,
    rsample_final: ?bool = null,
    /// When the probe's WANT was written: its verdict takes a whole
    /// `DEFER_WINDOW` from then (seacast.md 4.6).
    probe_written_at: ?Timestamp = null,
    /// Ended, with the tables having had no room to clear it: nothing of
    /// the group is served, stored or sent, and it is kept out until this
    /// time as by a tombstone, which it is given when there is room.
    ended_until: ?Timestamp = null,
    /// At `K` with no room for its decode: taken up when there is.
    ready: bool = false,
    /// The object rebuilt under this record is with the host, and no
    /// level 3 verdict on it was taken (`popDelivery`, `dropDelivered`).
    delivery_out: bool = false,
    /// The next peer of the scope to tell our holding, and the next index
    /// whose standing requests past the group's count go: work an arrival
    /// left for `advance` (rule R9).
    tell_next: ?u32 = null,
    beyond_next: ?u32 = null,
    /// The one timer of the asks that had no room when they were due, and
    /// the next index of the group's ledger to ask for when it has fired:
    /// such an ask is on no record of its own (rule R10).
    asks_timer: ?Token = null,
    asks_next: ?u32 = null,
    /// The group's asks fell due again while the walk from `asks_next` was
    /// under way: it goes on from where it is, and another follows it.
    asks_again: bool = false,
    /// The group's asks are due and no table had room to say so: the
    /// heartbeat's pass over the groups takes them up.
    asks_held: bool = false,
    /// An ask of the group was kept from nodes that had proved nothing,
    /// past their share (`pull.unprovenShare`): the first chunk of the
    /// group that passes its proof has the group's asks taken up.
    asks_kept: bool = false,
    /// An offer of the group was put on record while nothing could be
    /// asked for, the domain not telling of the group yet: its asks are
    /// made when the domain does (`groups.zig` `offersDue`).
    asks_gated: bool = false,
    /// The next peer to count among the holders of the group, which
    /// opened with what peers said of it on record, and where its count
    /// is: zero before its claim, then one past the last index counted.
    /// Work an arrival left for `advance` (rule R9).
    import_next: ?u32 = null,
    import_index: u32 = 0,
    /// The nodes the group's asks were last given to, each with how many
    /// since it was first given one and when it was last (`ask_spread`).
    spread: [max_ask_spread]AskSpread = @splat(.{}),
    /// The node whose chunk of the group last passed its proof: a
    /// provider, whether or not `Node.kept_parks` had room to say so.
    provider: ?NodeId = null,

    pub fn isOpen(self: *const Group) bool {
        return self.t_of != null;
    }
};

/// The groups a node keeps anything of, a record each (seacast.md 3,
/// seacast-lite.md 8.1).
///
/// Two limits, each `max_groups`: on the groups that are open, and on those
/// that are not, which peers name before any chunk of them is accepted.
/// Neither kind can take the other's room. A write past a limit is refused
/// with `error.Full` and changes nothing.
pub const Groups = struct {
    recs: PreallocMap(GroupId, Group),
    open_count: usize = 0,
    max_groups: usize,
    /// The bitmaps that name an index past 63, a row a group that has one.
    wide: [][GroupBits.count]Bitmap,
    free_rows: []u32,
    free_len: usize,
    next_generation: u64 = 1,
    /// The open groups of each type, and the open places kept for each
    /// joined type against the others (`CapacityConfig.minGroupsPerType`).
    open_of: [256]u32 = @splat(0),
    reserve: usize = 0,

    pub fn init(allocator: Allocator, max_groups: usize, max_wide_groups: usize, seed: u64) Allocator.Error!Groups {
        if (max_wide_groups > std.math.maxInt(u32)) return error.OutOfMemory;
        const records = std.math.mul(usize, max_groups, 2) catch return error.OutOfMemory;
        var recs = try PreallocMap(GroupId, Group).init(allocator, records, seed);
        errdefer recs.deinit(allocator);
        const wide = try allocator.alloc([GroupBits.count]Bitmap, max_wide_groups);
        errdefer allocator.free(wide);
        const free_rows = try allocator.alloc(u32, max_wide_groups);
        for (free_rows, 0..) |*row, i| row.* = @intCast(max_wide_groups - 1 - i);
        return .{
            .recs = recs,
            .max_groups = max_groups,
            .wide = wide,
            .free_rows = free_rows,
            .free_len = max_wide_groups,
        };
    }

    pub fn deinit(self: *Groups, allocator: Allocator) void {
        allocator.free(self.free_rows);
        allocator.free(self.wide);
        self.recs.deinit(allocator);
        self.* = undefined;
    }

    pub fn bits(self: *const Groups, group: *const GroupId, field: GroupBits) ?Bitmap {
        const record = self.recs.get(group.*) orelse return null;
        switch (record.bits[@intFromEnum(field)]) {
            .unset => return null,
            .narrow => |narrow| {
                var words: [bitmap_words]u64 = @splat(0);
                words[0] = narrow.word;
                return .fromRaw(narrow.inverted, words);
            },
            .wide => return self.wide[record.wide.?][@intFromEnum(field)],
        }
    }

    pub fn hasBits(self: *const Groups, group: *const GroupId, field: GroupBits) bool {
        const record = self.recs.get(group.*) orelse return false;
        return record.bits[@intFromEnum(field)] != .unset;
    }

    /// Whether `field` of `group` is set and holds `index`.
    pub fn hasBit(self: *const Groups, group: *const GroupId, field: GroupBits, index: u32) bool {
        const held = self.bits(group, field) orelse return false;
        return held.has(index);
    }

    fn isNarrow(value: *const Bitmap) bool {
        return std.mem.allEqual(u64, value.words[1..], 0);
    }

    /// Whether `putBits` of `value` would be kept: admission, before
    /// anything that goes with it is written (rule R7).
    pub fn canPutBits(self: *const Groups, group: *const GroupId, value: *const Bitmap) bool {
        const record = self.recs.get(group.*) orelse {
            return self.canRecord(group) and (isNarrow(value) or self.free_len > 0);
        };
        return isNarrow(value) or record.wide != null or self.free_len > 0;
    }

    /// Writes one of `group`'s bitmaps, its record made if it has none.
    pub fn putBits(self: *Groups, group: GroupId, field: GroupBits, value: Bitmap) Error!void {
        if (!self.canPutBits(&group, &value)) return error.Full;
        const record = try self.rec(group);
        const at = @intFromEnum(field);
        if (isNarrow(&value)) {
            record.bits[at] = .{ .narrow = .{ .inverted = value.inverted, .word = value.words[0] } };
            return;
        }
        if (record.wide == null) self.takeRow(record);
        self.wide[record.wide.?][at] = value;
        record.bits[at] = .wide;
    }

    fn takeRow(self: *Groups, record: *Group) void {
        assert(record.wide == null and self.free_len > 0);
        self.free_len -= 1;
        record.wide = self.free_rows[self.free_len];
    }

    /// Gives `group`'s record its row for bitmaps past index 63 now, so that
    /// no later write of one is refused (rule R7).
    pub fn reserveWide(self: *Groups, group: GroupId) Error!void {
        const has_row = if (self.recs.get(group)) |record| record.wide != null else false;
        if (has_row) return;
        if (self.free_len == 0) return error.Full;
        const record = try self.rec(group);
        self.takeRow(record);
    }

    /// Takes back a `reserveWide` no bitmap has been written to since.
    pub fn unreserveWide(self: *Groups, group: *const GroupId) void {
        const record = self.recs.getMut(group.*).?;
        for (record.bits) |kept| assert(kept != .wide);
        assert(self.free_len < self.free_rows.len);
        self.free_rows[self.free_len] = record.wide.?;
        self.free_len += 1;
        record.wide = null;
    }

    /// Sets `index` in one of `group`'s bitmaps, from empty if it is unset.
    /// `index` must be below `max_bitmap_bits`.
    pub fn setBit(self: *Groups, group: GroupId, field: GroupBits, index: u32) Error!void {
        var value = self.bits(&group, field) orelse Bitmap.empty;
        value.set(index);
        try self.putBits(group, field, value);
    }

    pub fn clearBit(self: *Groups, group: GroupId, field: GroupBits, index: u32) void {
        var value = self.bits(&group, field) orelse return;
        value.clear(index);
        self.putBits(group, field, value) catch unreachable;
    }

    pub fn get(self: *const Groups, group: *const GroupId) ?*const Group {
        return self.recs.get(group.*);
    }

    pub fn getMut(self: *Groups, group: *const GroupId) ?*Group {
        return self.recs.getMut(group.*);
    }

    /// Whether `group` has a record or may be given one.
    pub fn canRecord(self: *const Groups, group: *const GroupId) bool {
        if (self.recs.containsKey(group.*)) return true;
        return self.recs.len() - self.open_count < self.max_groups and self.recs.hasRoom(group.*);
    }

    /// `group`'s record, made if it has none.
    pub fn rec(self: *Groups, group: GroupId) Error!*Group {
        if (!self.canRecord(&group)) return error.Full;
        const fresh: Group = .{ .generation = self.next_generation };
        const before = self.recs.len();
        const record = try self.recs.getOrPut(group, fresh);
        if (self.recs.len() != before) self.next_generation += 1;
        return record;
    }

    /// A generation no record has: for a group kept outside the records
    /// until it is opened, which its record then takes (`adopt`).
    pub fn takeGeneration(self: *Groups) u64 {
        const generation = self.next_generation;
        self.next_generation += 1;
        return generation;
    }

    /// Gives `group`'s record the generation `takeGeneration` gave: what
    /// was handed out under it is the record's from now on.
    pub fn adopt(self: *Groups, group: *const GroupId, generation: u64) void {
        const record = self.recs.getMut(group.*).?;
        assert(generation != 0 and generation < self.next_generation);
        record.generation = generation;
    }

    /// Opens `group` as an object of type `t`. `error.Full`, with nothing
    /// changed, at the limit on open groups.
    pub fn open(self: *Groups, group: GroupId, t: TypeId) Error!void {
        if (self.recs.getMut(group)) |record| {
            if (record.t_of == null) {
                if (self.open_count >= self.max_groups) return error.Full;
                self.open_count += 1;
                self.open_of[t] += 1;
            }
            assert(record.t_of == null or record.t_of.? == t);
            record.t_of = t;
            return;
        }
        if (self.open_count >= self.max_groups) return error.Full;
        const record = try self.recs.getOrPut(group, .{ .generation = self.next_generation });
        self.next_generation += 1;
        record.t_of = t;
        self.open_count += 1;
        self.open_of[t] += 1;
    }

    /// Whether `open` of `group` would be taken.
    pub fn canOpen(self: *const Groups, group: *const GroupId) bool {
        if (self.recs.get(group.*)) |record| return record.t_of != null or self.open_count < self.max_groups;
        return self.open_count < self.max_groups and self.recs.hasRoom(group.*);
    }

    /// Whether a group of type `t` may take an open place and leave each
    /// other type of `joined` the places kept for it: a type below its
    /// `reserve` always may, and one at or past it only out of what the
    /// others' shortfalls leave. So no type's groups, in any number, keep
    /// another type from `reserve` open groups of its own.
    pub fn typeRoom(self: *const Groups, t: TypeId, joined: []const TypeId) bool {
        assert(joined.len <= collections.max_joined_types);
        if (self.open_count >= self.max_groups) return false;
        if (self.open_of[t] < self.reserve) return true;
        var kept: usize = 0;
        for (joined) |other| {
            if (other != t) kept += self.reserve -| self.open_of[other];
        }
        return self.open_count + kept < self.max_groups;
    }

    /// `canOpen` for a group that is not open yet, within its type's room.
    pub fn canOpenIn(self: *const Groups, group: *const GroupId, joined: []const TypeId) bool {
        if (self.recs.get(group.*)) |record| {
            if (record.t_of != null) return true;
        }
        return self.canOpen(group) and self.typeRoom(group.type_id, joined);
    }

    /// `open` of `group` as its own type, within its type's room.
    pub fn openIn(self: *Groups, group: GroupId, joined: []const TypeId) Error!void {
        if (!self.canOpenIn(&group, joined)) return error.Full;
        return self.open(group, group.type_id);
    }

    /// Takes back the `open` of a group that had a record before it.
    pub fn unopen(self: *Groups, group: *const GroupId) void {
        const record = self.recs.getMut(group.*).?;
        assert(record.t_of != null and self.open_count > 0);
        assert(self.open_of[record.t_of.?] > 0);
        self.open_of[record.t_of.?] -= 1;
        record.t_of = null;
        self.open_count -= 1;
    }

    pub fn remove(self: *Groups, group: *const GroupId) ?Group {
        const record = self.recs.remove(group.*) orelse return null;
        if (record.t_of) |t| {
            assert(self.open_count > 0 and self.open_of[t] > 0);
            self.open_count -= 1;
            self.open_of[t] -= 1;
        }
        if (record.wide) |row| {
            assert(self.free_len < self.free_rows.len);
            self.free_rows[self.free_len] = row;
            self.free_len += 1;
        }
        return record;
    }

    pub fn openCount(self: *const Groups) usize {
        return self.open_count;
    }

    pub fn len(self: *const Groups) usize {
        return self.recs.len();
    }

    pub fn isEmpty(self: *const Groups) bool {
        return self.recs.isEmpty();
    }

    pub fn token(self: *const Groups, group: *const GroupId) ?GroupToken {
        const record = self.recs.get(group.*) orelse return null;
        return .{ .group = group.*, .generation = record.generation };
    }

    /// The record `group_token` was made for, if it is still the group's.
    pub fn resolve(self: *Groups, group_token: GroupToken) ?*Group {
        const record = self.recs.getMut(group_token.group) orelse return null;
        return if (record.generation == group_token.generation) record else null;
    }

    pub fn iterator(self: *const Groups) PreallocMap(GroupId, Group).Iterator {
        return self.recs.iterator();
    }

    pub fn iteratorMut(self: *Groups) PreallocMap(GroupId, Group).IteratorMut {
        return self.recs.iteratorMut();
    }

    /// Shows every record to `visit`, in steps (`PreallocMap.sweep`).
    pub fn sweep(
        self: *Groups,
        which: Pass,
        budget: *u32,
        context: anytype,
        comptime visit: fn (@TypeOf(context), *const GroupId, *Group) void,
    ) bool {
        const Step = struct {
            fn keep(ctx: @TypeOf(context), group: *const GroupId, record: *Group) bool {
                visit(ctx, group, record);
                return true;
            }
        };
        return self.recs.sweep(which, budget, context, Step.keep);
    }
};

/// A value per ask and peer. `peers` holds who has a value for an ask, so an
/// arriving chunk closes its records without a scan. Bounded twice: the
/// records of the node, and those charged to one node's account as `kind`
/// (rule R10), which every call that adds or drops a record is given.
pub fn AskPeers(comptime V: type, comptime kind: Charge) type {
    return struct {
        values: Values,
        peers: PeerSets(Ask),

        const Self = @This();
        const Key = struct { Ask, PeerId };
        const Values = PreallocMap(Key, V);

        pub const Value = V;

        pub fn init(allocator: Allocator, records: usize, max_peers: usize, seed: u64) Allocator.Error!Self {
            var values = try Values.init(allocator, records, tableSeed(seed, 0));
            errdefer values.deinit(allocator);
            const peers = try PeerSets(Ask).init(allocator, records, max_peers, tableSeed(seed, 1));
            return .{ .values = values, .peers = peers };
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            self.peers.deinit(allocator);
            self.values.deinit(allocator);
            self.* = undefined;
        }

        pub fn get(self: *const Self, ask: Ask, peer: PeerId) ?V {
            const value = self.values.get(.{ ask, peer }) orelse return null;
            return value.*;
        }

        pub fn contains(self: *const Self, ask: Ask, peer: PeerId) bool {
            return self.values.containsKey(.{ ask, peer });
        }

        /// Whether `insert` would take a value for `ask` and `peer`.
        pub fn hasRoom(self: *const Self, accounts: *const Accounts, ask: Ask, peer: PeerId) bool {
            if (self.contains(ask, peer)) return true;
            return self.values.hasRoom(.{ ask, peer }) and self.peers.hasRoom(ask) and
                accounts.hasRoom(peer, kind);
        }

        /// `error.Full` if the record is new and over a bound.
        pub fn insert(self: *Self, accounts: *Accounts, ask: Ask, peer: PeerId, value: V) Error!void {
            if (self.values.getMut(.{ ask, peer })) |held| {
                held.* = value;
                return;
            }
            if (!self.values.hasRoom(.{ ask, peer }) or !self.peers.hasRoom(ask)) return error.Full;
            try accounts.charge(peer, kind);
            _ = self.values.put(.{ ask, peer }, value) catch unreachable;
            self.peers.insert(ask, peer) catch unreachable;
        }

        pub fn remove(self: *Self, accounts: *Accounts, ask: Ask, peer: PeerId) ?V {
            const value = self.values.remove(.{ ask, peer }) orelse return null;
            const was = self.peers.remove(ask, peer);
            assert(was);
            accounts.release(peer, kind);
            return value;
        }

        /// The peers with a value for `ask`, in peer id order.
        pub fn peersOf(self: *const Self, ask: Ask) PeerBits {
            return self.peers.iterator(ask);
        }

        /// Drops every peer's value for `ask`. `dropped` sees each.
        pub fn removeAsk(
            self: *Self,
            accounts: *Accounts,
            ask: Ask,
            context: anytype,
            comptime dropped: fn (@TypeOf(context), PeerId, V) void,
        ) void {
            var it = self.peers.iterator(ask);
            while (it.next()) |peer| {
                const value = self.values.remove(.{ ask, peer }).?;
                accounts.release(peer, kind);
                dropped(context, peer, value);
            }
            self.peers.removeKey(ask);
        }

        fn Keeper(comptime Context: type, comptime keep: fn (Context, Ask, PeerId, *V) bool) type {
            return struct {
                owner: *Self,
                accounts: *Accounts,
                context: Context,

                fn call(keeper: *@This(), key: *const Key, value: *V) bool {
                    if (keep(keeper.context, key[0], key[1], value)) return true;
                    _ = keeper.owner.peers.remove(key[0], key[1]);
                    keeper.accounts.release(key[1], kind);
                    return false;
                }
            };
        }

        pub fn retain(
            self: *Self,
            accounts: *Accounts,
            context: anytype,
            comptime keep: fn (@TypeOf(context), Ask, PeerId, *V) bool,
        ) void {
            const K = Keeper(@TypeOf(context), keep);
            var keeper: K = .{ .owner = self, .accounts = accounts, .context = context };
            self.values.retain(&keeper, K.call);
        }

        /// `retain` in steps (`PreallocMap.sweep`).
        pub fn sweep(
            self: *Self,
            accounts: *Accounts,
            which: Pass,
            budget: *u32,
            context: anytype,
            comptime keep: fn (@TypeOf(context), Ask, PeerId, *V) bool,
        ) bool {
            const K = Keeper(@TypeOf(context), keep);
            var keeper: K = .{ .owner = self, .accounts = accounts, .context = context };
            return self.values.sweep(which, budget, &keeper, K.call);
        }

        /// The number of (ask, peer) pairs.
        pub fn len(self: *const Self) usize {
            return self.values.len();
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.values.isEmpty();
        }
    };
}

pub const GroupBitmap = struct {
    group: GroupId,
    bits: Bitmap,
};

pub const GossipBatch = InlineVec(GroupBitmap, max_gossip_groups);

/// Sliding heartbeat message cache for heartbeat gossip (seacast-lite.md
/// 6.4, seacast.md 4.8).
pub const GossipHistory = struct {
    windows: []PreallocVec(GroupBitmap),
    head: usize = 0,
    gossip_windows: usize,

    pub fn init(
        allocator: Allocator,
        length: usize,
        gossip_windows: usize,
        max_groups: usize,
    ) Allocator.Error!GossipHistory {
        const count = std.math.clamp(length, 1, max_gossip_windows);
        const windows = try allocator.alloc(PreallocVec(GroupBitmap), count);
        errdefer allocator.free(windows);
        var made: usize = 0;
        errdefer for (windows[0..made]) |*window| window.deinit(allocator);
        for (windows) |*window| {
            window.* = try PreallocVec(GroupBitmap).init(allocator, max_groups);
            made += 1;
        }
        return .{ .windows = windows, .gossip_windows = @min(gossip_windows, count) };
    }

    pub fn deinit(self: *GossipHistory, allocator: Allocator) void {
        for (self.windows) |*window| window.deinit(allocator);
        allocator.free(self.windows);
        self.* = undefined;
    }

    /// Adds a published or forwarded chunk to the current heartbeat's
    /// window. An index no bitmap can name is not kept, nor a group past
    /// the window's room.
    pub fn put(self: *GossipHistory, group: GroupId, index: u32) void {
        const front = &self.windows[self.head];
        for (front.slice()) |*entry| {
            if (entry.group.eql(&group)) {
                _ = entry.bits.setChecked(index);
                return;
            }
        }
        var fresh: Bitmap = .empty;
        if (!fresh.setChecked(index)) return;
        front.push(.{ .group = group, .bits = fresh }) catch {};
    }

    pub fn shift(self: *GossipHistory) void {
        self.head = (self.head + self.windows.len - 1) % self.windows.len;
        self.windows[self.head].clear();
    }

    /// The chunks of the newest `gossip_windows` heartbeats, by group, into
    /// `out`.
    pub fn gossipGroupBits(self: *const GossipHistory, out: *GossipBatch) void {
        out.clear();
        for (0..self.gossip_windows) |offset| {
            const window = &self.windows[(self.head + offset) % self.windows.len];
            for (window.constSlice()) |*entry| {
                if (entry.bits.isEmpty()) continue;
                const held = for (out.slice()) |*existing| {
                    if (existing.group.eql(&entry.group)) break existing;
                } else null;
                if (held) |existing| {
                    existing.bits.bitOrAssign(&entry.bits);
                } else {
                    out.push(entry.*) catch {};
                }
            }
        }
    }

    /// Strikes `group` out of every window: its place stays, empty, until
    /// its window is shifted out.
    pub fn removeGroup(self: *GossipHistory, group: *const GroupId) void {
        for (self.windows) |*window| {
            for (window.slice()) |*entry| {
                if (entry.group.eql(group)) entry.bits = .empty;
            }
        }
    }

    /// The groups held, over every window, counted once a window.
    pub fn len(self: *const GossipHistory) usize {
        var total: usize = 0;
        for (self.windows) |*window| {
            for (window.constSlice()) |*entry| total += @intFromBool(!entry.bits.isEmpty());
        }
        return total;
    }

    /// The place of a pass over the windows.
    pub const Cursor = struct { window: usize = 0, index: usize = 0 };

    /// Strikes out the groups `keep` refuses, in steps, an entry a unit of
    /// `budget`. `true` once every window was seen. No entry moves, so a
    /// pass ends within the windows' room whatever is put between its
    /// steps.
    pub fn sweep(
        self: *GossipHistory,
        cursor: *Cursor,
        budget: *u32,
        context: anytype,
        comptime keep: fn (@TypeOf(context), *const GroupId) bool,
    ) bool {
        while (cursor.window < self.windows.len) {
            const window = self.windows[cursor.window].slice();
            if (cursor.index >= window.len) {
                cursor.window += 1;
                cursor.index = 0;
                continue;
            }
            if (budget.* == 0) return false;
            budget.* -= 1;
            const entry = &window[cursor.index];
            if (!entry.bits.isEmpty() and !keep(context, &entry.group)) entry.bits = .empty;
            cursor.index += 1;
        }
        cursor.* = .{};
        return true;
    }
};

/// A count and a number of bytes held for nodes, each bounded for the node
/// that holds them and for one node's share (rule R10): the chunks waiting
/// for the domain's word, and those waiting for the host's verdict. A share
/// is its node's account's, and what was reserved stays reserved until the
/// buffer it was for is given back, whatever becomes of the connection.
pub const Ledger = struct {
    count: usize = 0,
    bytes: usize = 0,
    limits: Limits,

    pub const Limits = struct {
        count: usize,
        bytes: usize,
        count_per_peer: usize,
        bytes_per_peer: usize,
    };

    pub const Share = struct { count: usize = 0, bytes: usize = 0 };

    pub fn hasRoom(self: *const Ledger, share: *const Share, bytes: usize) bool {
        return self.count < self.limits.count and
            share.count < self.limits.count_per_peer and
            bytes <= self.limits.bytes -| self.bytes and
            bytes <= self.limits.bytes_per_peer -| share.bytes;
    }

    pub fn reserve(self: *Ledger, share: *Share, bytes: usize) Error!void {
        if (!self.hasRoom(share, bytes)) return error.Full;
        share.count += 1;
        share.bytes += bytes;
        self.count += 1;
        self.bytes += bytes;
    }

    /// Gives back what `reserve` took for `share` with the same `bytes`.
    pub fn release(self: *Ledger, share: *Share, bytes: usize) void {
        assert(share.count > 0 and share.bytes >= bytes);
        assert(self.count > 0 and self.bytes >= bytes);
        share.count -= 1;
        share.bytes -= bytes;
        self.count -= 1;
        self.bytes -= bytes;
    }
};

/// What a node is charged for a record of, in a table its connections fill.
pub const Charge = enum {
    unwanted,
    promises,
    tried,
    standing,
    routed_standing,
    probe_waiting,
    probe_answers,
    offers,
    asked,
    /// Groups without a header named in HAVEs and offers, unknown groups
    /// named in WANTs, and groups with ties (`admitted_group`).
    named,
    wanted,
    ties,
    /// Groups whose first chunk is with the host for its proof
    /// (`Node.provisional`).
    provisional,
    /// Ids whose proof failed (`Node.rejected_ids`).
    rejected,
    /// The counts of the answers served to the node, a chunk id and a
    /// group each (`Node.serve_count`).
    served,
    /// What is kept of how the node did with the asks of a group
    /// (`Node.kept_parks`).
    parks,

    pub const count: usize = @typeInfo(Charge).@"enum".fields.len;
};

/// What one node's account holds of `Pairs`: records, and blocks of wide
/// bitmaps.
pub const PairShare = struct { records: u32 = 0, blocks: u32 = 0 };

/// The two ledgers of buffers held for a node.
pub const Hold = enum { deferred, unverified };

/// What one node holds of the tables its connections fill, and what it has
/// used of a heartbeat's allowances.
pub const Account = struct {
    /// The node's open connections.
    refs: u32 = 0,
    held: [Charge.count]u32 = @splat(0),
    shares: [2]Ledger.Share = @splat(.{}),
    /// The bytes kept free for the answers to the asks charged to the node
    /// (`Charge.asked`, `Node.reserved`).
    asked_bytes: usize = 0,
    /// Since the last heartbeat: the answers served to the node, the ids
    /// it said it does not want, the frames of its that bore an offer and
    /// the asks made on its offers.
    served_now: u32 = 0,
    unwanted_now: u32 = 0,
    ihave_frames: u32 = 0,
    ihave_asked: u32 = 0,
    /// The times the node was parked for a group, as of `strikes_at`
    /// (`NodeConfig.unreliable_strikes`). It keeps no account alive: a
    /// node's record goes with its account, once it has no connection
    /// and nothing is charged to it, its parks among that.
    strikes: u8 = 0,
    strikes_at: Timestamp = 0,

    /// The strikes left at `now`, one lapsing every `decay`.
    pub fn strikesAt(self: *const Account, now: Timestamp, decay: types.Duration) u8 {
        if (decay == 0) return 0;
        const lapsed = (now -| self.strikes_at) / decay;
        return self.strikes -| (std.math.cast(u8, lapsed) orelse std.math.maxInt(u8));
    }

    /// One strike more at `now`, `most` at most. None with no `decay`:
    /// no record is kept.
    pub fn strike(self: *Account, now: Timestamp, decay: types.Duration, most: u8) void {
        if (decay == 0) return;
        const left = self.strikesAt(now, decay);
        if (left == 0) {
            self.strikes_at = now;
        } else {
            // What has lapsed is taken off, and the time towards the
            // next to lapse is kept.
            const lapsed: u64 = self.strikes - left;
            self.strikes_at +|= lapsed *| decay;
        }
        self.strikes = @min(most, left +| 1);
        assert(self.strikesAt(now, decay) == self.strikes);
    }

    fn idle(self: *const Account) bool {
        if (self.refs != 0 or self.served_now != 0 or self.unwanted_now != 0) return false;
        if (self.ihave_frames != 0 or self.ihave_asked != 0) return false;
        for (self.shares) |share| {
            if (share.count != 0) return false;
        }
        return std.mem.allEqual(u32, &self.held, 0);
    }
};

/// The accounts of the nodes, by node id and not by connection: connecting
/// again finds what the node held and used, and renews nothing (rules R10,
/// R11). An account lasts while a connection of its node is open, a record
/// or a buffer is charged to it, or it has used some of the heartbeat's
/// allowance.
///
/// A peer id is bound to the account of its latest connection, also after
/// that closed: what the reclaim pass drops of the connection is given back
/// through it. With no account free a connection has none, and nothing is
/// kept for it that is charged, until one is free.
pub const Accounts = struct {
    recs: PreallocMap(NodeId, Account),
    of_peer: []u32,
    node_of: []NodeId,
    is_open: []bool,
    limits: [Charge.count]u32,
    ledgers: [2]Ledger,
    /// What each account holds of `Pairs`, by its slot: `Pairs` counts in
    /// it, and an account that holds a pair is kept.
    pair_shares: []PairShare,

    pub const none: u32 = std.math.maxInt(u32);

    pub const Limits = struct {
        held: [Charge.count]u32,
        ledgers: [2]Ledger.Limits,
    };

    pub fn init(
        allocator: Allocator,
        accounts: usize,
        max_peers: usize,
        seed: u64,
        limits: Limits,
    ) Allocator.Error!Accounts {
        var recs = try PreallocMap(NodeId, Account).init(allocator, accounts, seed);
        errdefer recs.deinit(allocator);
        const of_peer = try allocator.alloc(u32, max_peers);
        errdefer allocator.free(of_peer);
        const node_of = try allocator.alloc(NodeId, max_peers);
        errdefer allocator.free(node_of);
        const is_open = try allocator.alloc(bool, max_peers);
        errdefer allocator.free(is_open);
        const pair_shares = try allocator.alloc(PairShare, accounts);
        @memset(pair_shares, .{});
        @memset(of_peer, none);
        @memset(node_of, @splat(0));
        @memset(is_open, false);
        return .{
            .recs = recs,
            .of_peer = of_peer,
            .node_of = node_of,
            .is_open = is_open,
            .limits = limits.held,
            .ledgers = .{ .{ .limits = limits.ledgers[0] }, .{ .limits = limits.ledgers[1] } },
            .pair_shares = pair_shares,
        };
    }

    pub fn deinit(self: *Accounts, allocator: Allocator) void {
        allocator.free(self.pair_shares);
        allocator.free(self.is_open);
        allocator.free(self.node_of);
        allocator.free(self.of_peer);
        self.recs.deinit(allocator);
        self.* = undefined;
    }

    pub fn len(self: *const Accounts) usize {
        return self.recs.len();
    }

    pub fn limit(self: *const Accounts, kind: Charge) u32 {
        return self.limits[@intFromEnum(kind)];
    }

    pub fn ledger(self: *const Accounts, hold: Hold) *const Ledger {
        return &self.ledgers[@intFromEnum(hold)];
    }

    fn indexOf(self: *const Accounts, peer: PeerId) usize {
        assert(peer < self.of_peer.len);
        return @intCast(peer);
    }

    /// A connection of node `node_id` opened under `peer`'s id, which
    /// nothing is charged through any more.
    pub fn open(self: *Accounts, peer: PeerId, node_id: NodeId) void {
        const p = self.indexOf(peer);
        assert(!self.is_open[p]);
        self.of_peer[p] = none;
        self.node_of[p] = node_id;
        self.is_open[p] = true;
        _ = self.bind(peer);
    }

    /// The connection under `peer`'s id closed. What is charged through
    /// the id stays charged.
    pub fn close(self: *Accounts, peer: PeerId) void {
        const p = self.indexOf(peer);
        assert(self.is_open[p]);
        self.is_open[p] = false;
        const slot = self.of_peer[p];
        if (slot == none) return;
        const account = &self.recs.atSlot(slot).value;
        assert(account.refs > 0);
        account.refs -= 1;
        self.settle(slot);
    }

    /// The account `peer`'s id is bound to, bound now if it had none and
    /// its connection is open.
    pub fn bind(self: *Accounts, peer: PeerId) ?u32 {
        const p = self.indexOf(peer);
        if (self.of_peer[p] != none) return self.of_peer[p];
        if (!self.is_open[p]) return null;
        const account = self.recs.getOrPut(self.node_of[p], .{}) catch return null;
        account.refs += 1;
        self.of_peer[p] = self.recs.slotOf(self.node_of[p]).?;
        return self.of_peer[p];
    }

    pub fn bound(self: *const Accounts, peer: PeerId) ?u32 {
        const slot = self.of_peer[self.indexOf(peer)];
        return if (slot == none) null else slot;
    }

    pub fn at(self: *Accounts, slot: u32) *Account {
        return &self.recs.atSlot(slot).value;
    }

    fn peek(self: *const Accounts, peer: PeerId) ?*const Account {
        const slot = self.bound(peer) orelse return null;
        assert(self.recs.live[slot]);
        return &self.recs.slots[slot].value;
    }

    /// The account a charge through `peer`'s id would be made to: the one
    /// it is bound to, or its node's, which `bind` would find.
    fn payer(self: *const Accounts, peer: PeerId) ?*const Account {
        if (self.peek(peer)) |account| return account;
        const p = self.indexOf(peer);
        if (!self.is_open[p]) return null;
        return self.recs.get(self.node_of[p]);
    }

    /// Drops the account in `slot` if nothing holds it, and with it the
    /// binding of every peer id that names it.
    pub fn settle(self: *Accounts, slot: u32) void {
        if (!self.recs.atSlot(slot).value.idle() or self.pair_shares[slot].records != 0) return;
        assert(self.pair_shares[slot].blocks == 0);
        self.recs.removeAt(slot);
        for (self.of_peer) |*held| {
            if (held.* == slot) held.* = none;
        }
    }

    pub fn count(self: *const Accounts, peer: PeerId, kind: Charge) u32 {
        const account = self.peek(peer) orelse return 0;
        return account.held[@intFromEnum(kind)];
    }

    /// Whether `charge` would be taken.
    pub fn hasRoom(self: *const Accounts, peer: PeerId, kind: Charge) bool {
        if (self.payer(peer)) |account| return account.held[@intFromEnum(kind)] < self.limit(kind);
        const p = self.indexOf(peer);
        return self.is_open[p] and self.limit(kind) > 0 and self.recs.hasRoom(self.node_of[p]);
    }

    /// Charges a record of `kind` to the node of `peer`. `error.Full`: the
    /// node has its share, or no account.
    pub fn charge(self: *Accounts, peer: PeerId, kind: Charge) Error!void {
        const slot = self.bind(peer) orelse return error.Full;
        const held = &self.at(slot).held[@intFromEnum(kind)];
        if (held.* >= self.limit(kind)) return error.Full;
        held.* += 1;
    }

    /// Charges a record of `kind` to the node `node_id`, which has an
    /// account: a connection open, or something held. `error.Full`: the
    /// node has its share, or no account.
    pub fn chargeNode(self: *Accounts, node_id: NodeId, kind: Charge) Error!void {
        const slot = self.recs.slotOf(node_id) orelse return error.Full;
        const held = &self.at(slot).held[@intFromEnum(kind)];
        if (held.* >= self.limit(kind)) return error.Full;
        held.* += 1;
    }

    /// Gives back a `chargeNode`.
    pub fn releaseNode(self: *Accounts, node_id: NodeId, kind: Charge) void {
        self.releaseAt(self.recs.slotOf(node_id).?, kind);
    }

    pub fn countNode(self: *const Accounts, node_id: NodeId, kind: Charge) u32 {
        const account = self.recs.get(node_id) orelse return 0;
        return account.held[@intFromEnum(kind)];
    }

    /// Gives back a `charge` made through `peer`'s id.
    pub fn release(self: *Accounts, peer: PeerId, kind: Charge) void {
        self.releaseAt(self.bound(peer).?, kind);
    }

    /// Gives back a `charge` to the account in `slot`.
    pub fn releaseAt(self: *Accounts, slot: u32, kind: Charge) void {
        const held = &self.at(slot).held[@intFromEnum(kind)];
        assert(held.* > 0);
        held.* -= 1;
        self.settle(slot);
    }

    /// Reserves `bytes` of a buffer kept for the node of `peer`. Returns
    /// its account's slot, which `giveBack` takes: the buffer may outlive
    /// the peer id's binding.
    pub fn reserve(self: *Accounts, hold: Hold, peer: PeerId, bytes: usize) Error!u32 {
        const slot = self.bind(peer) orelse return error.Full;
        const h = @intFromEnum(hold);
        try self.ledgers[h].reserve(&self.at(slot).shares[h], bytes);
        return slot;
    }

    /// Whether an answer of `bytes` from `peer`'s node would have room to
    /// wait for its verdict beside what waits there now and `kept`, what
    /// is kept free for the answers to every ask that is out: of the
    /// node's share, what its own asks keep.
    pub fn answerRoom(self: *const Accounts, peer: PeerId, bytes: usize, kept: Ledger.Share) bool {
        const h = @intFromEnum(Hold.unverified);
        const limits = &self.ledgers[h].limits;
        if (self.ledgers[h].count +| kept.count >= limits.count) return false;
        if (bytes > limits.bytes -| self.ledgers[h].bytes -| kept.bytes) return false;
        const account = self.payer(peer) orelse return limits.count_per_peer > 0 and bytes <= limits.bytes_per_peer;
        const share = &account.shares[h];
        const asked: usize = account.held[@intFromEnum(Charge.asked)];
        assert(account.asked_bytes == 0 or asked > 0);
        return share.count +| asked < limits.count_per_peer and
            bytes <= limits.bytes_per_peer -| share.bytes -| account.asked_bytes;
    }

    pub fn canReserve(self: *const Accounts, hold: Hold, peer: PeerId, bytes: usize) bool {
        const h = @intFromEnum(hold);
        if (self.payer(peer)) |account| return self.ledgers[h].hasRoom(&account.shares[h], bytes);
        const p = self.indexOf(peer);
        const fresh: Ledger.Share = .{};
        return self.is_open[p] and self.recs.hasRoom(self.node_of[p]) and self.ledgers[h].hasRoom(&fresh, bytes);
    }

    /// Gives back what `reserve` took for the account in `slot` with the
    /// same `bytes`: the buffer is the node's no more.
    pub fn giveBack(self: *Accounts, hold: Hold, slot: u32, bytes: usize) void {
        const h = @intFromEnum(hold);
        self.ledgers[h].release(&self.at(slot).shares[h], bytes);
        self.settle(slot);
    }

    /// A heartbeat: every node's allowances start again.
    pub fn resetBeat(self: *Accounts) void {
        for (0..self.recs.capacity()) |at_slot| {
            if (!self.recs.live[at_slot]) continue;
            const slot: u32 = @intCast(at_slot);
            const account = self.at(slot);
            account.served_now = 0;
            account.unwanted_now = 0;
            account.ihave_frames = 0;
            account.ihave_asked = 0;
            self.settle(slot);
        }
    }

    /// Every charge is within its limit and every share adds up.
    pub fn assertSound(self: *const Accounts) void {
        var totals: [2]Ledger.Share = @splat(.{});
        for (self.recs.slots, self.recs.live) |*entry, live| {
            if (!live) continue;
            for (entry.value.held, self.limits) |held, most| assert(held <= most);
            for (entry.value.shares, self.ledgers) |share, ledger_of| {
                assert(share.count <= ledger_of.limits.count_per_peer);
                assert(share.bytes <= ledger_of.limits.bytes_per_peer);
            }
            for (&totals, entry.value.shares) |*total, share| {
                total.count += share.count;
                total.bytes += share.bytes;
            }
        }
        for (totals, self.ledgers) |total, held| assert(total.count == held.count and total.bytes == held.bytes);
    }
};

const PairBits = enum(u3) {
    has,
    pushed,
    sent_to,
    want,
    offered,
    offered_to,

    const count: usize = 6;

    fn mask(self: PairBits) u8 {
        return @as(u8, 1) << @intFromEnum(self);
    }
};

/// Words of a bitmap kept in the record itself. A group with more indices
/// than these hold takes a block of full bitmaps from the pool.
const narrow_words: usize = 2;
const no_wide: u32 = std.math.maxInt(u32);

const Flags = packed struct(u8) {
    claim_all: bool = false,
    complete: bool = false,
    first_push: bool = false,
    offer_at: bool = false,
    /// As a claimant: the peer's probe of the group has been answered.
    probe_served: bool = false,
    /// An unsolicited chunk of the group has been written to the peer. Not
    /// kept alone: a pair that holds nothing else goes.
    first_written: bool = false,
    _: u2 = 0,
};

const Pair = struct {
    narrow: [PairBits.count][narrow_words]u64 = @splat(@splat(0)),
    present: u8 = 0,
    inverted: u8 = 0,
    flags: Flags = .{},
    wide: u32 = no_wide,
    have_ttl: u32 = 0,
    push_ttl: u32 = 0,
    served: u32 = 0,
    /// The heartbeat that last counted this pair down.
    beat: u32 = 0,
    first_push: Timestamp = 0,
    offer_at: Timestamp = 0,
    /// The generation of the group's record a holding with `claim_all` was
    /// written to the peer under, or zero: only against that claim is the
    /// peer's probe answered past what it holds (rule R11).
    claim: u64 = 0,

    fn has(self: *const Pair, field: PairBits) bool {
        return self.present & field.mask() != 0;
    }

    fn dropBits(self: *Pair, field: PairBits) void {
        self.present &= ~field.mask();
    }

    fn isEmpty(self: *const Pair) bool {
        return self.present == 0 and self.served == 0 and
            !self.flags.offer_at and !self.flags.probe_served and self.claim == 0;
    }
};

pub const PairKey = struct { PeerId, GroupId };

/// Everything kept per peer and group (`peer_has`, `pushed`, `sent_to`,
/// `served`, `want_p`, `offered` and its time in seacast.md 3), one record
/// a pair. A park is the node's, not the connection's: `Node.kept_parks`.
///
/// A record holds its bitmaps narrow. The first index past them moves the
/// pair's bitmaps to a block of the pool.
///
/// Every peer has an equal share of the records and of the blocks (rule
/// R10). A write past a share, or with the table full, is refused with
/// `error.Full` and changes nothing.
pub const Pairs = struct {
    recs: PreallocMap(PairKey, Pair),
    wide: [][PairBits.count][bitmap_words]u64,
    free: []u32,
    free_len: usize,
    /// Borrowed from `Accounts`, which outlives the pairs: the account each
    /// peer id is bound to, and what each account holds here. A share is a
    /// node's, whatever its connections (rule R10).
    owner_of: []const u32,
    per_owner: []PairShare,
    share: PairShare,
    /// The peers with offers of a group, and those with a holding of it.
    offering_peers: PeerSets(GroupId),
    having_peers: PeerSets(GroupId),

    /// `groups`: the groups that may have pairs at one time.
    pub fn init(
        allocator: Allocator,
        pairs: usize,
        wide_pairs: usize,
        groups: usize,
        accounts: *const Accounts,
        seed: u64,
    ) Allocator.Error!Pairs {
        const max_peers = accounts.of_peer.len;
        if (wide_pairs >= no_wide) return error.OutOfMemory;
        var recs = try PreallocMap(PairKey, Pair).init(allocator, pairs, tableSeed(seed, 0));
        errdefer recs.deinit(allocator);
        const wide = try allocator.alloc([PairBits.count][bitmap_words]u64, wide_pairs);
        errdefer allocator.free(wide);
        const free = try allocator.alloc(u32, wide_pairs);
        errdefer allocator.free(free);
        var offering_peers = try PeerSets(GroupId).init(allocator, groups, max_peers, tableSeed(seed, 1));
        errdefer offering_peers.deinit(allocator);
        const having_peers = try PeerSets(GroupId).init(allocator, groups, max_peers, tableSeed(seed, 2));
        for (free, 0..) |*block, i| block.* = @intCast(wide_pairs - 1 - i);
        const peers = @max(1, max_peers);
        return .{
            .recs = recs,
            .wide = wide,
            .free = free,
            .free_len = wide_pairs,
            .owner_of = accounts.of_peer,
            .per_owner = accounts.pair_shares,
            .share = .{
                .records = std.math.cast(u32, pairs / peers) orelse std.math.maxInt(u32),
                .blocks = std.math.cast(u32, wide_pairs / peers) orelse std.math.maxInt(u32),
            },
            .offering_peers = offering_peers,
            .having_peers = having_peers,
        };
    }

    pub fn deinit(self: *Pairs, allocator: Allocator) void {
        self.having_peers.deinit(allocator);
        self.offering_peers.deinit(allocator);
        allocator.free(self.free);
        allocator.free(self.wide);
        self.recs.deinit(allocator);
        self.* = undefined;
    }

    /// The peers with offers of `group`, in peer id order.
    pub fn offering(self: *const Pairs, group: *const GroupId) PeerBits {
        return self.offering_peers.iterator(group.*);
    }

    /// The peers with a holding of `group`, in peer id order.
    pub fn having(self: *const Pairs, group: *const GroupId) PeerBits {
        return self.having_peers.iterator(group.*);
    }

    /// Takes `index` out of every peer's offers of `group`.
    pub fn clearOffered(self: *Pairs, group: *const GroupId, index: u32) void {
        var it = self.offering_peers.iterator(group.*);
        while (it.next()) |peer| {
            const key: PairKey = .{ peer, group.* };
            var value = self.offered(key) orelse continue;
            value.clear(index);
            _ = self.put(key, .offered, &value) catch unreachable;
        }
    }

    pub fn len(self: *const Pairs) usize {
        return self.recs.len();
    }

    pub fn isEmpty(self: *const Pairs) bool {
        return self.recs.isEmpty();
    }

    /// The pairs of the node `peer`'s id is bound to.
    pub fn countOf(self: *const Pairs, peer: PeerId) usize {
        const owner = self.ownerOf(peer) orelse return 0;
        return self.per_owner[owner].records;
    }

    fn ownerOf(self: *const Pairs, peer: PeerId) ?u32 {
        assert(peer < self.owner_of.len);
        const owner = self.owner_of[@intCast(peer)];
        return if (owner == Accounts.none) null else owner;
    }

    fn load(self: *const Pairs, pair: *const Pair, field: PairBits) Bitmap {
        const at = @intFromEnum(field);
        var words: [bitmap_words]u64 = @splat(0);
        if (pair.wide == no_wide) {
            words[0..narrow_words].* = pair.narrow[at];
        } else {
            words = self.wide[pair.wide][at];
        }
        return .fromRaw(pair.inverted & field.mask() != 0, words);
    }

    fn bits(self: *const Pairs, key: PairKey, field: PairBits) ?Bitmap {
        const pair = self.recs.get(key) orelse return null;
        if (!pair.has(field)) return null;
        return self.load(pair, field);
    }

    /// Whether the pair has a record or may be given one.
    pub fn hasRoom(self: *const Pairs, key: PairKey) bool {
        if (self.recs.containsKey(key)) return true;
        const owner = self.ownerOf(key[0]) orelse return false;
        return self.recs.hasRoom(key) and self.per_owner[owner].records < self.share.records;
    }

    fn rec(self: *Pairs, key: PairKey) Error!*Pair {
        if (!self.hasRoom(key)) return error.Full;
        const before = self.recs.len();
        const pair = try self.recs.getOrPut(key, .{});
        if (self.recs.len() != before) self.per_owner[self.ownerOf(key[0]).?].records += 1;
        return pair;
    }

    fn forget(self: *Pairs, key: PairKey, pair: *const Pair) void {
        const share = &self.per_owner[self.ownerOf(key[0]).?];
        assert(share.records > 0);
        share.records -= 1;
        if (pair.wide != no_wide) {
            assert(self.free_len < self.free.len);
            self.free[self.free_len] = pair.wide;
            self.free_len += 1;
            share.blocks -= 1;
        }
        _ = self.offering_peers.remove(key[1], key[0]);
        _ = self.having_peers.remove(key[1], key[0]);
    }

    fn dropIfEmpty(self: *Pairs, key: PairKey) void {
        const pair = self.recs.get(key) orelse return;
        if (!pair.isEmpty()) return;
        self.forget(key, pair);
        _ = self.recs.remove(key);
    }

    fn put(self: *Pairs, key: PairKey, field: PairBits, value: *const Bitmap) Error!*Pair {
        const at = @intFromEnum(field);
        const is_wide = !std.mem.allEqual(u64, value.words[narrow_words..], 0);
        if (!self.hasRoom(key)) return error.Full;
        const share = &self.per_owner[self.ownerOf(key[0]).?];
        const has_block = if (self.recs.get(key)) |pair| pair.wide != no_wide else false;
        if (is_wide and !has_block and (self.free_len == 0 or share.blocks >= self.share.blocks)) {
            return error.Full;
        }
        // Not kept where the index has no room: a pair the index lacks is
        // not found.
        switch (field) {
            .offered => if (!self.offering_peers.hasRoom(key[1])) return error.Full,
            .has => if (!self.having_peers.hasRoom(key[1])) return error.Full,
            else => {},
        }
        const pair = try self.rec(key);
        switch (field) {
            .offered => self.offering_peers.insert(key[1], key[0]) catch unreachable,
            .has => self.having_peers.insert(key[1], key[0]) catch unreachable,
            else => {},
        }
        if (is_wide and pair.wide == no_wide) {
            self.free_len -= 1;
            const block = self.free[self.free_len];
            share.blocks += 1;
            const moved = &self.wide[block];
            moved.* = @splat(@splat(0));
            for (moved, &pair.narrow) |*to, *from| to[0..narrow_words].* = from.*;
            pair.wide = block;
        }
        if (pair.wide == no_wide) {
            pair.narrow[at] = value.words[0..narrow_words].*;
        } else {
            self.wide[pair.wide][at] = value.words;
        }
        pair.present |= field.mask();
        pair.inverted = (pair.inverted & ~field.mask()) | (if (value.inverted) field.mask() else 0);
        return pair;
    }

    fn clearField(self: *Pairs, key: PairKey, field: PairBits) void {
        const pair = self.recs.getMut(key) orelse return;
        pair.dropBits(field);
        switch (field) {
            .offered => _ = self.offering_peers.remove(key[1], key[0]),
            .has => _ = self.having_peers.remove(key[1], key[0]),
            else => {},
        }
        self.dropIfEmpty(key);
    }

    pub fn peerHas(self: *const Pairs, key: PairKey) ?HaveEntry {
        const pair = self.recs.get(key) orelse return null;
        if (!pair.has(.has)) return null;
        return .{
            .bits = self.load(pair, .has),
            .ttl = pair.have_ttl,
            .claim_all = pair.flags.claim_all,
            .complete = pair.flags.complete,
        };
    }

    /// What the peer holds of the group, empty if it has claimed nothing.
    pub fn hasBits(self: *const Pairs, key: PairKey) Bitmap {
        return self.bits(key, .has) orelse .empty;
    }

    pub fn setPeerHas(self: *Pairs, key: PairKey, entry: HaveEntry) Error!void {
        const pair = try self.put(key, .has, &entry.bits);
        pair.have_ttl = entry.ttl;
        pair.flags.claim_all = entry.claim_all;
        pair.flags.complete = entry.complete;
    }

    pub fn pushed(self: *const Pairs, key: PairKey) ?PushEntry {
        const pair = self.recs.get(key) orelse return null;
        if (!pair.has(.pushed)) return null;
        return .{
            .bits = self.load(pair, .pushed),
            .first_push = if (pair.flags.first_push) pair.first_push else null,
            .ttl = pair.push_ttl,
        };
    }

    /// What was pushed to the peer of the group, empty if nothing.
    pub fn pushedBits(self: *const Pairs, key: PairKey) Bitmap {
        return self.bits(key, .pushed) orelse .empty;
    }

    pub fn setPushed(self: *Pairs, key: PairKey, entry: PushEntry) Error!void {
        const pair = try self.put(key, .pushed, &entry.bits);
        pair.push_ttl = entry.ttl;
        pair.flags.first_push = entry.first_push != null;
        if (entry.first_push) |at| pair.first_push = at;
    }

    pub fn sentTo(self: *const Pairs, key: PairKey) ?Bitmap {
        return self.bits(key, .sent_to);
    }

    pub fn setSentTo(self: *Pairs, key: PairKey, value: Bitmap) Error!void {
        _ = try self.put(key, .sent_to, &value);
    }

    pub fn wantP(self: *const Pairs, key: PairKey) ?Bitmap {
        return self.bits(key, .want);
    }

    pub fn setWantP(self: *Pairs, key: PairKey, value: Bitmap) Error!void {
        _ = try self.put(key, .want, &value);
    }

    pub fn clearWantP(self: *Pairs, key: PairKey) void {
        self.clearField(key, .want);
    }

    /// Masks `want_p` of `group` for each of `peers`, keeping the indices
    /// `keep` accepts.
    pub fn retainWantP(
        self: *Pairs,
        group: *const GroupId,
        peers: []const PeerId,
        context: anytype,
        comptime keep: fn (@TypeOf(context), u32) bool,
    ) void {
        for (peers) |peer| {
            const key: PairKey = .{ peer, group.* };
            const held = self.bits(key, .want) orelse continue;
            if (held.isUnbounded()) continue;
            var next: Bitmap = .empty;
            var it = held.iterator();
            while (it.next()) |index| {
                if (keep(context, index)) next.set(index);
            }
            if (next.isEmpty()) {
                self.clearField(key, .want);
            } else if (!next.eql(&held)) {
                _ = self.put(key, .want, &next) catch unreachable;
            }
        }
    }

    pub fn offered(self: *const Pairs, key: PairKey) ?Bitmap {
        return self.bits(key, .offered);
    }

    pub fn setOffered(self: *Pairs, key: PairKey, value: Bitmap) Error!void {
        _ = try self.put(key, .offered, &value);
    }

    /// Removes the peer's offers of the group with their time, and returns
    /// them.
    pub fn takeOffered(self: *Pairs, key: PairKey) ?Bitmap {
        const value = self.bits(key, .offered);
        if (self.recs.getMut(key)) |pair| {
            pair.dropBits(.offered);
            pair.flags.offer_at = false;
            _ = self.offering_peers.remove(key[1], key[0]);
            self.dropIfEmpty(key);
        }
        return value;
    }

    pub fn offeredTo(self: *const Pairs, key: PairKey) ?Bitmap {
        return self.bits(key, .offered_to);
    }

    pub fn addOfferedTo(self: *Pairs, key: PairKey, value: *const Bitmap) Error!void {
        if (value.isEmpty()) return;
        const merged = (self.bits(key, .offered_to) orelse Bitmap.empty).bitOr(value);
        _ = try self.put(key, .offered_to, &merged);
    }

    pub fn served(self: *const Pairs, key: PairKey) usize {
        const pair = self.recs.get(key) orelse return 0;
        return pair.served;
    }

    pub fn addServed(self: *Pairs, key: PairKey) Error!void {
        const pair = try self.rec(key);
        pair.served +|= 1;
    }

    pub fn offerAt(self: *const Pairs, key: PairKey) ?Timestamp {
        const pair = self.recs.get(key) orelse return null;
        return if (pair.flags.offer_at) pair.offer_at else null;
    }

    pub fn setOfferAt(self: *Pairs, key: PairKey, at: Timestamp) Error!void {
        const pair = try self.rec(key);
        pair.flags.offer_at = true;
        pair.offer_at = at;
    }

    /// Whether an unsolicited chunk of the group has been written to the
    /// peer (`QueueEntry.first_of_group`).
    pub fn firstWritten(self: *const Pairs, key: PairKey) bool {
        const pair = self.recs.get(key) orelse return false;
        return pair.flags.first_written;
    }

    /// Kept only where the pair has a record of something else besides.
    pub fn setFirstWritten(self: *Pairs, key: PairKey) void {
        const pair = self.recs.getMut(key) orelse return;
        pair.flags.first_written = true;
    }

    /// As a claimant: whether the peer's probe of the group was answered
    /// (seacast.md 4.6 `probe_served`).
    pub fn probeServed(self: *const Pairs, key: PairKey) bool {
        const pair = self.recs.get(key) orelse return false;
        return pair.flags.probe_served;
    }

    pub fn setProbeServed(self: *Pairs, key: PairKey) Error!void {
        const pair = try self.rec(key);
        pair.flags.probe_served = true;
    }

    /// The answer to the peer's probe was not written: its exemption is
    /// open again.
    pub fn clearProbeServed(self: *Pairs, key: PairKey) void {
        const pair = self.recs.getMut(key) orelse return;
        pair.flags.probe_served = false;
        self.dropIfEmpty(key);
    }

    /// Whether a holding of the group with `claim_all` was written to the
    /// peer under the record of `generation`.
    pub fn claimSent(self: *const Pairs, key: PairKey, generation: u64) bool {
        assert(generation != 0);
        const pair = self.recs.get(key) orelse return false;
        return pair.claim == generation;
    }

    /// Before the claim is written: one that cannot be recorded is not
    /// made.
    pub fn setClaimSent(self: *Pairs, key: PairKey, generation: u64) Error!void {
        assert(generation != 0);
        const pair = try self.rec(key);
        pair.claim = generation;
    }

    fn Keeper(comptime Context: type, comptime keep: fn (Context, *const PairKey) bool) type {
        return struct {
            owner: *Pairs,
            context: Context,

            fn call(keeper: *@This(), key: *const PairKey, pair: *Pair) bool {
                if (keep(keeper.context, key)) return true;
                keeper.owner.forget(key.*, pair);
                return false;
            }
        };
    }

    /// Keeps the pairs `keep` accepts.
    pub fn retain(
        self: *Pairs,
        context: anytype,
        comptime keep: fn (@TypeOf(context), *const PairKey) bool,
    ) void {
        const K = Keeper(@TypeOf(context), keep);
        var keeper: K = .{ .owner = self, .context = context };
        self.recs.retain(&keeper, K.call);
    }

    /// `retain` in steps (`PreallocMap.sweep`).
    pub fn sweep(
        self: *Pairs,
        which: Pass,
        budget: *u32,
        context: anytype,
        comptime keep: fn (@TypeOf(context), *const PairKey) bool,
    ) bool {
        const K = Keeper(@TypeOf(context), keep);
        var keeper: K = .{ .owner = self, .context = context };
        return self.recs.sweep(which, budget, &keeper, K.call);
    }

    /// What one heartbeat's pass tells of a pair.
    pub const Expired = union(enum) {
        /// The holding ran out: these were its bits.
        holding: Bitmap,
        /// The peer's last offer of the group is older than the cutoff:
        /// these were its offers.
        offers: Bitmap,
    };

    /// One heartbeat, in steps (`PreallocMap.sweep`, pass `periodic`):
    /// `HAVE_TTL` and `PUSH_TTL` count down, once a pair for one `beat`. A
    /// holding that expires goes with what was sent to the peer; offers
    /// last offered before `offer_cutoff` go. Each is given to `expired`. A
    /// pair left with nothing is removed. `beat` differs from the last
    /// heartbeat's.
    pub fn heartbeat(
        self: *Pairs,
        beat: u32,
        offer_cutoff: Timestamp,
        budget: *u32,
        context: anytype,
        comptime expired: fn (@TypeOf(context), PeerId, GroupId, Expired) void,
    ) bool {
        const Step = struct {
            owner: *Pairs,
            beat: u32,
            offer_cutoff: Timestamp,
            context: @TypeOf(context),

            fn keep(step: *@This(), key: *const PairKey, pair: *Pair) bool {
                const owner = step.owner;
                if (pair.beat != step.beat) {
                    pair.beat = step.beat;
                    if (pair.has(.has)) {
                        if (pair.have_ttl > 1) {
                            pair.have_ttl -= 1;
                        } else {
                            expired(step.context, key[0], key[1], .{ .holding = owner.load(pair, .has) });
                            pair.dropBits(.has);
                            _ = owner.having_peers.remove(key[1], key[0]);
                            pair.dropBits(.sent_to);
                            pair.flags.claim_all = false;
                            pair.flags.complete = false;
                        }
                    }
                    if (pair.has(.pushed)) {
                        if (pair.push_ttl > 1) {
                            pair.push_ttl -= 1;
                        } else {
                            pair.dropBits(.pushed);
                            pair.flags.first_push = false;
                        }
                    }
                }
                if (pair.flags.offer_at and pair.offer_at < step.offer_cutoff) {
                    if (pair.has(.offered)) {
                        expired(step.context, key[0], key[1], .{ .offers = owner.load(pair, .offered) });
                    }
                    pair.dropBits(.offered);
                    pair.flags.offer_at = false;
                    _ = owner.offering_peers.remove(key[1], key[0]);
                }
                if (!pair.isEmpty()) return true;
                owner.forget(key.*, pair);
                return false;
            }
        };
        var step: Step = .{ .owner = self, .beat = beat, .offer_cutoff = offer_cutoff, .context = context };
        return self.recs.sweep(.periodic, budget, &step, Step.keep);
    }
};

test {
    _ = @import("state_test.zig");
}
