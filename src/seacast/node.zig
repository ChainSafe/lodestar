//! The SEACAST node: a sans-io state machine (seacast.md, seacast-lite.md).
//!
//! Every table is allocated in `init` and nothing allocates after it. The
//! host passes the time into every call, drains the output queues
//! (`popDecodeJob`, `popUnverified`, `popDelivery`, `popPenalty`,
//! `popUnreachable`, `popEvidence`, `popRelease`), writes what
//! `nextToSend` gives for the peers `nextWritablePeer` names, and calls
//! `advance` when `nextDeadline` is due.
//!
//! `Node(Buffer, Catalog)` is generic over the chunk buffer handle, which
//! the tables store, and over the catalog type, so that every call into the
//! host is direct and checked when the node is compiled; the catalog itself
//! is passed into each call that may consult it, and the node keeps no
//! pointer into the host.
//!
//! What a connection or a group leaves behind is not walked when it ends
//! (rule R9). The end makes it unreachable: a closed peer's slot is not
//! live, an ended group has a tombstone and its sends are cancelled. The
//! tables are then cleared by a pass that `advance` runs in steps
//! (`reclaim`). A peer id is taken again, and a tombstone given up, only
//! once a whole pass has run since.

const std = @import("std");
const assert = std.debug.assert;
const Allocator = std.mem.Allocator;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const max_bitmap_bits = bitmap.max_bitmap_bits;
const collections = @import("collections.zig");
const Error = collections.Error;
const InlineVec = collections.InlineVec;
const PeerSets = collections.PeerSets;
const PeerSlab = collections.PeerSlab;
const PreallocDeque = collections.PreallocDeque;
const PreallocMap = collections.PreallocMap;
const PreallocSet = collections.PreallocSet;
const PreallocVec = collections.PreallocVec;
const charge = collections.charge;
const max_entry_control = collections.max_entry_control;
const max_inline_offers = collections.max_inline_offers;
const tableSeed = collections.tableSeed;
const gossip = @import("gossip.zig");
const groups_mod = @import("groups.zig");
const host = @import("host.zig");
const message = @import("message.zig");
const Have = message.Have;
const Join = message.Join;
const Queued = message.Queued;
const Want = message.Want;
const pull = @import("pull.zig");
const push = @import("push.zig");
const queue = @import("queue.zig");
const SendQueues = queue.SendQueues;
const relations = @import("relations.zig");
const repair = @import("repair.zig");
const SplitMix64 = @import("rng.zig").SplitMix64;
const state = @import("state.zig");
const AskPeers = state.AskPeers;
const GossipBatch = state.GossipBatch;
const GossipHistory = state.GossipHistory;
const Group = state.Group;
const Groups = state.Groups;
const Ledger = state.Ledger;
const PairKey = state.PairKey;
const Pairs = state.Pairs;
const Peer = state.Peer;
const PushCand = state.PushCand;
const RelationKey = state.RelationKey;
const RelationSet = state.RelationSet;
const Relations = state.Relations;
const timers_mod = @import("timers.zig");
const Token = timers_mod.Token;
const types = @import("types.zig");
const Ask = types.Ask;
const ChunkId = types.ChunkId;
const Colour = types.Colour;
const FamilyId = types.FamilyId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupIndex = types.GroupIndex;
const GroupState = types.GroupState;
const GroupToken = types.GroupToken;
const NodeConfig = types.NodeConfig;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const PenaltyReason = types.PenaltyReason;
const TimerEvent = types.TimerEvent;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

/// A paced gossip send: the peer, the groups and indices, and when it was
/// queued.
pub const PacedGossip = struct {
    peer: GenerationPeerId,
    items: GossipBatch,
    at: Timestamp,
};

/// A sample held back by `SAMPLE_OUTSTANDING` (`held_samples`).
pub const HeldSample = struct {
    scope: GroupId,
    group: GroupId,
    index: u32,
};

pub const Announcers = InlineVec(PeerId, max_inline_offers);
pub const SampleIndices = InlineVec(u32, max_bitmap_bits);
pub const ConnectError = error{PeerClosing};

/// The capacity of each table that is made with nothing but a capacity.
const Sizes = struct {
    peers: usize,
    leaving: usize,
    kept_parks: usize,
    push_out: usize,
    push_in: usize,
    linked: usize,
    grafted_in: usize,
    grafted_out: usize,
    backoff: usize,
    joins_pending: usize,
    joins_announcing: usize,
    chunks: usize,
    known_id: usize,
    tombstones: usize,
    holders: usize,
    serve_count: usize,
    unwanted: usize,
    standing: usize,
    frame_ids: usize,
    routed_standing: usize,
    claims: usize,
    offers: usize,
    tried: usize,
    asked_at: usize,
    promises: usize,
    asked_parked: usize,
    last_resort_armed: usize,
    retry_armed: usize,
    held_back: usize,
    held_groups: usize,
    expiring: usize,
    probe_asks: usize,
    probe_waiting: usize,
    probe_waiting_of: usize,
    probe_answers: usize,
    sampled_from: usize,
    samples_in_flight: usize,
    held_samples: usize,
    forwarded: usize,
    plan_refused: usize,
    rsample_asked: usize,
    rsamples: usize,
    seen_ids: usize,
    pending: usize,
    pending_ids: usize,
    unverified: usize,
    verifying: usize,
    verifying_claimant: usize,
    tied: usize,
    tied_bits: usize,
    named: usize,
    wanted_groups: usize,
    pace_queue: usize,
    peer_scratch: usize,
    shuffle_scratch: usize,
    push_scratch: usize,
    decode_in_scratch: usize,
    decode_jobs: usize,
    deliveries: usize,
    penalties: usize,
    unreachables: usize,
    evidence: usize,
    releases: usize,

    fn of(config: *const NodeConfig) error{OutOfMemory}!Sizes {
        const cap = &config.capacities;
        const groups2 = try mul(cap.max_groups, 2);
        const named = try mul(cap.max_peers, config.max_pending_groups);
        const buffers = try sum(&.{
            cap.max_stored_chunks,
            cap.max_deferred_chunks,
            cap.max_unverified_chunks,
            cap.max_deliveries,
            cap.max_evidence,
        });
        return .{
            .peers = cap.max_peers,
            .leaving = try mul(cap.max_peers, cap.max_types),
            .kept_parks = cap.max_kept_parks,
            .push_out = cap.max_relation_keys,
            .push_in = cap.max_relation_keys,
            .linked = cap.max_types,
            .grafted_in = cap.max_relation_keys,
            .grafted_out = cap.max_relation_keys,
            .backoff = cap.max_relation_keys,
            .joins_pending = cap.max_relation_keys,
            .joins_announcing = cap.max_relation_keys,
            .chunks = cap.max_stored_chunks,
            .known_id = cap.max_stored_chunks,
            .tombstones = try mul(cap.max_groups, 4),
            .holders = cap.max_stored_chunks,
            .serve_count = cap.max_seen_ids,
            .unwanted = cap.max_seen_ids,
            .standing = cap.max_asks,
            .frame_ids = max_bitmap_bits,
            .routed_standing = cap.max_asks,
            .claims = cap.max_groups,
            .offers = cap.max_asks,
            .tried = cap.max_ask_peers,
            .asked_at = cap.max_asks,
            .promises = cap.max_ask_peers,
            .asked_parked = cap.max_asks,
            .last_resort_armed = cap.max_asks,
            .retry_armed = cap.max_asks,
            .held_back = cap.max_asks,
            .held_groups = groups2,
            .expiring = groups2,
            .probe_asks = cap.max_groups,
            .probe_waiting = cap.max_groups,
            .probe_waiting_of = cap.max_groups,
            .probe_answers = cap.max_groups,
            .sampled_from = cap.max_asks,
            .samples_in_flight = cap.max_groups,
            .held_samples = cap.max_asks,
            .forwarded = try mul(cap.max_peers, cap.max_types),
            .plan_refused = cap.max_stored_chunks,
            .rsample_asked = try mul(cap.max_peers, 64),
            .rsamples = cap.max_repair_samples,
            .seen_ids = cap.max_seen_ids,
            .pending = cap.max_deferred_chunks,
            .pending_ids = cap.max_deferred_chunks,
            .unverified = cap.max_unverified_chunks,
            .verifying = cap.max_unverified_chunks,
            .verifying_claimant = cap.max_unverified_chunks,
            .tied = cap.max_deferred_chunks,
            .tied_bits = cap.max_deferred_chunks,
            .named = named,
            .wanted_groups = named,
            .pace_queue = try mul(cap.max_peers, 4),
            .peer_scratch = cap.max_peers,
            .shuffle_scratch = cap.max_peers,
            .push_scratch = cap.max_peers,
            .decode_in_scratch = max_bitmap_bits,
            .decode_jobs = cap.max_groups,
            .deliveries = cap.max_deliveries,
            .penalties = cap.max_penalties,
            .unreachables = cap.max_unreachable,
            .evidence = cap.max_evidence,
            .releases = buffers,
        };
    }

    /// One timer for every record that can own one.
    fn timers(config: *const NodeConfig) error{OutOfMemory}!usize {
        const cap = &config.capacities;
        if (cap.max_timers) |fixed| return fixed;
        return sum(&.{
            cap.max_sent,
            cap.max_ask_peers,
            try mul(cap.max_asks, 3),
            try mul(cap.max_groups, 2),
            2,
        });
    }

    fn mul(a: usize, b: usize) error{OutOfMemory}!usize {
        return std.math.mul(usize, a, b) catch error.OutOfMemory;
    }

    fn sum(terms: []const usize) error{OutOfMemory}!usize {
        var total: usize = 0;
        for (terms) |term| total = std.math.add(usize, total, term) catch return error.OutOfMemory;
        return total;
    }
};

const table_names = std.meta.fieldNames(Sizes);

fn initTable(
    comptime T: type,
    allocator: Allocator,
    size: usize,
    config: *const NodeConfig,
    seed: u64,
) Allocator.Error!T {
    const max_peers = config.capacities.max_peers;
    return switch (@typeInfo(@TypeOf(T.init)).@"fn".params.len) {
        2 => T.init(allocator, size),
        3 => T.init(allocator, size, seed),
        4 => T.init(allocator, size, max_peers, seed),
        5 => T.init(allocator, size, config.max_asks_per_peer, max_peers, seed),
        else => @compileError("no way to make a " ++ @typeName(T)),
    };
}

/// The pass that clears the tables of what closed peers and ended groups
/// left. `lap` laps are complete; what ends while a lap runs is clean after
/// the next whole one.
const Reclaim = struct {
    lap: u64 = 0,
    step: usize = 0,
    active: bool = false,
    queue_cursor: usize = 0,

    fn doom(self: *Reclaim) u64 {
        if (self.active) return self.lap + 2;
        self.active = true;
        return self.lap + 1;
    }
};

pub fn Node(comptime BufferType: type, comptime CatalogType: type) type {
    return struct {
        config: NodeConfig,
        /// The time of the latest call: the host's clock does not go back.
        clock: Timestamp = 0,
        rng: SplitMix64,
        timers: queue.TimerTable,
        heartbeat_timer: ?Token = null,

        /// The per-peer send queues and the byte window (seacast.md 4.11,
        /// 4.12).
        sends: SendQueues,

        /// Connected peers, in the order they connected.
        peers: PreallocVec(PeerId),
        /// A record a connection, indexed by `PeerId`: the host keeps peer
        /// ids below `max_peers`.
        slots: PeerSlab(Peer),
        /// The reclaim lap each closed peer id is clean after; zero for one
        /// that may connect.
        closing: []u64,
        closing_count: usize = 0,
        /// The links and types a peer took its JOIN back for (`onLeave`)
        /// whose GRAFTs and backoffs are still being cleared, with the
        /// reclaim lap each is clean after. Such a link does not count
        /// again before.
        leaving: PreallocMap(LinkType, u64),
        /// The parks, by node and not by connection: one outlives the
        /// connection it was made on (seacast-lite.md 8.1), and connecting
        /// again does not lift it.
        kept_parks: PreallocMap(struct { NodeId, GroupId }, Timestamp),

        push_out: Relations,
        push_in: Relations,
        /// The peers linked for each type: both JOINs have crossed
        /// (`links(T)`).
        linked: PeerSets(TypeId),
        /// Our GRAFTs not yet answered: "push me" and "I will push you"
        /// (seacast.md 4.1).
        grafted_in: PreallocSet(RelationKey),
        grafted_out: PreallocSet(RelationKey),
        /// Until when a relation a peer's PRUNE ended is not grafted again;
        /// `true` for our "push me" (`backoff`).
        backoff: PreallocMap(struct { PeerId, TypeId, FamilyId, Colour, bool }, Timestamp),
        /// The peers that entered a relation we push in since the last
        /// upkeep, and those the upkeep in progress tells what we hold
        /// (`join_push`).
        joins_pending: PeerSets(RelationSet),
        joins_announcing: PeerSets(RelationSet),

        groups: Groups,
        chunks: PreallocMap(GroupIndex, Chunk),
        known_id: PreallocMap(GroupIndex, ChunkId),
        /// Until when each ended group is kept out.
        tombstones: PreallocMap(GroupId, Timestamp),

        /// `peer_has`, `pushed`, `sent_to`, `served`, `want_p` and
        /// `offered`, a record a pair.
        pairs: Pairs,
        /// The peers known to hold each chunk.
        holders: PeerSets(GroupIndex),
        /// By node, so that connecting again does not renew what a peer may
        /// be served (rule R11).
        serve_count: PreallocMap(struct { NodeId, ChunkId }, u32),
        /// The ids a peer does not want, each with the heartbeat it lapses
        /// at.
        unwanted: PreallocMap(struct { PeerId, ChunkId }, u32),
        standing: PeerSets(GroupIndex),
        /// The ids answered in the frame `onWant` handles, with each
        /// answer's position: an id is answered once a frame (4.5).
        frame_ids: PreallocMap(ChunkId, usize),
        /// Peers whose standing request for a chunk was routed (seacast.md
        /// 4.5 `routed_standing`).
        routed_standing: PeerSets(GroupIndex),
        /// The peers that claim each group whole (`claims`).
        claims: PeerSets(GroupId),

        offers: PreallocMap(Ask, Announcers),
        tried: AskPeers(Timestamp),
        asked_at: PreallocMap(Ask, Timestamp),
        /// The timer of each open promise.
        promises: AskPeers(Token),
        asked_parked: PeerSets(GroupIndex),
        /// The one timer of each ask's last resort, and of its retry.
        last_resort_armed: PreallocMap(Ask, Token),
        retry_armed: PreallocMap(Ask, Token),
        held_back: PreallocMap(GroupIndex, Ask),
        /// Groups with offers taken in over the IHAVE limits: their asks
        /// are the next heartbeat's.
        held_groups: PreallocSet(GroupId),
        /// The groups ended whose state is still being cleared, with the
        /// reclaim lap each is clean after.
        expiring: PreallocMap(GroupId, u64),

        probe_asks: PreallocSet(Ask),
        /// As a claimant still decoding: the first marked ask per asker and
        /// group of an index we claim and have not stored (seacast.md 4.6
        /// `probe_waiting`). By chunk, and by asker and group.
        probe_waiting: PeerSets(GroupIndex),
        probe_waiting_of: PreallocMap(PairKey, u32),
        /// As a claimant: answers to probes until they are written
        /// (seacast.md 4.6 `probe_answers`).
        probe_answers: PreallocSet(queue.SentKey),
        /// The peers asked for a sample, by the sample's scope, one each,
        /// until the time kept (seacast.md 4.10 `sampled_from`).
        sampled_from: PreallocMap(struct { GroupId, PeerId }, Timestamp),
        /// Second-phase sample asks waiting, by scope.
        samples_in_flight: PreallocMap(GroupId, usize),
        held_samples: PreallocDeque(HeldSample),
        /// Routed requests of a node passed on per type since `resetPeriod`
        /// (seacast.md 4.5 `forwarded`).
        forwarded: PreallocMap(struct { NodeId, TypeId }, usize),
        /// As a source: the pushes planned at `publish` that were not made
        /// (seacast.md 4.7 `planned`).
        plan_refused: PreallocSet(queue.SentKey),
        rsample_asked: PreallocSet(struct { GroupId, u32, PeerId }),
        /// The indices asked for as a group's repair sample (`rsample`).
        rsamples: PreallocMap(GroupId, SampleIndices),

        seen_ids: PreallocSet(ChunkId),
        /// Chunks waiting for the domain's word on their group.
        pending: PreallocVec(Deferred),
        pending_ids: PreallocSet(ChunkId),
        deferred_ledger: Ledger,
        /// Chunks that passed the inline checks, for the host to verify,
        /// and their ids until the verdict is in.
        unverified: PreallocDeque(Unverified),
        verifying: PreallocSet(ChunkId),
        verify_ledger: Ledger,
        /// A probed claimant whose copy came while another's was being
        /// verified: it answers the probe at the verdict.
        verifying_claimant: PreallocMap(ChunkId, GenerationPeerId),
        tied: PreallocMap(PairKey, Bitmap),
        tied_bits: PreallocMap(PairKey, Bitmap),
        /// Groups without a header that a peer has named in HAVEs and
        /// offers, with the heartbeat each lapses at.
        named: PreallocMap(PairKey, u32),
        /// Unknown groups a peer has named in WANTs, with the time each
        /// place ends (seacast.md 4.5 `admitted_group`).
        wanted_groups: PreallocMap(PairKey, Timestamp),

        gossip_history: GossipHistory,
        pace_queue: PreallocDeque(PacedGossip),
        pace_timer: ?Token = null,
        upkeep: gossip.Upkeep = .{},

        /// Scratch for a set of peers that is ordered or sampled.
        peer_scratch: PreallocVec(PeerId),
        shuffle_scratch: PreallocVec(PeerId),
        /// The mark of the pass in progress over peers (`Peer.mark`).
        mark: u64 = 0,
        push_scratch: PreallocVec(PushCand),
        decode_in_scratch: PreallocVec(Chunk),

        decode_jobs: PreallocDeque(GroupToken),
        deliveries: PreallocDeque(Delivery),
        penalties: PreallocDeque(host.Penalty),
        penalties_dropped: u64 = 0,
        unreachables: PreallocDeque(host.Unreachable),
        evidence: PreallocDeque(Evidence),
        /// Buffers the node kept and holds no more, for the host to take
        /// back, and the count of those it is answerable for.
        releases: PreallocDeque(Buffer),
        buffers_kept: usize = 0,

        reclaim_pass: Reclaim = .{},

        const Self = @This();

        pub const Buffer = BufferType;
        pub const Catalog = CatalogType;
        pub const D = host.Dispatch(Buffer, Catalog);
        pub const Chunk = message.ChunkMsg(Buffer);
        pub const Entry = message.QueueEntry(Buffer);
        pub const Rpc = message.Rpc(Buffer);
        pub const Outcome = state.DispatchOutcome(Buffer);
        pub const DecodeJob = host.DecodeJob(Buffer);
        pub const Unverified = host.Unverified(Buffer);
        pub const Delivery = host.Delivery(Buffer);
        pub const Evidence = message.Evidence(Buffer);
        pub const Asks = pull.Asks;
        pub const Answers = pull.Answers;
        pub const LinkType = struct { PeerId, TypeId };

        /// A chunk waiting for the domain's word, with when it is dropped
        /// and the connection it came from.
        pub const Deferred = struct {
            until: Timestamp,
            peer: GenerationPeerId,
            chunk: Chunk,
        };

        pub fn init(allocator: Allocator, config: NodeConfig) Allocator.Error!Self {
            @setEvalBranchQuota(100_000);
            const cap = &config.capacities;
            const sizes = try Sizes.of(&config);
            const seed = config.hash_seed;
            var self: Self = undefined;
            self.config = config;
            self.clock = 0;
            self.rng = .init(config.seed);
            self.heartbeat_timer = null;
            self.closing_count = 0;
            self.pace_timer = null;
            self.upkeep = .{};
            self.mark = 0;
            self.penalties_dropped = 0;
            self.buffers_kept = 0;
            self.reclaim_pass = .{};

            var made: usize = 0;
            errdefer {
                inline for (table_names, 0..) |name, i| {
                    if (i < made) @field(self, name).deinit(allocator);
                }
            }
            inline for (table_names, 0..) |name, i| {
                const T = @FieldType(Self, name);
                @field(self, name) = try initTable(T, allocator, @field(sizes, name), &config, tableSeed(seed, i));
                made += 1;
            }

            self.timers = try queue.TimerTable.init(allocator, try Sizes.timers(&config));
            errdefer self.timers.deinit(allocator);
            self.sends = try SendQueues.init(allocator, &config);
            errdefer self.sends.deinit(allocator);

            self.slots = try PeerSlab(Peer).init(allocator, cap.max_peers);
            errdefer self.slots.deinit(allocator);
            var slots_made: usize = 0;
            errdefer for (self.slots.slots[0..slots_made]) |*slot| slot.deinit(allocator);
            for (self.slots.slots, 0..) |*slot, i| {
                slot.* = try Peer.init(allocator, cap.max_types, tableSeed(seed, 0x1000 + i));
                slots_made += 1;
            }
            self.closing = try allocator.alloc(u64, cap.max_peers);
            errdefer allocator.free(self.closing);
            @memset(self.closing, 0);

            self.groups = try Groups.init(allocator, cap.max_groups, cap.max_wide_groups, tableSeed(seed, 0x2000));
            errdefer self.groups.deinit(allocator);
            const pair_groups = @min(cap.max_pairs, cap.max_groups +| sizes.named);
            self.pairs = try Pairs.init(
                allocator,
                cap.max_pairs,
                cap.max_wide_pairs,
                pair_groups,
                cap.max_peers,
                tableSeed(seed, 0x2001),
            );
            errdefer self.pairs.deinit(allocator);
            self.gossip_history = try GossipHistory.init(allocator, 6, 3, cap.max_groups);
            errdefer self.gossip_history.deinit(allocator);
            self.deferred_ledger = try Ledger.init(allocator, cap.max_peers, .{
                .count = cap.max_deferred_chunks,
                .bytes = cap.max_deferred_bytes,
                .count_per_peer = cap.max_deferred_per_peer,
                .bytes_per_peer = cap.max_deferred_bytes_per_peer,
            });
            errdefer self.deferred_ledger.deinit(allocator);
            self.verify_ledger = try Ledger.init(allocator, cap.max_peers, .{
                .count = cap.max_unverified_chunks,
                .bytes = cap.max_unverified_bytes,
                .count_per_peer = cap.max_unverified_per_peer,
                .bytes_per_peer = cap.max_unverified_bytes_per_peer,
            });
            return self;
        }

        pub fn deinit(self: *Self, allocator: Allocator) void {
            self.verify_ledger.deinit(allocator);
            self.deferred_ledger.deinit(allocator);
            self.gossip_history.deinit(allocator);
            self.pairs.deinit(allocator);
            self.groups.deinit(allocator);
            allocator.free(self.closing);
            for (self.slots.slots) |*slot| slot.deinit(allocator);
            self.slots.deinit(allocator);
            self.sends.deinit(allocator);
            self.timers.deinit(allocator);
            inline for (table_names) |name| @field(self, name).deinit(allocator);
            self.* = undefined;
        }

        pub fn tick(self: *Self, now: Timestamp) void {
            assert(now >= self.clock);
            self.clock = now;
        }

        /// Starts the node's heartbeat. Once, before `advance`.
        pub fn start(self: *Self, now: Timestamp) void {
            assert(self.heartbeat_timer == null);
            self.tick(now);
            self.heartbeat_timer = self.timers.arm(now +| self.config.heartbeat, .heartbeat) catch null;
        }

        // Connections and links (seacast.md 1.3, 4.1; seacast-lite.md 8.1)

        /// Whether `peer`'s id may connect: it is not open, and what its
        /// last connection left has been cleared.
        pub fn peerFree(self: *const Self, peer: PeerId) bool {
            assert(peer < self.closing.len);
            return !self.slots.contains(peer) and self.closing[@intCast(peer)] == 0;
        }

        /// Registers a connected peer and, with `send_joins`, sends our
        /// JOIN for every type. `peer` is below `max_peers`.
        /// `error.PeerClosing`: the last connection with this id is still
        /// being cleared; the host retries after `advance`, or takes
        /// another id. A peer already connected is left as it is.
        pub fn connectPeer(
            self: *Self,
            peer: PeerId,
            send_joins: bool,
            now: Timestamp,
            catalog: Catalog,
        ) ConnectError!void {
            self.tick(now);
            assert(peer < self.closing.len);
            if (self.closing[@intCast(peer)] != 0) return error.PeerClosing;
            if (!self.slots.open(peer)) return;
            const slot = self.slots.getMut(peer).?;
            slot.reset();
            slot.node_id = D.nodeId(catalog, peer);
            self.peers.push(peer) catch unreachable;
            self.sends.connect(peer);
            assert(self.slots.stamp(peer).generation() == self.sends.queue.stamp(peer).generation());
            if (!send_joins) return;
            const joined = D.joinedTypes(catalog);
            assert(joined.len <= self.config.capacities.max_types);
            for (joined) |t| {
                // Once a link and type; owed if the queue is full
                // (seacast.md 4.1 `send_join`).
                const join = D.ourJoin(catalog, t).?;
                _ = slot.join_sent.put(t, join) catch unreachable;
                const owed = self.sends.sendRelation(peer, .{ .join = join });
                assert(owed);
                self.relink(peer, t);
            }
        }

        /// Ends `peer`'s connection (seacast-lite.md 8.1). Nothing more is
        /// sent to it or taken from it; what the tables hold of it goes as
        /// `advance` clears them.
        pub fn disconnectPeer(self: *Self, peer: PeerId, now: Timestamp) void {
            self.tick(now);
            assert(peer < self.closing.len);
            const slot = self.slots.close(peer) orelse return;
            slot.reset();
            const at = std.mem.indexOfScalar(PeerId, self.peers.constSlice(), peer).?;
            _ = self.peers.remove(at);
            self.sends.disconnect(peer);
            self.deferred_ledger.dropPeer(peer);
            self.verify_ledger.dropPeer(peer);
            assert(self.closing[@intCast(peer)] == 0);
            self.closing[@intCast(peer)] = self.reclaim_pass.doom();
            self.closing_count += 1;
        }

        /// Starts a new period of the limits the specification counts per
        /// slot: the routed requests passed on per peer (`FORWARD_LIMIT`,
        /// seacast.md 4.5).
        pub fn resetPeriod(self: *Self) void {
            self.forwarded.clear();
        }

        /// Counts `peer` as linked for `t` once both JOINs are recorded and
        /// ours is queued, not owed (seacast.md 4.1 `links`).
        pub fn relink(self: *Self, peer: PeerId, t: TypeId) void {
            if (self.leaving.containsKey(.{ peer, t })) return;
            self.relinkNow(peer, t);
        }

        fn relinkNow(self: *Self, peer: PeerId, t: TypeId) void {
            if (self.joinRecv(peer, t) == null or self.joinSent(peer, t) == null) return;
            if (self.sends.joinOwed(peer, t)) return;
            // A row a type the node has joined: `max_types` of them.
            self.linked.insert(t, peer) catch {};
        }

        /// Takes back `peer`'s JOIN for `t`: on gossipsub's wires, its
        /// unsubscription from the type's last topic (seacast-bindings.md
        /// 0). The link no longer counts for the type and its relations of
        /// the type end. Our JOIN stands: a later JOIN of the peer's links
        /// the type again, once our GRAFTs and backoffs of the link have
        /// been cleared.
        pub fn onLeave(self: *Self, peer: PeerId, t: TypeId) void {
            const slot = self.slots.getMut(peer) orelse return;
            if (slot.join_recv.remove(t) == null) return;
            _ = self.linked.remove(t, peer);
            self.push_in.removePeerType(peer, t);
            self.push_out.removePeerType(peer, t);
            // A place a link and type whose JOIN was recorded.
            _ = self.leaving.put(.{ peer, t }, self.reclaim_pass.doom()) catch unreachable;
        }

        pub fn joinRecv(self: *const Self, peer: PeerId, t: TypeId) ?*const Join {
            const slot = self.slots.get(peer) orelse return null;
            return slot.join_recv.get(t);
        }

        pub fn joinSent(self: *const Self, peer: PeerId, t: TypeId) ?*const Join {
            const slot = self.slots.get(peer) orelse return null;
            return slot.join_sent.get(t);
        }

        // The writer's side

        pub fn setWriting(self: *Self, peer: PeerId, is_writing: bool) void {
            assert(peer < self.closing.len);
            self.sends.setWriting(peer, is_writing);
        }

        pub fn nextWritablePeer(self: *Self) ?PeerId {
            return self.sends.nextWritablePeer();
        }

        pub fn hasPending(self: *const Self, peer: PeerId) bool {
            return self.sends.hasPending(peer);
        }

        // Frames (seacast.md 4 `on_frame`)

        pub fn onFrame(self: *Self, peer: PeerId, rpc: *const Rpc, now: Timestamp, catalog: Catalog) host.FrameResult {
            return self.onFramePart(peer, rpc, false, now, catalog);
        }

        /// `onFrame` for a binding whose frame holds more than an `Rpc`
        /// does, as a gossipsub RPC: the host hands the frame over in
        /// parts, its holdings in the last ones. `offered`: an earlier part
        /// of the frame bore an offer, so the frame is counted already
        /// (4.3).
        ///
        /// `rpc.chunk.cached_id` is the binding's, from the frame's bytes,
        /// and begins with the chunk's group (rule R6).
        pub fn onFramePart(
            self: *Self,
            peer: PeerId,
            rpc: *const Rpc,
            offered_before: bool,
            now: Timestamp,
            catalog: Catalog,
        ) host.FrameResult {
            self.tick(now);
            assert(peer < self.closing.len);
            var result: host.FrameResult = .{ .offered = offered_before };
            if (!self.slots.contains(peer)) return result;
            for (rpc.joins.constSlice()) |join| self.onJoin(peer, join, catalog);
            // Chunks and holdings are taken on any link for types this node
            // runs; GRAFT, PRUNE, offers and WANTs require the link to have
            // joined the type (seacast.md 2, 4.1).
            if (rpc.chunk) |*chunk| {
                assert(GroupId.ofChunkId(&chunk.cached_id).eql(&chunk.group));
                if (D.joined(catalog, chunk.group.type_id)) {
                    result.chunk_kept = self.onChunk(peer, chunk.*, now, catalog);
                }
            }
            // One WANT per group: an offer's asks are bits of one bitmap.
            var asks: InlineVec(Want, max_entry_control) = .{};
            for (rpc.haves.constSlice()) |*have| {
                if (!have.offer or !self.linkedAndJoined(peer, have.group.type_id, catalog)) continue;
                if (!result.offered) {
                    result.offered = true;
                    self.slots.getMut(peer).?.ihave_frames += 1;
                }
                const offered_asks = self.onOffer(peer, have, now, catalog);
                for (offered_asks.constSlice()) |ask| {
                    const existing = for (asks.slice()) |*want| {
                        if (want.group.eql(&ask.group)) break want;
                    } else null;
                    if (existing) |want| {
                        _ = want.bits.setChecked(ask.index);
                    } else if (ask.index < max_bitmap_bits) {
                        asks.push(.initPullAsk(ask)) catch {};
                    }
                }
            }
            var wants: InlineVec(Want, max_entry_control) = .{};
            for (rpc.wants.constSlice()) |want| {
                if (self.linkedAndJoined(peer, want.group.type_id, catalog)) wants.push(want) catch unreachable;
            }
            const answers = self.onWant(peer, wants.constSlice(), now, catalog);
            // A GRAFT's answer goes on its own, in the order of the link's
            // relation messages (4.1).
            for (rpc.grafts.constSlice()) |graft| {
                if (self.linkedAndJoined(peer, graft.object_type, catalog)) self.onGraft(peer, graft, now, catalog);
            }
            for (rpc.prunes.constSlice()) |prune| {
                if (self.linkedAndJoined(peer, prune.object_type, catalog)) self.onPrune(peer, prune, now, catalog);
            }
            for (rpc.haves.constSlice()) |have| {
                if (!have.offer and D.joined(catalog, have.group.type_id)) self.onHolding(peer, have, now, catalog);
            }
            self.respond(peer, asks.constSlice(), answers.constSlice());
            return result;
        }

        /// Whether the link to `peer` has joined `t`, a type this node runs:
        /// resolved before anything of the type is asked of the catalog
        /// (rule R8).
        pub fn linkedAndJoined(self: *const Self, peer: PeerId, t: TypeId, catalog: Catalog) bool {
            return D.joined(catalog, t) and self.isLinked(peer, t);
        }

        /// Records that `peer` does not want the chunk `id`: an ask of it
        /// by id is then not answered (4.5 `unwanted`). For a binding that
        /// carries such ids, as gossipsub's IDONTWANT. Taken only for a
        /// group this node has a record of, and goes with it, or
        /// `have_ttl` heartbeats after it was last said; at most
        /// `max_unwanted_ids` per peer and heartbeat, and a peer's equal
        /// share of the table at one time (rule R10). Returns whether it
        /// was kept.
        pub fn noteUnwanted(self: *Self, peer: PeerId, id: ChunkId) bool {
            const group = GroupId.ofChunkId(&id);
            if (self.groups.get(&group) == null or self.expired(&group)) return false;
            const slot = self.slots.getMut(peer) orelse return false;
            if (slot.unwanted_ids >= self.config.max_unwanted_ids) return false;
            slot.unwanted_ids += 1;
            const until = self.upkeep.beat +| @max(1, self.config.have_ttl);
            if (self.unwanted.getMut(.{ peer, id })) |lapses| {
                lapses.* = until;
                return false;
            }
            const share = self.unwanted.capacity() / @max(1, self.closing.len);
            if (slot.unwanted_held >= share or self.unwanted.isFull()) return false;
            _ = self.unwanted.put(.{ peer, id }, until) catch unreachable;
            slot.unwanted_held += 1;
            return true;
        }

        /// Sends one combined response per RPC handled (seacast-lite.md 4.1
        /// `respond`). The control goes ahead of the answers.
        pub fn respond(self: *Self, peer: PeerId, asks: []const Want, answers: []const GroupIndex) void {
            for (asks) |want| _ = self.enqueue(peer, .fromWant(want), false);
            for (answers) |answer| {
                const group = answer[0];
                const index = answer[1];
                if (self.resolveChunk(&group, index) == null) continue;
                const item: Queued = .{ .chunk = .{ .group = group, .index = index, .solicited = true } };
                if (self.enqueue(peer, item, false)) continue;
                self.sends.oweAnswer(peer, group, index, self.singleChunk(&group)) catch {};
            }
        }

        // Time

        pub fn nextDeadline(self: *const Self) ?Timestamp {
            return self.timers.nextDeadline();
        }

        /// Fires the timers due at `now`, then runs the heartbeat's upkeep
        /// and clears tables, a unit of `budget` a timer or a table entry
        /// seen. While both have work, each has half of what the timers
        /// left.
        pub fn advance(self: *Self, now: Timestamp, budget: u32, catalog: Catalog) host.Advance {
            self.tick(now);
            var left = budget;
            var result: host.Advance = .{};
            while (left > 0) {
                const fired = self.timers.popDue(now) orelse break;
                left -= 1;
                result.fired += 1;
                self.onTimer(fired, now, catalog);
            }
            const given = if (self.reclaim_pass.active) left - left / 2 else left;
            var for_upkeep = given;
            self.runUpkeep(&for_upkeep, now, catalog);
            left -= given - for_upkeep;
            self.reclaim(&left, now);
            result.upkeep = self.upkeep.active;
            // A writer may wait on a timer's room, not only on the window's.
            self.sends.wakeFront();
            const next = self.timers.nextDeadline();
            result.due = next != null and next.? <= now;
            result.reclaiming = self.reclaim_pass.active;
            return result;
        }

        fn onTimer(self: *Self, fired: queue.TimerTable.Fired, now: Timestamp, catalog: Catalog) void {
            switch (fired.event) {
                .retry_offer => |ask| {
                    const armed = self.retry_armed.get(ask) orelse return;
                    if (!armed.eql(fired.token)) return;
                    _ = self.retry_armed.remove(ask);
                    self.retryOffer(ask, now, catalog);
                },
                .promise_due => |due| {
                    const peer = self.slots.resolve(due.peer) orelse return;
                    const armed = self.promises.get(due.ask, peer) orelse return;
                    if (!armed.eql(fired.token)) return;
                    self.promiseDue(due.ask, peer, now, catalog);
                },
                .ask_parked => |ask| {
                    const armed = self.last_resort_armed.get(ask) orelse return;
                    if (!armed.eql(fired.token)) return;
                    _ = self.last_resort_armed.remove(ask);
                    self.askParked(ask, now, catalog);
                },
                .window_timeout => |sent| {
                    const peer = self.slots.resolve(sent.peer) orelse return;
                    // No holding came in time for a chunk this node
                    // published, which is acknowledged anyway (seacast.md
                    // 4.11 `window_timeout`).
                    if (!self.sends.windowTimeout(.{ peer, sent.group, sent.index }, fired.token)) return;
                    if (sent.index < max_bitmap_bits and self.groups.hasBits(&sent.group, .origin)) {
                        self.originAcked(sent.group, &.singleton(sent.index), catalog);
                    }
                },
                .reconsider => |group| {
                    const record = self.groups.getMut(&group) orelse return;
                    const armed = record.reconsider_timer orelse return;
                    if (!armed.eql(fired.token)) return;
                    record.reconsider_timer = null;
                    self.reconsider(group, now, catalog);
                },
                .resample => |due| {
                    self.resample(due.group, due.index, due.peer, due.first, fired.token, now, catalog);
                },
                .pace_tick => {
                    const armed = self.pace_timer orelse return;
                    if (!armed.eql(fired.token)) return;
                    self.pace_timer = null;
                    self.onPaceTick(now, catalog);
                },
                .heartbeat => {
                    const armed = self.heartbeat_timer orelse return;
                    if (!armed.eql(fired.token)) return;
                    self.heartbeat_timer = self.timers.arm(now +| self.config.heartbeat, .heartbeat) catch unreachable;
                    self.onHeartbeat();
                },
            }
        }

        /// `deadline`, or the end of `group`'s life if that is sooner: no
        /// timer outlives what it serves (rule R2).
        pub fn capAtExpiry(self: *const Self, group: *const GroupId, deadline: Timestamp, now: Timestamp) Timestamp {
            var cap = now +| self.config.group_ttl;
            if (self.groups.get(group)) |record| {
                if (record.deadline) |end| cap = @min(cap, @max(end, now));
            }
            return @min(deadline, cap);
        }

        fn armOne(
            self: *Self,
            armed: *PreallocMap(Ask, Token),
            ask: Ask,
            deadline: Timestamp,
            event: TimerEvent,
            now: Timestamp,
        ) Error!void {
            const at = self.capAtExpiry(&ask.group, deadline, now);
            if (armed.get(ask)) |existing| {
                if (self.timers.deadlineOf(existing.*)) |armed_at| {
                    if (armed_at <= at) return;
                    _ = self.timers.cancel(existing.*);
                } else if (self.timers.isFull()) return error.Full;
            } else if (armed.isFull() or self.timers.isFull()) return error.Full;
            _ = armed.put(ask, self.timers.arm(at, event) catch unreachable) catch unreachable;
        }

        /// Arms the one retry of `ask` (`retry_offer(a)`). One already armed
        /// stays if it is no later.
        pub fn armRetry(self: *Self, ask: Ask, deadline: Timestamp, now: Timestamp) Error!void {
            return self.armOne(&self.retry_armed, ask, deadline, .{ .retry_offer = ask }, now);
        }

        /// Arms the one last resort of `ask` (`ask_parked(a)`).
        pub fn armLastResort(self: *Self, ask: Ask, deadline: Timestamp, now: Timestamp) Error!void {
            return self.armOne(&self.last_resort_armed, ask, deadline, .{ .ask_parked = ask }, now);
        }

        // Output queues (rule R3)

        /// Level 2 of a group is due. Null with jobs left if the group
        /// ended or changed since the job was queued: the host calls again.
        pub fn popDecodeJob(self: *Self) ?DecodeJob {
            const bound = self.decode_jobs.len;
            for (0..bound) |_| {
                const token = self.decode_jobs.popFront().?;
                const record = self.groups.resolve(token) orelse continue;
                if (record.state != .decoding) continue;
                const shape = self.decodeInputs(&token.group) orelse continue;
                return .{ .token = token, .shape = shape, .chunks = self.decode_in_scratch.constSlice() };
            }
            return null;
        }

        /// The next chunk whose proof the host is to check.
        pub fn popUnverified(self: *Self) ?Unverified {
            return self.unverified.popFront();
        }

        pub fn popDelivery(self: *Self) ?Delivery {
            const delivery = self.deliveries.popFront() orelse return null;
            self.buffers_kept -= 1;
            return delivery;
        }

        pub fn popPenalty(self: *Self) ?host.Penalty {
            return self.penalties.popFront();
        }

        pub fn popUnreachable(self: *Self) ?host.Unreachable {
            return self.unreachables.popFront();
        }

        pub fn popEvidence(self: *Self) ?Evidence {
            const body = self.evidence.popFront() orelse return null;
            self.buffers_kept -= 1;
            return body;
        }

        /// A buffer the node kept and holds no more: the host's again.
        pub fn popRelease(self: *Self) ?Buffer {
            const buffer = self.releases.popFront() orelse return null;
            self.buffers_kept -= 1;
            return buffer;
        }

        /// Penalises `peer` (`penalise(p)`). With no room the penalty is
        /// counted in `penalties_dropped`: the protocol goes on.
        pub fn penalise(self: *Self, peer: PeerId, reason: PenaltyReason) void {
            const slot = self.slots.get(peer) orelse return;
            const penalty: host.Penalty = .{ .peer = self.slots.stamp(peer), .node_id = slot.node_id, .reason = reason };
            self.penalties.pushBack(penalty) catch {
                self.penalties_dropped += 1;
            };
        }

        /// Takes a buffer for the node to keep, if it has room to hand it
        /// back later: before anything is stored of it (rule R7). Every
        /// buffer in `chunks`, `pending`, `unverified`, `deliveries` and
        /// `evidence` was taken so.
        pub fn keepBuffer(self: *Self) Error!void {
            if (self.buffers_kept >= self.releases.capacity()) return error.Full;
            self.buffers_kept += 1;
        }

        /// Hands a kept buffer back to the host.
        pub fn releaseBuffer(self: *Self, buffer: Buffer) void {
            assert(self.buffers_kept > self.releases.len);
            self.releases.pushBack(buffer) catch unreachable;
        }

        // Shared state queries

        pub fn accepted(self: *const Self, group: *const GroupId, index: u32) bool {
            return !self.dropped(group) and self.chunks.containsKey(.{ group.*, index });
        }

        /// Whether the chunk stored at `(group, index)` is the one with id
        /// `id` (`accepted(mid)`).
        pub fn acceptedId(self: *const Self, id: *const ChunkId, group: *const GroupId, index: u32) bool {
            if (self.dropped(group)) return false;
            const known = self.known_id.get(.{ group.*, index }) orelse return false;
            return std.mem.eql(u8, known, id);
        }

        /// The chunk stored at `(group, index)`, lent: not of a group that
        /// was dropped or has ended.
        pub fn resolveChunk(self: *const Self, group: *const GroupId, index: u32) ?Chunk {
            if (self.dropped(group) or self.expired(group)) return null;
            const chunk = self.chunks.get(.{ group.*, index }) orelse return null;
            return chunk.*;
        }

        /// Whether `group` is open with one chunk: what is owed of it is
        /// kept in a peer's ring.
        pub fn singleChunk(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            const shape = record.hdr orelse return false;
            return shape.n == 1;
        }

        pub fn held(self: *const Self, ask: Ask) bool {
            return self.groups.hasBit(&ask.group, .mine, ask.index);
        }

        pub fn gated(self: *const Self, ask: Ask) bool {
            const record = self.groups.get(&ask.group) orelse return false;
            return (record.stop_pull orelse false) and !self.probe_asks.contains(ask);
        }

        /// Whether `group` has ended and is kept out.
        pub fn expired(self: *const Self, group: *const GroupId) bool {
            return self.tombstones.containsKey(group.*);
        }

        /// Whether `group` failed level 2 or 3 (`drop_group`): its chunks
        /// are not acted on (seacast.md 4.6).
        pub fn dropped(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            return record.state == .invalid;
        }

        pub fn holderCount(self: *const Self, group: *const GroupId, index: u32) usize {
            return self.holders.count(.{ group.*, index });
        }

        pub fn groupState(self: *const Self, group: *const GroupId) ?GroupState {
            const record = self.groups.get(group) orelse return null;
            return record.state;
        }

        pub fn overIhaveLimits(self: *const Self, peer: PeerId) bool {
            const slot = self.slots.get(peer) orelse return false;
            return slot.ihave_frames > self.config.max_ihave_messages or
                slot.ihave_asked >= self.config.max_ihave_length;
        }

        /// Whether a HAVE's bits are within its group's count. The type
        /// bounds their length.
        pub fn validHave(self: *const Self, have: *const Have) bool {
            const record = self.groups.get(&have.group) orelse return true;
            const shape = record.hdr orelse return true;
            return have.bits.allBelow(shape.n);
        }

        fn namedHeartbeats(self: *const Self) u32 {
            const beat = @max(1, self.config.heartbeat);
            const beats = std.math.divCeil(u64, self.config.group_ttl, beat) catch unreachable;
            return @max(1, std.math.cast(u32, beats) orelse std.math.maxInt(u32));
        }

        fn hasHeader(self: *const Self, group: *const GroupId) bool {
            const record = self.groups.get(group) orelse return false;
            return record.hdr != null;
        }

        /// Whether `peer` may have state kept for `group`: always for a
        /// group with a header, else as one of the `MAX_PENDING_GROUPS` it
        /// has named lately (`admitted_group(p, g)`). Naming a group again
        /// keeps its place.
        pub fn admitGroup(self: *Self, peer: PeerId, group: *const GroupId) bool {
            if (self.hasHeader(group)) return true;
            // As long as the group's own state would live without a chunk.
            const beats = self.namedHeartbeats();
            const until = self.upkeep.beat +| beats;
            if (self.named.getMut(.{ peer, group.* })) |lapses| {
                lapses.* = until;
                return true;
            }
            const slot = self.slots.getMut(peer) orelse return false;
            if (slot.named_count >= self.config.max_pending_groups or self.named.isFull()) return false;
            _ = self.named.put(.{ peer, group.* }, until) catch unreachable;
            slot.named_count += 1;
            return true;
        }

        /// Whether `peer` may have WANT state kept for `group`: always for
        /// an open group, else as one of the `MAX_PENDING_GROUPS` unknown
        /// groups it has named in WANTs. A place lasts `GROUP_TTL` from the
        /// group's first naming (seacast.md 4.5 `admitted_group`).
        pub fn admitWantGroup(self: *Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            if (self.hasHeader(group) or self.wanted_groups.containsKey(.{ peer, group.* })) return true;
            const slot = self.slots.getMut(peer) orelse return false;
            if (slot.wanted_count >= self.config.max_pending_groups or self.wanted_groups.isFull()) return false;
            _ = self.wanted_groups.put(.{ peer, group.* }, now +| self.config.group_ttl) catch unreachable;
            slot.wanted_count += 1;
            return true;
        }

        /// Frees every peer's WANT place for `group`, which has opened.
        pub fn releaseWantedGroup(self: *Self, group: *const GroupId) void {
            for (self.peers.constSlice()) |peer| {
                if (self.wanted_groups.remove(.{ peer, group.* }) == null) continue;
                const slot = self.slots.getMut(peer).?;
                assert(slot.wanted_count > 0);
                slot.wanted_count -= 1;
            }
        }

        pub fn tieRoom(self: *const Self, peer: PeerId, group: *const GroupId, index: u32) bool {
            if (index >= max_bitmap_bits) return false;
            if (self.groups.get(group)) |record| {
                if (record.hdr) |shape| {
                    if (index >= shape.n) return false;
                }
            }
            if (self.tied.containsKey(.{ peer, group.* })) return true;
            const slot = self.slots.get(peer) orelse return false;
            return slot.tie_count < self.config.max_pending_groups;
        }

        // Ending a group

        /// Whether `retireGroup` would take `group`.
        pub fn canRetire(self: *const Self, group: *const GroupId) bool {
            return self.expiring.hasRoom(group.*) and self.tombstones.hasRoom(group.*);
        }

        /// Ends `group`: its record goes, a tombstone keeps it out until
        /// `until`, and nothing of it is written from now on. What the
        /// tables hold of it goes as `advance` clears them. `error.Full`,
        /// with nothing changed, while too many groups are being cleared.
        pub fn retireGroup(self: *Self, group: GroupId, until: Timestamp) Error!void {
            if (!self.canRetire(&group)) return error.Full;
            if (self.groups.remove(&group)) |record| {
                if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
            }
            const clean_lap = self.reclaim_pass.doom();
            _ = self.tombstones.put(group, until) catch unreachable;
            _ = self.expiring.put(group, clean_lap) catch unreachable;
            self.sends.cancelGroup(group, clean_lap);
            assert(self.expired(&group));
        }

        /// Whether a tombstone that ends at `until` may be given up: its
        /// time has passed and nothing is left of its group in the tables.
        pub fn tombstoneDone(self: *const Self, group: *const GroupId, until: Timestamp, now: Timestamp) bool {
            return now > until and !self.expiring.containsKey(group.*);
        }

        // Reclaim (rule R9)

        fn peerGone(self: *const Self, peer: PeerId) bool {
            return peer >= self.closing.len or !self.slots.contains(peer);
        }

        fn groupGone(self: *const Self, group: *const GroupId) bool {
            return self.expiring.containsKey(group.*);
        }

        /// Whether a table's key names a closed peer or an ended group.
        fn keyGone(self: *const Self, key: anytype) bool {
            const K = @typeInfo(@TypeOf(key)).pointer.child;
            if (K == GroupId) return self.groupGone(key);
            if (K == ChunkId) return self.groupGone(&GroupId.ofChunkId(key));
            if (K == Ask) return self.groupGone(&key.group);
            if (K == PeerId) return self.peerGone(key.*);
            switch (@typeInfo(K)) {
                .@"struct" => |info| {
                    if (!info.is_tuple) @compileError("no reading of key " ++ @typeName(K));
                    inline for (info.fields) |field| {
                        const part = &@field(key.*, field.name);
                        if (field.type == GroupId or field.type == ChunkId or field.type == PeerId) {
                            if (self.keyGone(part)) return true;
                        }
                    }
                    return false;
                },
                else => return false,
            }
        }

        fn sweepKeys(self: *Self, comptime name: []const u8, budget: *u32, comptime hook: anytype) bool {
            const table = &@field(self, name);
            const map = if (@hasField(@TypeOf(table.*), "map")) &table.map else table;
            const Map = @TypeOf(map.*);
            const Step = struct {
                fn keep(node: *Self, key: *const Map.Key, value: *Map.Value) bool {
                    if (!node.keyGone(key)) return true;
                    if (@TypeOf(hook) != @TypeOf(null)) hook(node, key, value);
                    return false;
                }
            };
            return map.sweep(.reclaim, budget, self, Step.keep);
        }

        fn sweepSets(self: *Self, comptime name: []const u8, budget: *u32) bool {
            const Sets = @FieldType(Self, name);
            const Step = struct {
                fn keep(node: *Self, key: *const Sets.Key, row: []u64) bool {
                    if (node.keyGone(key)) return false;
                    for (row, node.slots.live_words) |*word, live| word.* &= live;
                    return true;
                }
            };
            return @field(self, name).sweep(.reclaim, budget, self, Step.keep);
        }

        fn sweepAskPeers(self: *Self, comptime name: []const u8, budget: *u32, comptime timed: bool) bool {
            const Table = @FieldType(Self, name);
            const Step = struct {
                fn keep(node: *Self, ask: Ask, peer: PeerId, value: *Table.Value) bool {
                    if (!node.groupGone(&ask.group) and !node.peerGone(peer)) return true;
                    if (timed) _ = node.timers.cancel(value.*);
                    return false;
                }
            };
            return @field(self, name).sweep(.reclaim, budget, self, Step.keep);
        }

        /// A GRAFT or backoff of a link and type that left, or of a closed
        /// peer.
        fn sweepLinks(self: *Self, comptime name: []const u8, budget: *u32) bool {
            const table = &@field(self, name);
            const map = if (@hasField(@TypeOf(table.*), "map")) &table.map else table;
            const Map = @TypeOf(map.*);
            const Step = struct {
                fn keep(node: *Self, key: *const Map.Key, _: *Map.Value) bool {
                    return !node.peerGone(key[0]) and !node.leaving.containsKey(.{ key[0], key[1] });
                }
            };
            return map.sweep(.reclaim, budget, self, Step.keep);
        }

        const Hooks = struct {
            fn chunk(node: *Self, _: anytype, value: anytype) void {
                node.releaseBuffer(value.frame);
            }

            fn timer(node: *Self, _: anytype, value: anytype) void {
                _ = node.timers.cancel(value.*);
            }

            fn tie(node: *Self, key: anytype, _: anytype) void {
                const slot = node.slots.getMut(key[0]) orelse return;
                slot.tie_count -|= 1;
            }

            fn name(node: *Self, key: anytype, _: anytype) void {
                const slot = node.slots.getMut(key[0]) orelse return;
                slot.named_count -|= 1;
            }

            fn wanted(node: *Self, key: anytype, _: anytype) void {
                const slot = node.slots.getMut(key[0]) orelse return;
                slot.wanted_count -|= 1;
            }

            fn unwantedId(node: *Self, key: anytype, _: anytype) void {
                const slot = node.slots.getMut(key[0]) orelse return;
                slot.unwanted_held -|= 1;
            }
        };

        const link_tables = [_][]const u8{ "grafted_in", "grafted_out", "backoff" };

        const plain_tables = [_][]const u8{
            "known_id",
            "serve_count",
            "asked_at",
            "held_back",
            "held_groups",
            "probe_asks",
            "probe_waiting_of",
            "probe_answers",
            "sampled_from",
            "samples_in_flight",
            "plan_refused",
            "rsample_asked",
            "rsamples",
            "seen_ids",
            "pending_ids",
            "verifying",
            "verifying_claimant",
            "tied_bits",
        };

        const set_tables = [_][]const u8{
            "linked",           "holders",      "standing",      "routed_standing",
            "claims",           "asked_parked", "probe_waiting", "joins_pending",
            "joins_announcing",
        };

        const hooked_tables = .{
            .{ "chunks", Hooks.chunk },
            .{ "last_resort_armed", Hooks.timer },
            .{ "retry_armed", Hooks.timer },
            .{ "tied", Hooks.tie },
            .{ "named", Hooks.name },
            .{ "wanted_groups", Hooks.wanted },
            .{ "unwanted", Hooks.unwantedId },
        };

        const other_steps = [_][]const u8{
            "leaving",
            "relations_out",
            "relations_in",
            "pairs",
            "kept_parks",
            "offers",
            "tried",
            "promises",
            "held_samples",
            "pending",
            "unverified",
            "gossip",
            "paced",
            "groups",
            "sent",
            "queues",
            "cancelled",
            "expiring",
        };

        const step_count = link_tables.len + plain_tables.len + set_tables.len + hooked_tables.len +
            other_steps.len;

        /// One step of the pass, by its place in the lap. `true` when the
        /// step's table has been seen whole.
        fn reclaimStep(self: *Self, step: usize, budget: *u32, now: Timestamp) bool {
            var at: usize = 0;
            inline for (link_tables) |name| {
                if (step == at) return self.sweepLinks(name, budget);
                at += 1;
            }
            inline for (plain_tables) |name| {
                if (step == at) return self.sweepKeys(name, budget, null);
                at += 1;
            }
            inline for (set_tables) |name| {
                if (step == at) return self.sweepSets(name, budget);
                at += 1;
            }
            inline for (hooked_tables) |hooked| {
                if (step == at) return self.sweepKeys(hooked[0], budget, hooked[1]);
                at += 1;
            }
            inline for (other_steps) |name| {
                if (step == at) return self.reclaimOther(name, budget, now);
                at += 1;
            }
            unreachable;
        }

        fn reclaimOther(self: *Self, comptime name: []const u8, budget: *u32, now: Timestamp) bool {
            const eql = std.mem.eql;
            if (comptime eql(u8, name, "leaving")) {
                const Step = struct {
                    fn keep(node: *Self, link: *const LinkType, clean_lap: *u64) bool {
                        if (node.peerGone(link[0])) return false;
                        if (clean_lap.* > node.reclaim_pass.lap + 1) return true;
                        node.relinkNow(link[0], link[1]);
                        return false;
                    }
                };
                return self.leaving.sweep(.reclaim, budget, self, Step.keep);
            } else if (comptime eql(u8, name, "relations_out")) {
                return self.push_out.sweepPeers(.reclaim, budget, self.slots.live_words);
            } else if (comptime eql(u8, name, "relations_in")) {
                return self.push_in.sweepPeers(.reclaim, budget, self.slots.live_words);
            } else if (comptime eql(u8, name, "pairs")) {
                const Step = struct {
                    fn keep(node: *Self, key: *const PairKey) bool {
                        return !node.keyGone(key);
                    }
                };
                return self.pairs.sweep(.reclaim, budget, self, Step.keep);
            } else if (comptime eql(u8, name, "kept_parks")) {
                const Step = struct {
                    node: *Self,
                    now: Timestamp,

                    fn keep(step: @This(), key: *const @FieldType(Self, "kept_parks").Key, until: *Timestamp) bool {
                        return step.now < until.* and !step.node.keyGone(key);
                    }
                };
                const step: Step = .{ .node = self, .now = now };
                return self.kept_parks.sweep(.reclaim, budget, step, Step.keep);
            } else if (comptime eql(u8, name, "offers")) {
                const Step = struct {
                    fn keep(node: *Self, ask: *const Ask, announcers: *Announcers) bool {
                        const gone = node.groupGone(&ask.group);
                        var write: usize = 0;
                        for (announcers.constSlice()) |peer| {
                            const slot = node.slots.getMut(peer) orelse continue;
                            if (gone) {
                                slot.listed_count -|= 1;
                                continue;
                            }
                            announcers.data[write] = peer;
                            write += 1;
                        }
                        announcers.len = write;
                        return write > 0;
                    }
                };
                return self.offers.sweep(.reclaim, budget, self, Step.keep);
            } else if (comptime eql(u8, name, "tried")) {
                return self.sweepAskPeers("tried", budget, false);
            } else if (comptime eql(u8, name, "promises")) {
                return self.sweepAskPeers("promises", budget, true);
            } else if (comptime eql(u8, name, "held_samples")) {
                const Step = struct {
                    fn keep(node: *Self, waiting: *HeldSample) bool {
                        return !node.groupGone(&waiting.group) and !node.groupGone(&waiting.scope);
                    }
                };
                charge(budget, 1 + self.held_samples.len / 8);
                self.held_samples.retain(self, Step.keep);
                return true;
            } else if (comptime eql(u8, name, "pending")) {
                charge(budget, 1 + self.pending.len / 8);
                var at: usize = 0;
                const bound = self.pending.len;
                for (0..bound) |_| {
                    const deferred = &self.pending.slice()[at];
                    const peer = self.slots.resolve(deferred.peer);
                    if (peer != null and !self.groupGone(&deferred.chunk.group)) {
                        at += 1;
                        continue;
                    }
                    const size = host.bufferLen(Buffer, &deferred.chunk.frame);
                    if (peer) |live| self.deferred_ledger.release(live, size);
                    _ = self.pending_ids.remove(deferred.chunk.cached_id);
                    self.releaseBuffer(deferred.chunk.frame);
                    _ = self.pending.swapRemove(at);
                }
                return true;
            } else if (comptime eql(u8, name, "unverified")) {
                const Step = struct {
                    fn keep(node: *Self, waiting: *Unverified) bool {
                        const peer = node.slots.resolve(waiting.peer);
                        if (peer != null and node.groups.resolve(waiting.token) != null) return true;
                        const size = host.bufferLen(Buffer, &waiting.chunk.frame);
                        if (peer) |live| node.verify_ledger.release(live, size);
                        _ = node.verifying.remove(waiting.chunk.cached_id);
                        node.releaseBuffer(waiting.chunk.frame);
                        return false;
                    }
                };
                charge(budget, 1 + self.unverified.len / 8);
                self.unverified.retain(self, Step.keep);
                return true;
            } else if (comptime eql(u8, name, "gossip")) {
                const Step = struct {
                    fn keep(node: *Self, group: *const GroupId) bool {
                        return !node.groupGone(group);
                    }
                };
                charge(budget, 1 + self.gossip_history.len() / 8);
                self.gossip_history.retainGroups(self, Step.keep);
                return true;
            } else if (comptime eql(u8, name, "paced")) {
                const Step = struct {
                    fn item(node: *Self, entry: *const state.GroupBitmap) bool {
                        return !node.groupGone(&entry.group);
                    }
                    fn keep(node: *Self, paced: *PacedGossip) bool {
                        if (node.slots.resolve(paced.peer) == null) return false;
                        paced.items.retain(node, item);
                        return !paced.items.isEmpty();
                    }
                };
                charge(budget, 1 + self.pace_queue.len);
                self.pace_queue.retain(self, Step.keep);
                return true;
            } else if (comptime eql(u8, name, "groups")) {
                const Step = struct {
                    node: *Self,
                    now: Timestamp,

                    fn visit(step: @This(), group: *const GroupId, record: *Group) void {
                        const probed = record.probed orelse return;
                        if (step.node.slots.resolve(probed) != null) return;
                        step.node.claimantClosed(group.*, record, step.now);
                    }
                };
                const step: Step = .{ .node = self, .now = now };
                return self.groups.sweep(.reclaim, budget, step, Step.visit);
            } else if (comptime eql(u8, name, "sent")) {
                return self.sends.sweepSent(budget, self.slots.live_words, &self.timers);
            } else if (comptime eql(u8, name, "queues")) {
                return self.sends.sweepQueues(&self.reclaim_pass.queue_cursor, budget);
            } else if (comptime eql(u8, name, "cancelled")) {
                return self.sends.sweepCancelled(budget, self.reclaim_pass.lap + 1);
            } else if (comptime eql(u8, name, "expiring")) {
                const Step = struct {
                    fn keep(finished: u64, _: *const GroupId, clean_lap: *u64) bool {
                        return clean_lap.* > finished;
                    }
                };
                return self.expiring.sweep(.reclaim, budget, self.reclaim_pass.lap + 1, Step.keep);
            } else @compileError("no reclaim step " ++ name);
        }

        /// A claim is a connection's: a gone claimant is neither probed nor
        /// counted. Our probe of it, not yet judged, gets no verdict, and
        /// our own repair is reconsidered at the duty's own time, at once
        /// if that has passed (seacast.md 4.6 `claims_close`).
        fn claimantClosed(self: *Self, group: GroupId, record: *Group, now: Timestamp) void {
            record.probed = null;
            if (record.deferred != true or record.probe_ok != null) return;
            record.probe_ok = .none;
            if (record.probe) |index| _ = self.probe_asks.remove(.init(group, index));
            self.armRecord(group, record, @max(now, record.duty_at orelse now), now) catch {};
        }

        /// Runs the pass while `budget` lasts. A table of a few thousand
        /// entries at most that is not a map is seen whole in one step.
        fn reclaim(self: *Self, budget: *u32, now: Timestamp) void {
            const pass = &self.reclaim_pass;
            const bound = step_count + 1;
            for (0..bound) |_| {
                if (!pass.active or budget.* == 0) return;
                assert(pass.step < step_count);
                if (!self.reclaimStep(pass.step, budget, now)) return;
                pass.step += 1;
                if (pass.step < step_count) continue;
                pass.step = 0;
                pass.lap += 1;
                self.finishLap();
            }
        }

        fn finishLap(self: *Self) void {
            const pass = &self.reclaim_pass;
            if (self.closing_count > 0) {
                for (self.closing) |*clean_lap| {
                    if (clean_lap.* == 0 or clean_lap.* > pass.lap) continue;
                    clean_lap.* = 0;
                    self.closing_count -= 1;
                }
            }
            pass.active = self.closing_count > 0 or !self.expiring.isEmpty() or
                !self.sends.cancelled.isEmpty() or !self.leaving.isEmpty();
        }

        const queue_methods = queue.Methods(Self);
        pub const enqueue = queue_methods.enqueue;
        pub const ownChunk = queue_methods.ownChunk;
        pub const armPromise = queue_methods.armPromise;
        pub const promiseAsks = queue_methods.promiseAsks;
        pub const filterEntry = queue_methods.filterEntry;
        pub const nextToSend = queue_methods.nextToSend;
        pub const chooseNormalIndex = queue_methods.chooseNormalIndex;
        pub const withOwed = queue_methods.withOwed;

        const relations_methods = relations.Methods(Self);
        pub const onJoin = relations_methods.onJoin;
        pub const interestOfPeer = relations_methods.interestOfPeer;
        pub const wantsFromMe = relations_methods.wantsFromMe;
        pub const maintainRelations = relations_methods.maintainRelations;
        pub const maintainRelation = relations_methods.maintainRelation;
        pub const keepsRelations = relations_methods.keepsRelations;
        pub const knownRelation = relations_methods.knownRelation;
        pub const relationRoom = relations_methods.relationRoom;
        pub const linkCovers = relations_methods.linkCovers;
        pub const onGraft = relations_methods.onGraft;
        pub const onPrune = relations_methods.onPrune;
        pub const relationAdded = relations_methods.relationAdded;
        pub const relationRemoved = relations_methods.relationRemoved;
        pub const onRelationJoin = relations_methods.onRelationJoin;
        pub const linkDeficits = relations_methods.linkDeficits;
        pub const links = relations_methods.links;
        pub const inPushers = relations_methods.inPushers;
        pub const outPushees = relations_methods.outPushees;
        pub const setWord = relations_methods.setWord;
        pub const peersOf = relations_methods.peersOf;
        pub const countOf = relations_methods.countOf;
        pub const inSet = relations_methods.inSet;
        pub const isLinked = relations_methods.isLinked;
        pub const isRelated = relations_methods.isRelated;

        const groups_methods = groups_mod.Methods(Self);
        pub const onChunk = groups_methods.onChunk;
        pub const onChunkHead = groups_methods.onChunkHead;
        pub const onValidated = groups_methods.onValidated;
        pub const fill = groups_methods.fill;
        pub const deferChunk = groups_methods.deferChunk;
        pub const tie = groups_methods.tie;
        pub const tiedToRoot = groups_methods.tiedToRoot;
        pub const onGroupsAuthenticated = groups_methods.onGroupsAuthenticated;
        pub const dropTie = groups_methods.dropTie;
        pub const checkCompletion = groups_methods.checkCompletion;
        pub const interestSatisfied = groups_methods.interestSatisfied;
        pub const arm = groups_methods.arm;
        pub const armRecord = groups_methods.armRecord;
        pub const decodeInputs = groups_methods.decodeInputs;
        pub const startDecode = groups_methods.startDecode;
        pub const onDecoded = groups_methods.onDecoded;
        pub const dropGroup = groups_methods.dropGroup;
        pub const endGroup = groups_methods.endGroup;
        pub const expireGroups = groups_methods.expireGroups;

        const push_methods = push.Methods(Self);
        pub const suppressionScope = push_methods.suppressionScope;
        pub const sendHave = push_methods.sendHave;
        pub const holdingOf = push_methods.holdingOf;
        pub const haveBits = push_methods.haveBits;
        pub const forward = push_methods.forward;
        pub const choosePush = push_methods.choosePush;
        pub const holdingReleases = push_methods.holdingReleases;
        pub const guardFails = push_methods.guardFails;
        pub const notePush = push_methods.notePush;
        pub const announce = push_methods.announce;
        pub const announceExtra = push_methods.announceExtra;
        pub const unpush = push_methods.unpush;
        pub const sourcePool = push_methods.sourcePool;
        pub const sourceSet = push_methods.sourceSet;
        pub const owe = push_methods.owe;
        pub const publish = push_methods.publish;
        pub const originWritten = push_methods.originWritten;
        pub const originAcked = push_methods.originAcked;
        pub const projected = push_methods.projected;

        const pull_methods = pull.Methods(Self);
        pub const onOffer = pull_methods.onOffer;
        pub const onWant = pull_methods.onWant;
        pub const serveStanding = pull_methods.serveStanding;
        pub const serveWaitingProbe = pull_methods.serveWaitingProbe;
        pub const mayBeAsked = pull_methods.mayBeAsked;
        pub const mayAsk = pull_methods.mayAsk;
        pub const setLinkSlow = pull_methods.setLinkSlow;
        pub const linkSlow = pull_methods.linkSlow;
        pub const retryOffer = pull_methods.retryOffer;
        pub const outstanding = pull_methods.outstanding;
        pub const addOffer = pull_methods.addOffer;
        pub const dropOffer = pull_methods.dropOffer;
        pub const dropOffers = pull_methods.dropOffers;
        pub const ledger = pull_methods.ledger;
        pub const promiseDue = pull_methods.promiseDue;
        pub const parked = pull_methods.parked;
        pub const lastResort = pull_methods.lastResort;
        pub const askParked = pull_methods.askParked;
        pub const closePromises = pull_methods.closePromises;
        pub const dropBeyond = pull_methods.dropBeyond;
        pub const dropWantsBeyond = pull_methods.dropWantsBeyond;

        const repair_methods = repair.Methods(Self);
        pub const onHolding = repair_methods.onHolding;
        pub const probeAnswer = repair_methods.probeAnswer;
        pub const settleProbe = repair_methods.settleProbe;
        pub const probeWaits = repair_methods.probeWaits;
        pub const knownInScope = repair_methods.knownInScope;
        pub const knownAcross = repair_methods.knownAcross;
        pub const owedMissing = repair_methods.owedMissing;
        pub const repairVerdict = repair_methods.repairVerdict;
        pub const askCustodian = repair_methods.askCustodian;
        pub const reconsider = repair_methods.reconsider;
        pub const noteClaim = repair_methods.noteClaim;
        pub const deferOnClaim = repair_methods.deferOnClaim;
        pub const pushRebuilt = repair_methods.pushRebuilt;
        pub const sample = repair_methods.sample;
        pub const resample = repair_methods.resample;

        const gossip_methods = gossip.Methods(Self);
        pub const onHeartbeat = gossip_methods.onHeartbeat;
        pub const runUpkeep = gossip_methods.runUpkeep;
        pub const onPaceTick = gossip_methods.onPaceTick;
        pub const sendGossip = gossip_methods.sendGossip;
        pub const expireHeartbeatTtls = gossip_methods.expireHeartbeatTtls;
    };
}

test {
    _ = @import("node_test.zig");
}
