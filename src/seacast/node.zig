//! The SEACAST node: a sans-io state machine (seacast.md, seacast-lite.md).
//!
//! Every table is allocated in `init` and nothing allocates after it. The
//! host passes the time into every call, drains the output queues
//! (`popDecodeJob`, `popUnverified`, `popCancelled`, `popDelivery`, `popPenalty`,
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
//!
//! The pass ends, whatever peers do meanwhile. Every table it clears is
//! walked by a place that only goes forward over slots that do not move
//! (`PreallocMap.sweep`, `SweptVec`, `DequeSweep`, `GossipHistory.sweep`),
//! so a lap costs no more than `reclaimLapCost` units; and `advance` keeps
//! a part of every call's budget for it that no timer takes.
//!
//! What a peer has a table hold is charged to its node's account before it
//! is kept (rule R10; `state.Accounts`): `addStanding`, `listOffer`,
//! `reserveAsk`, `admitDeferred` and the like are the only way into those
//! tables.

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
const Accounts = state.Accounts;
const AskPeers = state.AskPeers;
const Charge = state.Charge;
const GossipBatch = state.GossipBatch;
const GossipHistory = state.GossipHistory;
const Group = state.Group;
const Groups = state.Groups;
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
const DecodeToken = types.DecodeToken;
const NodeConfig = types.NodeConfig;
const NodeId = types.NodeId;
const PeerId = types.PeerId;
const PenaltyReason = types.PenaltyReason;
const TimerEvent = types.TimerEvent;
const Timestamp = types.Timestamp;
const TypeId = types.TypeId;

/// A paced gossip send: the peer, the upkeep pass whose gossip it is told
/// (`Node.gossip_batches`), and when it was queued.
pub const PacedGossip = struct {
    peer: GenerationPeerId,
    beat: u32,
    at: Timestamp,
};

/// The gossip of the latest passes of the upkeep, a batch a pass. Three: a
/// send is dropped a heartbeat after it was queued, and the third pass
/// after its own begins no sooner.
pub const gossip_batch_count: usize = 3;

pub const Reservation = state.Reservation;

/// Where a chunk whose verdict is awaited is: in the line for the host, or
/// with it.
pub const JobState = enum { free, queued, void, out, cancelling, cancelled };

/// No job: the end of the line of cancelled jobs.
pub const no_job: u32 = std.math.maxInt(u32);

/// Stale jobs one `popUnverified` disposes of before it answers.
pub const pop_unverified_bound: usize = 32;

/// A sample held back by `SAMPLE_OUTSTANDING` (`held_samples`).
pub const HeldSample = struct {
    scope: GroupId,
    group: GroupId,
    index: u32,
};

pub const Announcers = InlineVec(PeerId, max_inline_offers);
pub const SampleIndices = InlineVec(u32, max_bitmap_bits);
pub const ConnectError = error{ PeerClosing, PeerRetired };

/// The capacity of each table that is made with nothing but a capacity.
const Sizes = struct {
    peers: usize,
    kept_parks: usize,
    push_out: usize,
    push_in: usize,
    linked: usize,
    grafted_in: usize,
    grafted_out: usize,
    backoff: usize,
    joins_pending: usize,
    joins_announcing: usize,
    joins_unserved: usize,
    chunks: usize,
    known_id: usize,
    stored: usize,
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
    reserved: usize,
    promises: usize,
    asked_parked: usize,
    last_resort_armed: usize,
    retry_armed: usize,
    sample_armed: usize,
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
    rejected_ids: usize,
    provisional: usize,
    ready_groups: usize,
    busy: usize,
    authing: usize,
    pending: usize,
    unverified: usize,
    verify_jobs: usize,
    verify_free: usize,
    verifying: usize,
    tied: usize,
    tied_of: usize,
    installs: usize,
    named: usize,
    wanted_groups: usize,
    pace_queue: usize,
    peer_scratch: usize,
    shuffle_scratch: usize,
    push_scratch: usize,
    plan_scratch: usize,
    rebuilt_scratch: usize,
    relation_scratch: usize,
    asks_scratch: usize,
    candidates_scratch: usize,
    answers_scratch: usize,
    credits_scratch: usize,
    index_scratch: usize,
    pool_scratch: usize,
    lack_scratch: usize,
    axis_scratch: usize,
    gossip_batches: usize,
    decode_in_scratch: usize,
    decode_jobs: usize,
    decode_out: usize,
    leases: usize,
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
            .kept_parks = cap.max_kept_parks,
            .push_out = cap.max_relation_keys,
            .push_in = cap.max_relation_keys,
            .linked = cap.max_types,
            .grafted_in = cap.max_relation_keys,
            .grafted_out = cap.max_relation_keys,
            .backoff = cap.max_relation_keys,
            .joins_pending = cap.max_relation_keys,
            .joins_announcing = cap.max_relation_keys,
            .joins_unserved = cap.max_relation_keys,
            .chunks = cap.max_stored_chunks,
            .known_id = cap.max_stored_chunks,
            .stored = cap.max_stored_chunks,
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
            .reserved = cap.max_asks,
            .promises = cap.max_ask_peers,
            .asked_parked = cap.max_asks,
            .last_resort_armed = cap.max_asks,
            .retry_armed = cap.max_asks,
            .sample_armed = cap.max_asks,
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
            .rejected_ids = @max(1, cap.max_seen_ids / 8),
            .provisional = cap.max_unverified_chunks,
            .ready_groups = cap.max_groups,
            .busy = groups2,
            .authing = groups2,
            .pending = cap.max_deferred_chunks,
            .unverified = cap.max_unverified_chunks,
            .verify_jobs = cap.max_unverified_chunks,
            .verify_free = cap.max_unverified_chunks,
            .verifying = cap.max_unverified_chunks,
            .tied = cap.max_deferred_chunks,
            .tied_of = cap.max_deferred_chunks,
            .installs = cap.max_groups,
            .named = named,
            .wanted_groups = named,
            .pace_queue = try mul(cap.max_peers, 4),
            .peer_scratch = cap.max_peers,
            .shuffle_scratch = cap.max_peers,
            .push_scratch = cap.max_peers,
            .plan_scratch = max_bitmap_bits,
            .rebuilt_scratch = max_bitmap_bits * collections.max_projected,
            .relation_scratch = cap.max_relation_keys / 64 + 1,
            .asks_scratch = max_bitmap_bits,
            .candidates_scratch = max_bitmap_bits,
            .answers_scratch = max_bitmap_bits,
            .credits_scratch = max_bitmap_bits,
            .index_scratch = max_bitmap_bits,
            .pool_scratch = max_bitmap_bits,
            .lack_scratch = max_bitmap_bits,
            .axis_scratch = max_bitmap_bits,
            .gossip_batches = gossip_batch_count,
            .decode_in_scratch = max_bitmap_bits,
            .decode_jobs = cap.max_decode_jobs orelse cap.max_groups,
            .decode_out = cap.max_groups,
            .leases = cap.max_stored_chunks,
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
            try mul(cap.max_groups, 4),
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
    batch_cursor: usize = 0,
    gossip_cursor: GossipHistory.Cursor = .{},
    unverified: collections.DequeSweep = .{},
    held_samples: collections.DequeSweep = .{},
    /// The next place of `verify_jobs` the pass looks at for a job the
    /// host has that is to be cancelled.
    jobs_cursor: u32 = 0,
    /// A job the host has may have ceased to be awaited since the pass
    /// last began to look at them: it looks again, in this lap or the
    /// next.
    jobs_dirty: bool = false,
    /// Budget put by for a step that is done whole or not at all.
    credit: u32 = 0,

    /// Pays `cost` for such a step out of `credit` and `budget`. `false`:
    /// not yet, and the budget is put by.
    fn afford(self: *Reclaim, budget: *u32, cost: u32) bool {
        const have = self.credit +| budget.*;
        if (have < cost) {
            self.credit = have;
            budget.* = 0;
            return false;
        }
        const from_credit = @min(self.credit, cost);
        budget.* -= cost - from_credit;
        self.credit = 0;
        return true;
    }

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
        /// The open peers with a type they took their JOIN back for whose
        /// relations are still being cleared (`Peer.leaving`).
        leaving_count: usize = 0,
        /// What each node holds of the tables its connections fill, and
        /// the ledgers of the buffers kept for it (rule R10).
        accounts: Accounts,
        /// The parks, by node and not by connection: one outlives the
        /// connection it was made on (seacast-lite.md 8.1), and connecting
        /// again does not lift it.
        /// One record a node and group, of how the node did with the
        /// group's asks: asked, while an ask written to it is unanswered;
        /// proven, by a chunk of its that passed; parked, its promise
        /// having run out. The first two order the announcers of an ask
        /// (`pickAnnouncer`); only the last is a park.
        kept_parks: PreallocMap(struct { NodeId, GroupId }, state.Provider),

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
        /// The peers a pass could not offer all it had to, by relation,
        /// until their writers have room again (`announceJoins`).
        joins_unserved: PeerSets(RelationSet),

        groups: Groups,
        chunks: PreallocMap(GroupIndex, Chunk),
        known_id: PreallocMap(GroupIndex, ChunkId),
        /// The one buffer kept of each chunk stored, by its id, and the
        /// places of `chunks` that hold it: every place of an id holds this
        /// handle and no other, and it is given back when the last place
        /// goes (`dropStored`).
        stored: PreallocMap(ChunkId, Stored),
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
        /// at. Charged: `noteUnwanted`.
        unwanted: PreallocMap(struct { PeerId, ChunkId }, u32),
        /// Charged: `addStanding`, `removeStanding`.
        standing: PeerSets(GroupIndex),
        /// The ids answered in the frame `onWant` handles, with each
        /// answer's position: an id is answered once a frame (4.5).
        frame_ids: PreallocMap(ChunkId, usize),
        /// Peers whose standing request for a chunk was routed (seacast.md
        /// 4.5 `routed_standing`). Charged: `addRoutedStanding`,
        /// `removeRoutedStanding`.
        routed_standing: PeerSets(GroupIndex),
        /// The peers that claim each group whole (`claims`).
        claims: PeerSets(GroupId),

        /// Charged: `listOffer`, `unlistOffer`, `dropOfferList`.
        offers: PreallocMap(Ask, Announcers),
        tried: AskPeers(Timestamp, .tried),
        /// Charged: `reserveAsk`, `releaseAsk`.
        reserved: PreallocMap(Ask, Reservation),
        /// The bytes kept free for the answers of `reserved`.
        reserved_bytes: usize = 0,
        /// The timer of each open promise.
        promises: AskPeers(Token, .promises),
        asked_parked: PeerSets(GroupIndex),
        /// The one timer of each ask's last resort, and of its retry.
        last_resort_armed: PreallocMap(Ask, Token),
        retry_armed: PreallocMap(Ask, Token),
        /// The one timer of each sample's wait on the peer asked.
        sample_armed: PreallocMap(Ask, repair.SampleWait),
        /// A chunk's proof was left to the host (`popUnverified`): asks
        /// are then held to what their answers have room to wait in
        /// (`mayAsk`).
        proofs_async: bool = false,
        /// A second-phase sample ended outside `resample`: the samples of
        /// its scope held back are asked by `advance`.
        samples_wake: bool = false,
        /// The pass of `wakeSamples` over the samples held back, and
        /// whether it has still to give up the places it left vacant at
        /// the head of the line.
        samples_pass: collections.DequeSweep = .{},
        samples_trim: bool = false,
        held_vacant: usize = 0,
        /// Standing requests an arriving chunk left unanswered: counted up
        /// with each, and the count the pass of `advance` that answers
        /// them began at and ended at.
        standing_due: u64 = 0,
        standing_lap: ?u64 = null,
        standing_done: u64 = 0,
        /// Where the pass is: the standing requests, then the probes.
        standing_phase: u8 = 0,
        joins_pass: bool = false,
        joins_retry: bool = false,
        joins_moving: bool = false,
        /// A peer's entry in a table of the join announcements was
        /// refused (`Peer.joins_dirty`), and the heartbeat has had the
        /// relations looked through for such peers.
        joins_dirty: bool = false,
        joins_rescan: bool = false,
        joins_scanning: bool = false,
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
        /// `probe_waiting`). By chunk, and by asker and group. Charged:
        /// `addProbeWaiting`, `takeProbeWaiting`.
        probe_waiting: PeerSets(GroupIndex),
        probe_waiting_of: PreallocMap(PairKey, u32),
        /// As a claimant: answers to probes until they are written
        /// (seacast.md 4.6 `probe_answers`). Charged: `addProbeAnswer`,
        /// `takeProbeAnswer`.
        probe_answers: PreallocMap(queue.SentKey, GroupToken),
        /// The peers asked for a sample, by the sample's scope, one each,
        /// until the time kept (seacast.md 4.10 `sampled_from`).
        sampled_from: PreallocMap(struct { GroupId, PeerId }, Timestamp),
        /// Second-phase sample asks waiting, by scope.
        samples_in_flight: PreallocMap(GroupId, usize),
        /// Pushed and popped only; null where the reclaim pass struck out
        /// a sample of an ended group.
        held_samples: PreallocDeque(?HeldSample),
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
        /// The ids of chunks whose proof failed, each against its own
        /// group, which the domain told of, with the record it was kept
        /// under and until when: it goes with that record, or at that
        /// time. Apart from `seen_ids`: what a peer has rejected takes no
        /// room of what was accepted.
        rejected_ids: PreallocMap(ChunkId, groups_mod.Rejected),
        /// The groups the domain told of whose first chunk is with the
        /// host for its proof: none has an open place before a chunk of
        /// it passes (rule R10). Charged: `groups.zig` `openProvisional`,
        /// `dropProvisional`.
        provisional: PreallocMap(GroupId, groups_mod.Provisional),
        /// The groups at `K` whose decode had no room, taken up by
        /// `advance` when there is (`retryReady`).
        ready_groups: PreallocSet(GroupId),
        /// The groups with work an arrival left for `advance`
        /// (`Group.tell_next`, `Group.beyond_next`).
        busy: PreallocSet(GroupId),
        /// The groups the domain can tell of since `onGroupsAuthenticated`
        /// and the authorities installed since `onAuthorityInstalled`
        /// whose chunks and ties are still being taken up.
        authing: PreallocMap(groups_mod.Waited, groups_mod.Authing),
        auth_pass: groups_mod.AuthPass = .{},
        /// What the host handed over that had no room when it came
        /// (`onAuthorityInstalled`, `onGroupsAuthenticated`, `endGroup`):
        /// taken up by `advance`, in the order it came.
        installs: PreallocDeque(groups_mod.Install),
        /// Such a call was refused, this line being full, and `advance`
        /// has not said since that it has room (`host.Advance.refused`).
        install_refused: bool = false,
        /// A group whose asks were due found no place to wait in and has
        /// no record to say so: the heartbeat looks the offers through
        /// for such groups (`holdGroup`).
        held_lost: bool = false,
        /// Chunks waiting for the domain's word on their group, by id.
        /// Charged: `admitDeferred`, `takeDeferred`.
        pending: PreallocMap(ChunkId, Deferred),
        /// Chunks that passed the inline checks, for the host to verify:
        /// the line of the jobs not yet handed out, null where the reclaim
        /// pass disposed of one; a place a job, queued or with the host,
        /// with the places free; and the job of each id. Charged:
        /// `admitUnverified`, `freeJob`.
        unverified: PreallocDeque(?u32),
        verify_jobs: PreallocVec(VerifyJob),
        verify_free: PreallocVec(u32),
        verifying: PreallocMap(ChunkId, u32),
        /// The number of the next job handed out: none has it twice.
        next_job: u64 = 1,
        /// The jobs the host has that it is to stop, not yet told
        /// (`popCancelled`): the first proof's by its place, the decode's
        /// by its place in `decode_out` (`VerifyJob.next`, `Lease.next`).
        verify_cancels: u32 = no_job,
        decode_cancels: u32 = no_job,
        /// The jobs cancelled whose end the host has not said yet, told
        /// of or not: each holds its place, its buffers and its node's
        /// charge until then (`cancelsOutstanding`).
        cancels_out: u32 = 0,
        /// What tells this node's tokens from another node's
        /// (`NodeConfig.instance`).
        instance: u64,
        /// The ties, each by what its copies wait for, charged to the
        /// sender's node (`groups.zig` `tie`, `endTie`); and by sender
        /// and group, the places of its ties.
        tied: PreallocMap(groups_mod.TieKey, groups_mod.Tie),
        tied_of: PreallocMap(PairKey, groups_mod.PairTies),
        /// Groups without a header that a peer has named in HAVEs and
        /// offers, with the heartbeat each lapses at.
        named: PreallocMap(PairKey, u32),
        /// Unknown groups a peer has named in WANTs, with the time each
        /// place ends (seacast.md 4.5 `admitted_group`).
        wanted_groups: PreallocMap(PairKey, Timestamp),

        gossip_history: GossipHistory,
        /// The gossip of the pass `beat`, at `beat % gossip_batch_count`,
        /// and the pass each was taken for.
        gossip_batches: PreallocVec(GossipBatch),
        gossip_beats: [gossip_batch_count]u32 = @splat(0),
        pace_queue: PreallocDeque(PacedGossip),
        pace_timer: ?Token = null,
        upkeep: gossip.Upkeep = .{},

        /// Scratch for a set of peers that is ordered or sampled.
        peer_scratch: PreallocVec(PeerId),
        shuffle_scratch: PreallocVec(PeerId),
        /// The mark of the pass in progress over peers (`Peer.mark`).
        mark: u64 = 0,
        push_scratch: PreallocVec(PushCand),
        /// Scratch for the pushes `publish` plans, an entry an index.
        plan_scratch: PreallocVec(push.Planned),
        /// Scratch for what the chunks a decode rebuilt fill.
        rebuilt_scratch: PreallocVec(repair.Rebuilt),
        /// Scratch for a bit a known relation of one type (`relationRoom`).
        relation_scratch: PreallocVec(u64),
        /// Scratch for what a call makes an index a group of: the asks of
        /// an offer and those it may send, the answers to a frame's WANTs,
        /// a repair's indices, and the places a decode fills. Each is read
        /// before the call that filled it is made again.
        asks_scratch: PreallocVec(Ask),
        candidates_scratch: PreallocVec(Ask),
        answers_scratch: PreallocVec(GroupIndex),
        /// What each answer of `answers_scratch` was counted for.
        credits_scratch: PreallocVec(message.ServeCredit),
        index_scratch: PreallocVec(u32),
        pool_scratch: PreallocVec(u32),
        lack_scratch: PreallocVec(repair.IndexPair),
        axis_scratch: PreallocVec(groups_mod.Axis),
        decode_in_scratch: PreallocVec(Chunk),

        decode_jobs: PreallocDeque(DecodeToken),
        /// The decodes the host has, by the number of the handing out, and
        /// the buffers leased to each: by number and place in the job's
        /// chunks, the slot of `stored` that holds the buffer
        /// (`Stored.leases`).
        decode_out: PreallocMap(u64, Lease),
        leases: PreallocMap(struct { u64, u32 }, u32),
        deliveries: PreallocDeque(Rebuilt),
        penalties: PreallocDeque(host.Penalty),
        penalties_dropped: u64 = 0,
        /// Holdings written without the claim of the whole group they
        /// were queued with, its record having had no room.
        claims_unsent: u64 = 0,
        unreachables: PreallocDeque(host.Unreachable),
        evidence: PreallocDeque(Evidence),
        /// Buffers the node kept and holds no more, for the host to take
        /// back, and the count of those it is answerable for.
        releases: PreallocDeque(Buffer),
        buffers_kept: usize = 0,

        /// Where `drainBuffer` is, once the host has begun to take the
        /// node's buffers back: no other call is made then.
        drain: ?Drain = null,

        reclaim_pass: Reclaim = .{},
        /// The calls of `advance`: whose turn an odd unit of budget is.
        advances: u64 = 0,
        /// Whose turn the next unit of a small budget is (`Turn`), and
        /// which of the arrivals' work `runPrompt` takes up first.
        turn: u8 = 0,
        prompt_turn: u8 = 0,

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
        pub const UnverifiedPop = host.UnverifiedPop(Buffer);
        pub const Evidence = message.Evidence(Buffer);
        /// The one buffer of a stored chunk and the places that hold it.
        /// `leases`: the decodes the host has that were given the buffer;
        /// it is kept while one is out, though no place holds it.
        /// `audit`: scratch of `auditBuffers`.
        pub const Stored = struct {
            frame: Buffer,
            places: u32,
            leases: u32 = 0,
            audit: u32 = 0,
        };
        /// An object rebuilt that waits for `popDelivery`, with the record
        /// it was rebuilt under.
        pub const Rebuilt = struct {
            token: GroupToken,
            object: Buffer,
        };
        /// A decode the host has: the record it was handed out for and
        /// the number of buffers leased with it.
        /// `state`: `out`, awaited; `cancelling`, to be stopped, the host
        /// not yet told; `cancelled`, the host told and its word awaited
        /// (`onCancelled`).
        pub const Lease = struct {
            token: GroupToken,
            count: u32,
            state: JobState = .out,
            next: u32 = no_job,
            prev: u32 = no_job,
        };
        const Drain = struct {
            stored: usize = 0,
            pending: usize = 0,
            jobs: usize = 0,
        };
        /// A chunk whose verdict is awaited, with what is reserved for it.
        pub const VerifyJob = struct {
            state: JobState = .free,
            generation: u64 = 0,
            peer: GenerationPeerId = .init(0, 0),
            token: GroupToken = .{ .group = .{}, .generation = 0 },
            account: u32 = 0,
            bytes: usize = 0,
            /// A probed claimant whose copy came while this one is being
            /// verified: it answers the probe at the verdict.
            claimant: ?GenerationPeerId = null,
            /// The next of the jobs to cancel, and the one before
            /// (`verify_cancels`).
            next: u32 = no_job,
            prev: u32 = no_job,
            /// The asks whose index the chunk keeps while it is verified,
            /// a place of `reserved` for each place the chunk fills
            /// (`pull.zig` `holdVerifying`).
            asks: [collections.max_projected]u32 = @splat(no_job),
            chunk: Chunk = undefined,
        };
        /// A chunk waiting for the domain's word, with when it is dropped,
        /// the connection it came from and the account it is charged to.
        pub const Deferred = struct {
            until: Timestamp,
            /// What the chunk's type said this copy waits for.
            authority: ?types.Authority,
            peer: GenerationPeerId,
            account: u32,
            chunk: Chunk,
        };

        /// The node's own timers, each in a reserved slot: the heartbeat's
        /// and the gossip pace's.
        const reserved_timers: usize = 2;

        /// `config.hash_seed` is the host's secret, and `config.instance`
        /// tells this node from every other the host makes: neither is
        /// zero, and neither has a default.
        pub fn init(allocator: Allocator, config: NodeConfig) Allocator.Error!Self {
            var self: Self = undefined;
            try self.initInPlace(allocator, &config);
            return self;
        }

        /// `init` of a node where it is. Apart from `init`, so that no
        /// failure's path carries a copy of the node.
        fn initInPlace(self: *Self, allocator: Allocator, config_in: *const NodeConfig) Allocator.Error!void {
            @setEvalBranchQuota(100_000);
            const config = config_in.*;
            assert(config.hash_seed != 0);
            assert(config.instance != 0);
            assert(config.writer_steps > 0);
            const cap = &config.capacities;
            const sizes = try Sizes.of(&config);
            const seed = config.hash_seed;
            self.config = config;
            self.clock = 0;
            self.rng = .init(config.seed);
            self.heartbeat_timer = null;
            self.closing_count = 0;
            self.leaving_count = 0;
            self.pace_timer = null;
            self.upkeep = .{};
            self.gossip_beats = @splat(0);
            self.mark = 0;
            self.penalties_dropped = 0;
            self.claims_unsent = 0;
            self.buffers_kept = 0;
            self.next_job = 1;
            self.verify_cancels = no_job;
            self.decode_cancels = no_job;
            self.cancels_out = 0;
            self.instance = tableSeed(config.hash_seed, 0x3000) +% config.instance;
            self.drain = null;
            self.auth_pass = .{};
            self.install_refused = false;
            self.held_lost = false;
            self.proofs_async = false;
            self.reserved_bytes = 0;
            self.samples_wake = false;
            self.samples_pass = .{};
            self.samples_trim = false;
            self.held_vacant = 0;
            self.standing_due = 0;
            self.standing_lap = null;
            self.standing_done = 0;
            self.standing_phase = 0;
            self.joins_pass = false;
            self.joins_retry = false;
            self.joins_moving = false;
            self.joins_dirty = false;
            self.joins_rescan = false;
            self.joins_scanning = false;
            self.reclaim_pass = .{};
            self.advances = 0;
            self.turn = 0;
            self.prompt_turn = 0;

            var made: usize = 0;
            errdefer {
                inline for (table_names, 0..) |name, i| {
                    if (i < made) @field(self, name).deinit(allocator);
                }
            }
            inline for (table_names, 0..) |name, i| {
                const size = @field(sizes, name);
                try @call(.never_inline, makeTable, .{ self, name, allocator, size, &config, tableSeed(seed, i) });
                made += 1;
            }

            for (self.gossip_batches.buf) |*batch| batch.* = .{};
            self.gossip_batches.len = gossip_batch_count;
            for (self.verify_jobs.buf, 0..) |*job, i| {
                job.* = .{};
                self.verify_free.push(@intCast(self.verify_jobs.buf.len - 1 - i)) catch unreachable;
            }
            self.verify_jobs.len = self.verify_jobs.buf.len;

            self.timers = try queue.TimerTable.init(allocator, try Sizes.timers(&config), reserved_timers);
            errdefer self.timers.deinit(allocator);
            self.sends = try SendQueues.init(allocator, &config);
            errdefer self.sends.deinit(allocator);
            // A group that may end has room for its cancellation: both are
            // cleared in one lap (`retireGroup`).
            assert(self.sends.cancelled.capacity() >= self.expiring.capacity());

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
            self.groups.reserve = cap.minGroupsPerType();
            self.gossip_history = try GossipHistory.init(allocator, 6, 3, cap.max_groups);
            errdefer self.gossip_history.deinit(allocator);
            const accounts = std.math.mul(usize, cap.max_peers, 4) catch return error.OutOfMemory;
            self.accounts = try Accounts.init(
                allocator,
                accounts,
                cap.max_peers,
                tableSeed(seed, 0x2002),
                accountLimits(&config),
            );
            errdefer self.accounts.deinit(allocator);
            const pair_groups = @min(cap.max_pairs, cap.max_groups +| sizes.named);
            self.pairs = try Pairs.init(
                allocator,
                cap.max_pairs,
                cap.max_wide_pairs,
                pair_groups,
                &self.accounts,
                tableSeed(seed, 0x2001),
            );
        }

        /// One table, made where it is: a call of its own, so that `init`
        /// keeps no copy of it.
        fn makeTable(
            self: *Self,
            comptime name: []const u8,
            allocator: Allocator,
            size: usize,
            config: *const NodeConfig,
            seed: u64,
        ) Allocator.Error!void {
            @field(self, name) = try initTable(@FieldType(Self, name), allocator, size, config, seed);
        }

        /// A node's share of each table its connections fill: no more than
        /// `peerShare` of the table, so that it takes `fill_quorum` nodes
        /// to fill one, and no more than the limit the configuration names
        /// for it.
        pub fn accountLimits(config: *const NodeConfig) Accounts.Limits {
            const cap = &config.capacities;
            const Fit = struct {
                fn of(share: usize, named: usize) u32 {
                    return std.math.cast(u32, @min(share, named)) orelse std.math.maxInt(u32);
                }
            };
            const any = std.math.maxInt(usize);
            const asks = Fit.of(cap.peerShare(cap.max_ask_peers), config.max_asks_per_peer);
            var limits: [Charge.count]u32 = undefined;
            const equal = cap.max_seen_ids / @max(1, cap.max_peers);
            limits[@intFromEnum(Charge.unwanted)] = Fit.of(cap.peerShare(cap.max_seen_ids), equal);
            limits[@intFromEnum(Charge.promises)] = asks;
            limits[@intFromEnum(Charge.tried)] = asks;
            limits[@intFromEnum(Charge.standing)] = Fit.of(cap.peerShare(cap.max_asks), any);
            limits[@intFromEnum(Charge.routed_standing)] = Fit.of(cap.peerShare(cap.max_asks), any);
            limits[@intFromEnum(Charge.probe_waiting)] = Fit.of(cap.peerShare(cap.max_groups), any);
            limits[@intFromEnum(Charge.probe_answers)] = Fit.of(cap.peerShare(cap.max_groups), any);
            limits[@intFromEnum(Charge.offers)] = Fit.of(cap.peerShare(cap.max_asks), config.max_listed_per_peer);
            limits[@intFromEnum(Charge.asked)] = Fit.of(cap.peerShare(cap.max_asks), any);
            limits[@intFromEnum(Charge.named)] = Fit.of(config.max_pending_groups, any);
            limits[@intFromEnum(Charge.wanted)] = Fit.of(config.max_pending_groups, any);
            limits[@intFromEnum(Charge.ties)] = Fit.of(config.max_pending_groups, any);
            limits[@intFromEnum(Charge.rejected)] = Fit.of(cap.peerShare(@max(1, cap.max_seen_ids / 8)), any);
            limits[@intFromEnum(Charge.provisional)] =
                Fit.of(cap.peerShare(cap.max_unverified_chunks), cap.max_unverified_per_peer);
            limits[@intFromEnum(Charge.served)] = Fit.of(cap.peerShare(cap.max_seen_ids), any);
            limits[@intFromEnum(Charge.parks)] = Fit.of(cap.peerShare(cap.max_kept_parks), any);
            return .{
                .held = limits,
                .ledgers = .{
                    .{
                        .count = cap.max_deferred_chunks,
                        .bytes = cap.max_deferred_bytes,
                        .count_per_peer = @min(cap.max_deferred_per_peer, cap.peerShare(cap.max_deferred_chunks)),
                        .bytes_per_peer = @min(cap.max_deferred_bytes_per_peer, cap.peerShare(cap.max_deferred_bytes)),
                    },
                    .{
                        .count = cap.max_unverified_chunks,
                        .bytes = cap.max_unverified_bytes,
                        .count_per_peer = @min(cap.max_unverified_per_peer, cap.peerShare(cap.max_unverified_chunks)),
                        .bytes_per_peer = @min(cap.max_unverified_bytes_per_peer, cap.peerShare(cap.max_unverified_bytes)),
                    },
                },
            };
        }

        /// Frees the node's tables. The buffers the node holds are the
        /// host's to free: it takes each back first (`drainBuffer`).
        pub fn deinit(self: *Self, allocator: Allocator) void {
            self.pairs.deinit(allocator);
            self.accounts.deinit(allocator);
            self.gossip_history.deinit(allocator);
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
            assert(self.drain == null);
            self.clock = now;
        }

        /// Starts the node's heartbeat. Once, before `advance`.
        pub fn start(self: *Self, now: Timestamp) void {
            assert(self.heartbeat_timer == null);
            self.tick(now);
            self.heartbeat_timer = self.timers.armReserved(now +| self.config.heartbeat, .heartbeat);
        }

        // Connections and links (seacast.md 1.3, 4.1; seacast-lite.md 8.1)

        /// Whether `peer`'s id may connect: it is not open, and what its
        /// last connection left has been cleared.
        pub fn peerFree(self: *const Self, peer: PeerId) bool {
            assert(peer < self.closing.len);
            return !self.slots.contains(peer) and self.closing[@intCast(peer)] == 0 and !self.slots.retired(peer);
        }

        /// Registers a connected peer and, with `send_joins`, sends our
        /// JOIN for every type. `peer` is below `max_peers`. Returns the
        /// connection's handle: what the host names the connection by in
        /// every call it makes about it from here on, and what the node
        /// names it by in what it hands the host. A handle is good until
        /// `disconnectPeer`: one of a connection that closed since names
        /// nothing, whatever connection has its peer id now, and a call
        /// that bears it changes nothing.
        /// `error.PeerClosing`: the last connection with this id is still
        /// being cleared; the host retries after `advance`, or takes
        /// another id. `error.PeerRetired`: the id has had every connection
        /// its generations tell apart (`PeerSlab.retired`), and the host
        /// takes another. A peer already connected is left as it is, and
        /// its handle given again.
        pub fn connectPeer(
            self: *Self,
            peer: PeerId,
            send_joins: bool,
            now: Timestamp,
            catalog: Catalog,
        ) ConnectError!GenerationPeerId {
            self.tick(now);
            assert(peer < self.closing.len);
            self.assertRelationKeys(catalog);
            if (self.closing[@intCast(peer)] != 0) return error.PeerClosing;
            if (self.slots.contains(peer)) return self.slots.stamp(peer);
            if (self.slots.retired(peer)) return error.PeerRetired;
            const opened = self.slots.open(peer);
            assert(opened);
            const slot = self.slots.getMut(peer).?;
            slot.reset();
            slot.node_id = D.nodeId(catalog, peer);
            self.accounts.open(peer, slot.node_id);
            self.peers.push(peer) catch unreachable;
            self.sends.connect(peer, slot.node_id);
            const handle = self.slots.stamp(peer);
            assert(handle.generation() == self.sends.queue.stamp(peer).generation());
            if (!send_joins) return handle;
            const joined = D.joinedTypes(catalog);
            assert(joined.len <= self.config.capacities.max_types);
            for (joined) |t| {
                // Once a link and type; owed if the queue is full
                // (seacast.md 4.1 `send_join`).
                const join = D.ourJoin(catalog, t).?;
                // With no place for it the JOIN is not sent, and the type
                // not linked.
                _ = slot.join_sent.put(t, join) catch continue;
                const owed = self.sends.sendRelation(peer, .{ .join = join });
                assert(owed);
                self.relink(peer, t);
            }
            return handle;
        }

        /// Ends the connection `handle` names (seacast-lite.md 8.1). Nothing
        /// more is sent to it or taken from it; what the tables hold of it
        /// goes as `advance` clears them. A handle of a connection that
        /// closed since, whatever connection has its peer id now, changes
        /// nothing.
        pub fn disconnectPeer(self: *Self, handle: GenerationPeerId, now: Timestamp) void {
            self.tick(now);
            const peer = self.slots.resolve(handle) orelse return;
            assert(peer < self.closing.len);
            if (self.slots.contains(peer)) self.refundQueued(peer);
            const slot = self.slots.close(peer) orelse return;
            if (slot.leaving_lap != 0) self.leaving_count -= 1;
            slot.reset();
            const at = std.mem.indexOfScalar(PeerId, self.peers.constSlice(), peer).?;
            _ = self.peers.remove(at);
            self.sends.disconnect(peer);
            // What is charged to the peer's node stays charged until the
            // tables are cleared of it: nothing is refunded here.
            self.accounts.close(peer);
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
            const slot = self.slots.get(peer) orelse return;
            if (slot.leaving[t / 64] & (@as(u64, 1) << @intCast(t % 64)) != 0) return;
            self.relinkNow(peer, t);
        }

        fn relinkNow(self: *Self, peer: PeerId, t: TypeId) void {
            if (self.joinRecv(peer, t) == null or self.joinSent(peer, t) == null) return;
            if (self.sends.joinOwed(peer, t)) return;
            // A row a type the node has joined: `max_types` of them.
            self.linked.insert(t, peer) catch {};
        }

        /// Takes back the JOIN for `t` of the peer `handle` names: on
        /// gossipsub's wires, its unsubscription from the type's last
        /// topic (seacast-bindings.md 0). The link no longer counts for
        /// the type and its relations of
        /// the type end. Our JOIN stands: a later JOIN of the peer's links
        /// the type again, once our GRAFTs and backoffs of the link have
        /// been cleared.
        ///
        /// Nothing is walked here (rule R9): a relation counts only on a
        /// link (`setWord`), so those of the type are gone with the link,
        /// and the reclaim pass takes them out of the tables.
        pub fn onLeave(self: *Self, handle: GenerationPeerId, t: TypeId) void {
            const peer = self.slots.resolve(handle) orelse return;
            const slot = self.slots.getMut(peer).?;
            if (slot.join_recv.remove(t) == null) return;
            _ = self.linked.remove(t, peer);
            slot.leaving[t / 64] |= @as(u64, 1) << @intCast(t % 64);
            if (slot.leaving_lap == 0) self.leaving_count += 1;
            slot.leaving_lap = self.reclaim_pass.doom();
            assert(!self.isLinked(peer, t));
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

        /// `handle`: of the connection whose writer says so. One of a
        /// connection that closed since changes nothing.
        pub fn setWriting(self: *Self, handle: GenerationPeerId, is_writing: bool) void {
            const peer = self.slots.resolve(handle) orelse return;
            self.sends.setWriting(peer, is_writing);
        }

        /// The next connection with something for its writer, by its
        /// handle, for `nextToSend`.
        pub fn nextWritablePeer(self: *Self) ?GenerationPeerId {
            const peer = self.sends.nextWritablePeer() orelse return null;
            assert(self.slots.contains(peer));
            return self.slots.stamp(peer);
        }

        pub fn hasPending(self: *const Self, handle: GenerationPeerId) bool {
            const peer = self.slots.resolve(handle) orelse return false;
            return self.sends.hasPending(peer);
        }

        // Frames (seacast.md 4 `on_frame`)

        /// A frame from the connection `handle` names. One of a connection
        /// that closed since is dropped: nothing of it is kept, its
        /// chunk's buffer among that (`FrameResult.chunk_kept`).
        pub fn onFrame(
            self: *Self,
            handle: GenerationPeerId,
            rpc: *const Rpc,
            now: Timestamp,
            catalog: Catalog,
        ) host.FrameResult {
            return self.onFramePart(handle, rpc, &.{}, true, now, catalog);
        }

        /// `onFrame` for a binding whose frame holds more than an `Rpc`
        /// does, as a gossipsub RPC: the host hands the frame over in
        /// parts, its holdings in the last ones. `before`: what the call
        /// for the frame's part before this one returned, `&.{}` for its
        /// first; it says whether the frame bore an offer, so that it is
        /// counted once (4.3), and what the frame's WANTs probed and asked
        /// so far. `last`: the frame has no part after this one. An ask of
        /// a chunk its asker claimed is held against the asker only then,
        /// and only if no part of the frame probes that chunk: the order
        /// of a frame's parts tells nothing (4.5).
        ///
        /// `rpc.chunk.cached_id` is the binding's, from the frame's bytes,
        /// and begins with the chunk's group (rule R6).
        pub fn onFramePart(
            self: *Self,
            handle: GenerationPeerId,
            rpc: *const Rpc,
            before: *const host.FrameResult,
            last: bool,
            now: Timestamp,
            catalog: Catalog,
        ) host.FrameResult {
            self.tick(now);
            var result: host.FrameResult = .{ .offered = before.offered, .probes = before.probes };
            const peer = self.slots.resolve(handle) orelse return result;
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
                    if (self.accounts.bind(peer)) |account| self.accounts.at(account).ihave_frames +|= 1;
                }
                const offered_asks = self.onOffer(peer, have, now, catalog);
                for (offered_asks) |ask| {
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
            result.probes.more = !last;
            const answers = self.onWant(peer, wants.constSlice(), &result.probes, now, catalog);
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
            self.respond(peer, asks.constSlice(), answers, self.credits_scratch.constSlice());
            if (last) {
                self.settleFrameProbes(peer, &result.probes);
                result.probes = .{};
            }
            return result;
        }

        /// Whether the link to `peer` has joined `t`, a type this node runs:
        /// resolved before anything of the type is asked of the catalog
        /// (rule R8).
        pub fn linkedAndJoined(self: *const Self, peer: PeerId, t: TypeId, catalog: Catalog) bool {
            return D.joined(catalog, t) and self.isLinked(peer, t);
        }

        /// Records that the peer `handle` names does not want the chunk
        /// `id`: an ask of it by id is then not answered (4.5
        /// `unwanted`). For a binding that
        /// carries such ids, as gossipsub's IDONTWANT. Taken only for a
        /// group this node has a record of, and goes with it, or
        /// `have_ttl` heartbeats after it was last said; at most
        /// `max_unwanted_ids` per node and heartbeat, and a node's share of
        /// the table at one time, whatever its connections (rule R10).
        /// Returns whether it was kept.
        pub fn noteUnwanted(self: *Self, handle: GenerationPeerId, id: ChunkId) bool {
            const group = GroupId.ofChunkId(&id);
            if (self.groups.get(&group) == null or self.expired(&group)) return false;
            const peer = self.slots.resolve(handle) orelse return false;
            const account = self.accounts.at(self.accounts.bind(peer) orelse return false);
            if (account.unwanted_now >= self.config.max_unwanted_ids) return false;
            account.unwanted_now += 1;
            const until = self.upkeep.beat +| @max(1, self.config.have_ttl);
            if (self.unwanted.getMut(.{ peer, id })) |lapses| {
                lapses.* = until;
                return false;
            }
            if (!self.unwanted.hasRoom(.{ peer, id })) return false;
            self.accounts.charge(peer, .unwanted) catch return false;
            _ = self.unwanted.put(.{ peer, id }, until) catch unreachable;
            return true;
        }

        /// Sends one combined response per RPC handled (seacast-lite.md 4.1
        /// `respond`). The control goes ahead of the answers. `credits`:
        /// what each answer was counted for, or none; an answer no queue
        /// takes gives its own back (`giveAnswer`).
        pub fn respond(
            self: *Self,
            peer: PeerId,
            asks: []const Want,
            answers: []const GroupIndex,
            credits: []const message.ServeCredit,
        ) void {
            assert(credits.len == 0 or credits.len == answers.len);
            for (asks) |want| _ = self.enqueue(peer, .fromWant(want), false);
            for (answers, 0..) |answer, at| {
                const credit: message.ServeCredit = if (credits.len == 0) .{} else credits[at];
                _ = self.giveAnswer(peer, answer[0], answer[1], credit);
            }
        }

        // Time

        /// When `advance` is next due: at a timer's time, at once while
        /// work an earlier call left waits (`promptDue`), or when a writer
        /// held at its peer's share may borrow (`window_borrow_after`).
        pub fn nextDeadline(self: *const Self) ?Timestamp {
            var next = self.timers.nextDeadline();
            if (self.sends.borrowDue(self.clock)) |at| next = @min(next orelse at, at);
            if (self.promptDue()) next = @min(next orelse self.clock, self.clock);
            return next;
        }

        /// Whether work that a call left for `advance` waits: a group's
        /// peers to tell, requests to answer, a relation's new peers to
        /// tell, the chunks of groups the domain now tells of, a decode
        /// that had no room. `advance` does it in steps, and is due at
        /// once while this holds: none of it waits for the heartbeat.
        pub fn promptDue(self: *const Self) bool {
            if (!self.busy.isEmpty() or self.auth_pass.active or self.samples_wake) return true;
            if (!self.installs.isEmpty()) return true;
            if (self.samples_pass.running or self.samples_trim) return true;
            if (self.joins_pass or !self.joins_pending.isEmpty()) return true;
            if (self.joins_retry or self.joins_moving or self.joins_rescan) return true;
            if (self.standing_done != self.standing_due) return true;
            return !self.ready_groups.isEmpty() and !self.decode_jobs.isFull();
        }

        const prompt_classes: u8 = 6;

        /// The work arrivals left, each kind in its turn: the kind a call
        /// takes up first is the one after the last call's, so that none
        /// with work always at hand keeps a small budget from the rest.
        fn runPrompt(self: *Self, budget: *u32, now: Timestamp, catalog: Catalog) void {
            if (budget.* == 0) return;
            const first = self.prompt_turn;
            assert(first < prompt_classes);
            for (0..prompt_classes) |step| {
                switch ((first + step) % prompt_classes) {
                    0 => self.retryReady(budget, now, catalog),
                    1 => {
                        self.drainInstalls(budget);
                        self.runAuth(budget, now, catalog);
                    },
                    2 => self.runChores(budget, now, catalog),
                    3 => self.announceJoins(budget, catalog),
                    4 => self.runStanding(budget, now, catalog),
                    else => self.wakeSamples(budget, now, catalog),
                }
            }
            if (budget.* == 0) self.prompt_turn = (first + 1) % prompt_classes;
        }

        /// What `advance` shares its budget among.
        const Turn = enum(u2) { timers, prompt, upkeep, reclaim };
        const turn_count: u8 = 4;

        /// A budget below this is shared out a unit at a time, each to
        /// the next in turn of those with work (`shareSmall`).
        pub const small_budget: u32 = 16;

        fn timersDue(self: *const Self, now: Timestamp) bool {
            const next = self.timers.nextDeadline() orelse return false;
            return next <= now;
        }

        fn fireTimers(self: *Self, budget: *u32, due: Timestamp, now: Timestamp, catalog: Catalog, result: *host.Advance) void {
            assert(due <= now);
            while (budget.* > 0) {
                const fired = self.timers.popDue(due) orelse break;
                budget.* -= 1;
                result.fired += 1;
                self.onTimer(fired, now, catalog);
            }
        }

        /// A small budget, a unit at a time to the next in turn of the
        /// timers, the arrivals' work, the upkeep and the reclaim pass
        /// that has work. The turn is kept between calls: with a budget
        /// of one, each of them that has work gets a unit in every four
        /// calls.
        fn shareSmall(self: *Self, due: Timestamp, budget: u32) [turn_count]u32 {
            assert(budget < small_budget and self.turn < turn_count);
            var grants: [turn_count]u32 = @splat(0);
            const runnable: [turn_count]bool = .{
                self.timersDue(due),
                self.promptDue(),
                self.upkeep.active,
                self.reclaim_pass.active,
            };
            if (!(runnable[0] or runnable[1] or runnable[2] or runnable[3])) {
                grants[@intFromEnum(Turn.timers)] = budget;
                return grants;
            }
            for (0..budget) |_| {
                for (0..turn_count) |_| {
                    const at = self.turn;
                    self.turn = (at + 1) % turn_count;
                    if (!runnable[at]) continue;
                    grants[at] += 1;
                    break;
                }
            }
            return grants;
        }

        fn advanceSmall(self: *Self, now: Timestamp, due: Timestamp, budget: u32, catalog: Catalog, result: *host.Advance) void {
            const grants = self.shareSmall(due, budget);
            var left = grants[@intFromEnum(Turn.timers)];
            self.fireTimers(&left, due, now, catalog, result);
            left += grants[@intFromEnum(Turn.prompt)];
            self.runPrompt(&left, now, catalog);
            left += grants[@intFromEnum(Turn.upkeep)];
            self.runUpkeep(&left, now, catalog);
            left += grants[@intFromEnum(Turn.reclaim)];
            self.reclaim(&left, now);
            // What its owner had no use for goes to the timers still due.
            self.fireTimers(&left, due, now, catalog, result);
        }

        /// Fires the timers due at `now`, then runs the heartbeat's upkeep
        /// and clears tables, a unit of `budget` a timer or a table entry
        /// seen.
        ///
        /// While the upkeep, the reclaim pass or the work an arrival left
        /// (`promptDue`) has something to do, a quarter of the budget is
        /// kept from the timers for them. What the timers leave goes to
        /// the arrivals' work first: all of it while no pass runs, half
        /// while one does. The passes share the rest, each half while
        /// both have work. So a pass in progress gets at least a
        /// sixteenth of every budget of `small_budget` or more. A budget
        /// below that is too small to part: its units go, one at a time,
        /// to each in turn of those with work (`shareSmall`), and what
        /// one of them leaves to the next. Every pass keeps its place
        /// between calls, so with any budget, of one too, called again
        /// and again, the node gets through whatever it has to do:
        /// neither timers that are always due nor a peer that keeps the
        /// node's own work coming holds any of it up.
        pub fn advance(self: *Self, now: Timestamp, budget: u32, catalog: Catalog) host.Advance {
            return self.advanceHeld(now, now, budget, catalog);
        }

        /// As `advance`, firing only the timers due at `timers_at`, which is
        /// no later than `now`: the time by which the host had handed over
        /// every frame that had arrived (`seacast.host` "Time"). `due` says
        /// of the timers due at `timers_at` only: one held back is told of
        /// by `nextDeadline`.
        pub fn advanceHeld(self: *Self, now: Timestamp, timers_at: Timestamp, budget: u32, catalog: Catalog) host.Advance {
            assert(timers_at <= now);
            self.tick(now);
            self.advances +%= 1;
            var result: host.Advance = .{};
            if (budget < small_budget) {
                self.advanceSmall(now, timers_at, budget, catalog, &result);
            } else {
                var kept: u32 = 0;
                if (self.reclaim_pass.active or self.upkeep.active or self.promptDue()) kept = budget / 4;
                var left = budget - kept;
                self.fireTimers(&left, timers_at, now, catalog, &result);
                left += kept;
                const passes = self.reclaim_pass.active or self.upkeep.active;
                var for_prompt = if (passes) left / 2 + (left % 2) * @as(u32, @intCast(self.advances % 2)) else left;
                const lent = for_prompt;
                self.runPrompt(&for_prompt, now, catalog);
                left -= lent - for_prompt;
                const odd = if (self.advances % 4 < 2) left % 2 else 0;
                const given = if (self.reclaim_pass.active) left / 2 + odd else left;
                var for_upkeep = given;
                self.runUpkeep(&for_upkeep, now, catalog);
                left -= given - for_upkeep;
                self.reclaim(&left, now);
            }
            result.upkeep = self.upkeep.active;
            result.prompt = self.promptDue();
            result.cancels = self.verify_cancels != no_job or self.decode_cancels != no_job;
            result.installs = !self.installs.isEmpty();
            result.refused = self.install_refused and !self.installs.isFull();
            if (result.refused) self.install_refused = false;
            // A writer may wait on a timer's room, not only on the window's.
            self.sends.wakeFront();
            self.sends.wakeBorrowers(now);
            const next = self.timers.nextDeadline();
            result.due = next != null and next.? <= timers_at;
            result.reclaiming = self.reclaim_pass.active;
            return result;
        }

        /// A timer of a group that has ended does nothing, whether or not
        /// the tables have been cleared of the group yet.
        fn onTimer(self: *Self, fired: queue.TimerTable.Fired, now: Timestamp, catalog: Catalog) void {
            switch (fired.event) {
                .retry_offer => |ask| {
                    const armed = self.retry_armed.get(ask) orelse return;
                    if (!armed.eql(fired.token)) return;
                    _ = self.retry_armed.remove(ask);
                    if (self.expired(&ask.group)) return;
                    self.retryOffer(ask, now, catalog);
                },
                .promise_due => |due| {
                    const peer = self.slots.resolve(due.peer) orelse return;
                    const armed = self.promises.get(due.ask, peer) orelse return;
                    if (!armed.eql(fired.token)) return;
                    if (self.expired(&due.ask.group)) return;
                    self.promiseDue(due.ask, peer, due.due, now, catalog);
                },
                .ask_parked => |ask| {
                    const armed = self.last_resort_armed.get(ask) orelse return;
                    if (!armed.eql(fired.token)) return;
                    _ = self.last_resort_armed.remove(ask);
                    if (self.expired(&ask.group)) return;
                    self.askParked(ask, now, catalog);
                },
                .window_timeout => |sent| {
                    const peer = self.slots.resolve(sent.peer) orelse return;
                    // The bytes are free whatever became of the group. No
                    // holding came in time for a chunk this node
                    // published, which is acknowledged anyway (seacast.md
                    // 4.11 `window_timeout`): under the record it was
                    // written under, and no later one of the group's id.
                    const key: queue.SentKey = .{ peer, sent.group, sent.index };
                    const generation = self.sends.windowTimeout(key, fired.token) orelse return;
                    assert(generation == sent.generation);
                    if (!self.writtenUnder(&sent.group, generation) or sent.index >= max_bitmap_bits) return;
                    if (self.groups.hasBits(&sent.group, .origin)) {
                        self.originAcked(sent.group, &.singleton(sent.index), catalog);
                    }
                },
                .reconsider => |group| {
                    const record = self.groups.getMut(&group) orelse return;
                    const armed = record.reconsider_timer orelse return;
                    if (!armed.eql(fired.token)) return;
                    record.reconsider_timer = null;
                    if (self.expired(&group)) return;
                    self.reconsider(group, now, catalog);
                },
                .retry_group => |group| {
                    const record = self.groups.getMut(&group) orelse return;
                    const armed = record.asks_timer orelse return;
                    if (!armed.eql(fired.token)) return;
                    record.asks_timer = null;
                    if (self.ended(&group)) return;
                    self.retryGroup(group, record);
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
                    self.heartbeat_timer = self.timers.armReserved(now +| self.config.heartbeat, .heartbeat);
                    self.onHeartbeat();
                },
            }
        }

        /// Whether `group` has a record, of `generation`, and has not
        /// ended: what a write tracked under that generation may still
        /// have an effect on.
        pub fn writtenUnder(self: *const Self, group: *const GroupId, generation: u64) bool {
            const record = self.groups.get(group) orelse return false;
            return record.generation == generation and !self.expired(group);
        }

        /// The last time `record`'s group is alive at: the domain's
        /// deadline, or `GROUP_TTL` after its last chunk if that is sooner
        /// (seacast-lite.md 8.1). Null while nothing has stamped the
        /// record. The one reading of a group's end: `ended` and every
        /// timer's cap go by it.
        pub fn expiryOf(self: *const Self, record: *const Group) ?Timestamp {
            const active = record.last_activity orelse record.known_at;
            const idle: ?Timestamp = if (active) |at| at +| self.config.group_ttl else null;
            const end = record.deadline orelse return idle;
            return @min(end, idle orelse end);
        }

        /// `deadline`, or the end of `group`'s life if that is sooner: no
        /// timer outlives what it serves (rule R2). Never before `now`.
        pub fn capAtExpiry(self: *const Self, group: *const GroupId, deadline: Timestamp, now: Timestamp) Timestamp {
            var cap = now +| self.config.group_ttl;
            if (self.groups.get(group)) |record| {
                if (self.expiryOf(record)) |end| cap = @max(end, now);
            }
            return @min(deadline, cap);
        }

        /// Whether a timer asked for at `deadline`, after `now`, would be
        /// cut to `now` by the end of `group`'s life: there is no time
        /// left to wait in, and what would wait is not armed again (rule
        /// R2).
        pub fn noTimeLeft(self: *const Self, group: *const GroupId, deadline: Timestamp, now: Timestamp) bool {
            return deadline > now and self.capAtExpiry(group, deadline, now) <= now;
        }

        fn armOne(
            self: *Self,
            armed: *PreallocMap(Ask, Token),
            ask: Ask,
            deadline: Timestamp,
            event: TimerEvent,
            now: Timestamp,
        ) Error!void {
            if (self.noTimeLeft(&ask.group, deadline, now)) return error.Full;
            const at = self.capAtExpiry(&ask.group, deadline, now);
            if (armed.get(ask)) |existing| {
                if (self.timers.deadlineOf(existing.*)) |armed_at| {
                    if (armed_at <= at) return;
                    _ = self.timers.cancel(existing.*);
                } else if (self.timers.isFull()) return error.Full;
            } else if (!armed.hasRoom(ask) or self.timers.isFull()) return error.Full;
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

        /// Level 2 of a group is due. The job's buffers are leased to the
        /// host until it answers `onDecoded` with the job's token
        /// (`host.DecodeJob`). The job's chunks are written to `into`,
        /// the host's own, which is no shorter than the most chunks a
        /// group of a joined type has: the job names nothing of the
        /// node's that a later call could change. Null: no job can be
        /// handed out now. One whose lease has no room waits, first in
        /// the line, for the answers to those the host has.
        pub fn popDecodeJob(self: *Self, into: []Chunk) ?DecodeJob {
            const bound = self.decode_jobs.len;
            for (0..bound) |_| {
                const token = self.decode_jobs.front().?.*;
                const record = self.decodingUnder(token) orelse {
                    _ = self.decode_jobs.popFront();
                    continue;
                };
                assert(record.state == .decoding);
                const shape = self.decodeInputs(&token.group) orelse {
                    _ = self.decode_jobs.popFront();
                    continue;
                };
                const inputs = self.decode_in_scratch.constSlice();
                assert(into.len >= inputs.len);
                if (!self.leaseInputs(token)) return null;
                _ = self.decode_jobs.popFront();
                @memcpy(into[0..inputs.len], inputs);
                return .{ .token = token, .shape = shape, .chunks = into[0..inputs.len] };
            }
            return null;
        }

        /// Leases the buffers of `decode_in_scratch` to the decode
        /// `token` names, all or none.
        fn leaseInputs(self: *Self, token: DecodeToken) bool {
            const inputs = self.decode_in_scratch.constSlice();
            assert(inputs.len > 0 and inputs.len <= max_bitmap_bits);
            if (!self.decode_out.hasRoom(token.job)) return false;
            var taken: u32 = 0;
            for (inputs) |*chunk| {
                const slot = self.stored.slotOf(chunk.cached_id).?;
                _ = self.leases.put(.{ token.job, taken }, slot) catch break;
                self.stored.atSlot(slot).value.leases += 1;
                taken += 1;
            }
            const lease: Lease = .{
                .token = .{ .group = token.group, .generation = token.generation },
                .count = taken,
            };
            if (taken == inputs.len) {
                const before = self.decode_out.put(token.job, lease) catch unreachable;
                assert(before == null);
                return true;
            }
            self.returnLeases(token.job, taken);
            return false;
        }

        fn returnLeases(self: *Self, job: u64, count: u32) void {
            for (0..count) |at| {
                const slot = self.leases.remove(.{ job, @intCast(at) }).?;
                const kept = &self.stored.atSlot(slot).value;
                assert(kept.leases > 0);
                kept.leases -= 1;
                if (kept.places > 0 or kept.leases > 0) continue;
                const frame = kept.frame;
                self.stored.removeAt(slot);
                self.releaseBuffer(frame);
            }
        }

        /// The decode `token` names, if the host has it: handed out, and
        /// neither answered nor acknowledged as cancelled since.
        fn leaseOf(self: *Self, token: DecodeToken) ?*Lease {
            if (token.node != self.instance) return null;
            const lease = self.decode_out.getMut(token.job) orelse return null;
            if (lease.token.generation != token.generation or !lease.token.group.eql(&token.group)) return null;
            return lease;
        }

        /// The host answered the decode `token` names: the buffers leased
        /// with it are the node's alone again. Nothing for a token that
        /// names no decode the host has. The answer to a decode that was
        /// cancelled is the host's word that its worker has stopped, as
        /// `onCancelled` is.
        pub fn endLease(self: *Self, token: DecodeToken) void {
            const lease = self.leaseOf(token) orelse return;
            if (lease.state != .out) return self.ackLease(token.job);
            const count = lease.count;
            _ = self.decode_out.remove(token.job);
            self.returnLeases(token.job, count);
        }

        /// The decode `job` is not awaited any more: if the host has it,
        /// it is told to stop it (`popCancelled`). The buffers leased with
        /// it stay leased until the host says it has (`onCancelled`).
        pub fn cancelDecode(self: *Self, job: u64) void {
            const slot: u32 = @intCast(self.decode_out.slotOf(job) orelse return);
            const lease = &self.decode_out.atSlot(slot).value;
            if (lease.state != .out) return;
            lease.state = .cancelling;
            lease.prev = no_job;
            lease.next = self.decode_cancels;
            if (lease.next != no_job) self.decode_out.atSlot(lease.next).value.prev = slot;
            self.decode_cancels = slot;
            self.cancels_out += 1;
        }

        fn unlinkLease(self: *Self, slot: u32) void {
            const lease = &self.decode_out.atSlot(slot).value;
            assert(lease.state == .cancelling);
            if (lease.prev != no_job) {
                self.decode_out.atSlot(lease.prev).value.next = lease.next;
            } else {
                assert(self.decode_cancels == slot);
                self.decode_cancels = lease.next;
            }
            if (lease.next != no_job) self.decode_out.atSlot(lease.next).value.prev = lease.prev;
            lease.next = no_job;
            lease.prev = no_job;
        }

        /// The host's word, by `onCancelled` or by the job's result, that
        /// the cancelled decode `job` reads its buffers no more.
        fn ackLease(self: *Self, job: u64) void {
            const slot: u32 = @intCast(self.decode_out.slotOf(job).?);
            const lease = &self.decode_out.atSlot(slot).value;
            assert(lease.state == .cancelling or lease.state == .cancelled);
            if (lease.state == .cancelling) self.unlinkLease(slot);
            const count = lease.count;
            _ = self.decode_out.remove(job);
            self.returnLeases(job, count);
            assert(self.cancels_out > 0);
            self.cancels_out -= 1;
        }

        /// The first proof in `slot`, which the host has, is not awaited
        /// any more. Its id and its part of a provisional place go at
        /// once. Its place, its buffer and the charge of its sender's
        /// node, count and bytes, stay the job's until the host says its
        /// worker has stopped (`popCancelled`, `onCancelled`): a node
        /// holds no more places by closing its connection than its share
        /// (rule R10).
        pub fn cancelJob(self: *Self, slot: u32) void {
            const job = &self.verify_jobs.buf[slot];
            assert(job.state == .out);
            self.forgetJob(slot);
            job.state = .cancelling;
            job.prev = no_job;
            job.next = self.verify_cancels;
            if (job.next != no_job) self.verify_jobs.buf[job.next].prev = slot;
            self.verify_cancels = slot;
            self.cancels_out += 1;
            self.provisionalJobDone(&job.token);
            assert(self.jobOut(.{ .node = self.instance, .slot = slot, .generation = job.generation }) == null);
        }

        fn unlinkJob(self: *Self, slot: u32) void {
            const job = &self.verify_jobs.buf[slot];
            assert(job.state == .cancelling);
            if (job.prev != no_job) {
                self.verify_jobs.buf[job.prev].next = job.next;
            } else {
                assert(self.verify_cancels == slot);
                self.verify_cancels = job.next;
            }
            if (job.next != no_job) self.verify_jobs.buf[job.next].prev = job.prev;
            job.next = no_job;
            job.prev = no_job;
        }

        /// The cancelled job `token` names, if its end has not been said.
        pub fn jobCancelled(self: *const Self, token: types.JobToken) ?u32 {
            if (token.node != self.instance or token.slot >= self.verify_jobs.len) return null;
            const job = &self.verify_jobs.buf[token.slot];
            if (job.generation != token.generation) return null;
            return if (job.state == .cancelling or job.state == .cancelled) token.slot else null;
        }

        /// The host's word, by `onCancelled` or by the job's verdict, that
        /// the worker of the cancelled job in `slot` has stopped: its
        /// place is free, its charge is given back and its buffer is the
        /// host's again (`popRelease`).
        pub fn ackJob(self: *Self, slot: u32) void {
            const job = &self.verify_jobs.buf[slot];
            assert(job.state == .cancelling or job.state == .cancelled);
            if (job.state == .cancelling) self.unlinkJob(slot);
            self.accounts.giveBack(.unverified, job.account, job.bytes);
            job.state = .free;
            self.verify_free.push(slot) catch unreachable;
            self.releaseBuffer(job.chunk.frame);
            assert(self.cancels_out > 0);
            self.cancels_out -= 1;
        }

        /// Whether the job in `slot`, which has its chunk's id, gives way
        /// to a new copy of the chunk: it is of a connection that closed
        /// or of a record that is its group's no more (rule R5), and so
        /// is not held against a later lifetime of the id. One the host
        /// has is cancelled; one in the line is given up there, its
        /// buffer released, and leaves its place when the line comes to
        /// it.
        pub fn jobGivesWay(self: *Self, slot: u32) bool {
            const job = &self.verify_jobs.buf[slot];
            if (!self.staleJob(job)) return false;
            switch (job.state) {
                .out => self.cancelJob(slot),
                .queued => {
                    self.detachJob(slot);
                    job.state = .void;
                    self.provisionalJobDone(&job.token);
                    self.releaseBuffer(job.chunk.frame);
                },
                .free, .void, .cancelling, .cancelled => unreachable,
            }
            return true;
        }

        /// A job the host is to stop: it was handed out and is awaited no
        /// more, its group having ended or its connection closed. The
        /// host stops the job's worker and then answers `onCancelled`
        /// with what this gave, or gives the job's result as if it had
        /// not been cancelled: either ends it. Each job is given once,
        /// and not at all if its result came first. Null: none.
        pub fn popCancelled(self: *Self) ?host.Cancelled {
            if (self.verify_cancels != no_job) {
                const slot = self.verify_cancels;
                const job = &self.verify_jobs.buf[slot];
                self.unlinkJob(slot);
                job.state = .cancelled;
                return .{ .verify = .{ .node = self.instance, .slot = slot, .generation = job.generation } };
            }
            if (self.decode_cancels == no_job) return null;
            const slot = self.decode_cancels;
            const entry = self.decode_out.atSlot(slot);
            const lease = &entry.value;
            self.unlinkLease(slot);
            lease.state = .cancelled;
            return .{ .decode = .{
                .node = self.instance,
                .group = lease.token.group,
                .generation = lease.token.generation,
                .job = entry.key,
            } };
        }

        /// The jobs the node cancelled whose end the host has not said,
        /// by `onCancelled` or by a result: each holds a place, its
        /// buffers and, a first proof, its sender's charge until then.
        pub fn cancelsOutstanding(self: *const Self) u32 {
            return self.cancels_out;
        }

        /// The host's word that the worker of a cancelled job has stopped
        /// and reads the job's buffers no more: a first proof's buffer is
        /// the host's again (`popRelease`), its place is free and its
        /// sender's node has its charge back; a decode's lease ends.
        /// Taken once, for a job `popCancelled` gave whose end was not
        /// said since: `false` for any other token, as one whose result
        /// came first, and nothing is changed.
        pub fn onCancelled(self: *Self, cancelled: host.Cancelled) bool {
            switch (cancelled) {
                .verify => |token| {
                    const slot = self.jobCancelled(token) orelse return false;
                    if (self.verify_jobs.buf[slot].state != .cancelled) return false;
                    self.ackJob(slot);
                    return true;
                },
                .decode => |token| {
                    const lease = self.leaseOf(token) orelse return false;
                    if (lease.state != .cancelled) return false;
                    self.ackLease(token.job);
                    return true;
                },
            }
        }

        /// The next chunk whose proof the host is to check: of a
        /// connection that is open and a group's record that is its still
        /// (rule R5). A job that is neither is disposed of, its buffer
        /// released and its charge given back, `pop_unverified_bound` of
        /// them a call: `again` with jobs left, the host calls again;
        /// `empty` with none.
        pub fn popUnverified(self: *Self) UnverifiedPop {
            for (0..pop_unverified_bound) |_| {
                const queued = self.unverified.popFront() orelse return .empty;
                const slot = queued orelse continue;
                const job = &self.verify_jobs.buf[slot];
                if (job.state == .void) {
                    self.freeVoid(slot);
                    continue;
                }
                assert(job.state == .queued);
                if (self.staleJob(job)) {
                    self.disposeUnverified(slot);
                    continue;
                }
                job.state = .out;
                return .{ .job = .{
                    .job = .{ .node = self.instance, .slot = slot, .generation = job.generation },
                    .peer = job.peer,
                    .token = job.token,
                    .chunk = job.chunk,
                } };
            }
            return if (self.unverified.isEmpty()) .empty else .again;
        }

        fn staleJob(self: *Self, job: *const VerifyJob) bool {
            if (self.slots.resolve(job.peer) == null) return true;
            return !self.tokenLive(&job.token);
        }

        /// A job the host does not have is done with: its buffer goes back.
        fn disposeUnverified(self: *Self, slot: u32) void {
            const job = self.freeJob(slot);
            self.provisionalJobDone(&job.token);
            self.releaseBuffer(job.chunk.frame);
        }

        /// The line came to a job that was given up in it: its place is
        /// free.
        fn freeVoid(self: *Self, slot: u32) void {
            assert(self.verify_jobs.buf[slot].state == .void);
            self.verify_jobs.buf[slot].state = .free;
            self.verify_free.push(slot) catch unreachable;
        }

        /// Takes the job in `slot` off the record of what is being
        /// verified: its id, its claimant and the asks its chunk kept.
        fn forgetJob(self: *Self, slot: u32) void {
            const job = &self.verify_jobs.buf[slot];
            assert(job.state == .queued or job.state == .out);
            const of_id = self.verifying.remove(job.chunk.cached_id);
            assert(of_id != null and of_id.? == slot);
            job.claimant = null;
            for (&job.asks) |*kept| {
                if (kept.* != no_job) self.endVerifying(kept.*, job.generation);
                kept.* = no_job;
            }
        }

        /// `forgetJob` of a job the host does not have, or has answered:
        /// its charge goes with it.
        fn detachJob(self: *Self, slot: u32) void {
            self.forgetJob(slot);
            const job = &self.verify_jobs.buf[slot];
            self.accounts.giveBack(.unverified, job.account, job.bytes);
        }

        /// Has the reclaim pass look, from now on and within two laps, at
        /// every job the host has for one to cancel.
        pub fn scanJobs(self: *Self) void {
            self.reclaim_pass.jobs_dirty = true;
            self.reclaim_pass.active = true;
        }

        /// The job `token` names, if the host has it: handed out, and
        /// neither answered nor cancelled since.
        pub fn jobOut(self: *const Self, token: types.JobToken) ?u32 {
            if (token.node != self.instance or token.slot >= self.verify_jobs.len) return null;
            const job = &self.verify_jobs.buf[token.slot];
            if (job.state != .out or job.generation != token.generation) return null;
            return token.slot;
        }

        /// Takes the job in `slot` off the record, its id and its charge
        /// with it. Its buffer is still the node's: the caller stores the
        /// chunk, hands the buffer over or releases it.
        pub fn freeJob(self: *Self, slot: u32) VerifyJob {
            const job = self.verify_jobs.buf[slot];
            self.detachJob(slot);
            self.verify_jobs.buf[slot].state = .free;
            self.verify_free.push(slot) catch unreachable;
            return job;
        }

        /// The record `token`'s decode was handed out for, if it is the
        /// group's still and the decode the one it awaits.
        pub fn decodingUnder(self: *Self, token: DecodeToken) ?*Group {
            if (token.node != self.instance) return null;
            const record = self.groups.resolve(.{ .group = token.group, .generation = token.generation }) orelse
                return null;
            if (record.state != .decoding or record.decode_job != token.job) return null;
            if (self.ended(&token.group)) return null;
            return record;
        }

        /// The next object rebuilt, for the application's level 3. One
        /// whose group ended or was dropped while it waited is not
        /// given: its buffer goes back by `popRelease`.
        pub fn popDelivery(self: *Self) ?Delivery {
            const bound = self.deliveries.len;
            for (0..bound) |_| {
                const waiting = self.deliveries.popFront().?;
                const record = self.groups.resolve(waiting.token) orelse {
                    self.releaseBuffer(waiting.object);
                    continue;
                };
                if (record.state != .complete or self.expired(&waiting.token.group)) {
                    self.releaseBuffer(waiting.object);
                    continue;
                }
                record.delivery_out = true;
                self.buffers_kept -= 1;
                return .{
                    .token = .{
                        .node = self.instance,
                        .group = waiting.token.group,
                        .generation = waiting.token.generation,
                    },
                    .object = waiting.object,
                };
            }
            return null;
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

        /// A place of `chunks` that held `chunk` is gone: its buffer goes
        /// back to the host with the last place that held it, or with the
        /// last decode it is leased to if that is later.
        pub fn dropStored(self: *Self, chunk: *const Chunk) void {
            const kept = self.stored.getMut(chunk.cached_id).?;
            assert(kept.places > 0 and sameHandle(&kept.frame, &chunk.frame));
            kept.places -= 1;
            if (kept.places > 0 or kept.leases > 0) return;
            const frame = kept.frame;
            _ = self.stored.remove(chunk.cached_id);
            self.releaseBuffer(frame);
        }

        /// Whether a job in `job_state` holds its chunk's buffer.
        fn holdsBuffer(job_state: JobState) bool {
            return switch (job_state) {
                .free, .void => false,
                .queued, .out, .cancelling, .cancelled => true,
            };
        }

        /// Whether two handles are one buffer.
        pub fn sameHandle(a: *const Buffer, b: *const Buffer) bool {
            return std.meta.eql(a.*, b.*);
        }

        /// Proves that every buffer the node kept is one it holds or has
        /// given back: `buffers_kept` is the buffers of the chunks stored,
        /// one an id whatever its places, of those that wait for the
        /// domain's word or the host's verdict, of the objects and the
        /// evidence to deliver, and of what waits in `releases`; and that
        /// every lease is of a decode the host has and of a buffer still
        /// stored. Walks
        /// every table that holds a buffer: for tests and debugging, never
        /// on a path of the protocol.
        pub fn auditBuffers(self: *Self) void {
            for (self.stored.slots, self.stored.live) |*entry, live| {
                if (live) entry.value.audit = 0;
            }
            var places = self.chunks.iterator();
            while (places.next()) |entry| {
                const kept = self.stored.getMut(entry.value.cached_id).?;
                assert(sameHandle(&kept.frame, &entry.value.frame));
                // The id of a place goes ahead of its chunk where the group
                // is being cleared.
                if (self.known_id.get(entry.key.*)) |known| {
                    assert(std.mem.eql(u8, known, &entry.value.cached_id));
                } else assert(self.expiring.containsKey(entry.key[0]));
                kept.audit += 1;
            }
            var leased: usize = 0;
            for (self.stored.slots, self.stored.live) |*entry, live| {
                if (!live) continue;
                assert(entry.value.places == entry.value.audit);
                assert(entry.value.places > 0 or entry.value.leases > 0);
                leased += entry.value.leases;
            }
            var lent: usize = 0;
            var out = self.decode_out.iterator();
            while (out.next()) |entry| {
                lent += entry.value.count;
                for (0..entry.value.count) |at| {
                    const slot = self.leases.get(.{ entry.key.*, @intCast(at) }).?.*;
                    assert(self.stored.atSlot(slot).value.leases > 0);
                }
            }
            assert(leased == lent and lent == self.leases.len());
            var jobs: usize = 0;
            var queued: usize = 0;
            var live: usize = 0;
            var placed: usize = 0;
            for (self.verify_jobs.constSlice()) |*job| {
                jobs += @intFromBool(holdsBuffer(job.state));
                queued += @intFromBool(job.state == .queued or job.state == .void);
                live += @intFromBool(job.state == .queued or job.state == .out);
                placed += @intFromBool(job.state != .free);
            }
            var lined: usize = 0;
            var line = self.unverified.iterator();
            while (line.next()) |slot| lined += @intFromBool(slot.* != null);
            assert(lined == queued and live == self.verifying.len());
            assert(placed + self.verify_free.len == self.verify_jobs.len);
            assert(self.accounts.ledger(.unverified).count == jobs);
            var cancelled: usize = 0;
            for (self.verify_jobs.constSlice()) |*job| {
                cancelled += @intFromBool(job.state == .cancelling or job.state == .cancelled);
            }
            var leased_out = self.decode_out.iterator();
            while (leased_out.next()) |entry| cancelled += @intFromBool(entry.value.state != .out);
            assert(cancelled == self.cancels_out);
            const holds = self.stored.len() + self.pending.len() + jobs + self.deliveries.len + self.evidence.len;
            assert(self.buffers_kept == holds + self.releases.len);
        }

        /// For shutdown: the next buffer the node holds, which is the
        /// host's again, each once; null when the node holds none. Every
        /// buffer is given, whatever holds it: those waiting in
        /// `popRelease`, objects and evidence not yet popped, chunks
        /// stored, deferred or awaiting a verdict, and those leased with a
        /// decode or lent with an `Unverified` the host still has, which
        /// the host then does not count twice. From the first call on the
        /// host makes no call into the node but this and `deinit`.
        pub fn drainBuffer(self: *Self) ?Buffer {
            if (self.drain == null) self.drain = .{};
            const at = &self.drain.?;
            const buffer: Buffer = found: {
                if (self.releases.popFront()) |buffer| break :found buffer;
                if (self.deliveries.popFront()) |delivery| break :found delivery.object;
                if (self.evidence.popFront()) |body| break :found body.body;
                while (at.stored < self.stored.slots.len) {
                    defer at.stored += 1;
                    if (self.stored.live[at.stored]) break :found self.stored.slots[at.stored].value.frame;
                }
                while (at.pending < self.pending.slots.len) {
                    defer at.pending += 1;
                    if (self.pending.live[at.pending]) break :found self.pending.slots[at.pending].value.chunk.frame;
                }
                while (at.jobs < self.verify_jobs.len) {
                    defer at.jobs += 1;
                    const job = &self.verify_jobs.buf[at.jobs];
                    if (holdsBuffer(job.state)) break :found job.chunk.frame;
                }
                assert(self.buffers_kept == 0);
                return null;
            };
            assert(self.buffers_kept > 0);
            self.buffers_kept -= 1;
            return buffer;
        }

        // Shared state queries

        /// Whether a chunk is stored at `(group, index)`: not of a group
        /// that was dropped or has ended, though the tables still hold it.
        pub fn accepted(self: *const Self, group: *const GroupId, index: u32) bool {
            return !self.dropped(group) and !self.ended(group) and self.chunks.containsKey(.{ group.*, index });
        }

        /// Whether the chunk stored at `(group, index)` is the one with id
        /// `id` (`accepted(mid)`).
        pub fn acceptedId(self: *const Self, id: *const ChunkId, group: *const GroupId, index: u32) bool {
            if (self.dropped(group) or self.ended(group)) return false;
            const known = self.known_id.get(.{ group.*, index }) orelse return false;
            return std.mem.eql(u8, known, id);
        }

        /// The chunk stored at `(group, index)`, lent: not of a group that
        /// was dropped or has ended.
        pub fn resolveChunk(self: *const Self, group: *const GroupId, index: u32) ?Chunk {
            if (self.dropped(group) or self.ended(group)) return null;
            const chunk = self.chunks.get(.{ group.*, index }) orelse return null;
            return chunk.*;
        }

        /// The host's word on the length the chunk stored at `(group,
        /// index)` is written at, as it prepares the frame for the wire
        /// (`ChunkMsg.wire_len`): what the window is charged for the
        /// writes of it from now on, a write already made keeping what it
        /// was charged. `false`: no such chunk is stored.
        pub fn setWireLen(self: *Self, group: *const GroupId, index: u32, wire_len: u32) bool {
            const chunk = self.chunks.getMut(.{ group.*, index }) orelse return false;
            chunk.wire_len = wire_len;
            const own: GroupIndex = .{ chunk.group, chunk.index };
            if (self.chunks.getMut(own)) |canonical| {
                if (std.mem.eql(u8, &canonical.cached_id, &chunk.cached_id)) canonical.wire_len = wire_len;
            }
            return true;
        }

        /// Whether `group` is open with one chunk: what is owed of it is
        /// kept in a peer's ring.
        pub fn singleChunk(self: *const Self, group: *const GroupId) bool {
            if (self.expired(group)) return false;
            const record = self.groups.get(group) orelse return false;
            const shape = record.hdr orelse return false;
            return shape.n == 1;
        }

        pub fn held(self: *const Self, ask: Ask) bool {
            return !self.expired(&ask.group) and self.groups.hasBit(&ask.group, .mine, ask.index);
        }

        pub fn gated(self: *const Self, ask: Ask) bool {
            const record = self.groups.get(&ask.group) orelse return false;
            return (record.stop_pull orelse false) and !self.probe_asks.contains(ask);
        }

        /// Whether `group` has ended and is kept out: by a tombstone, or
        /// by its own record while the tables have no room to clear it
        /// (`Group.ended_until`).
        pub fn expired(self: *const Self, group: *const GroupId) bool {
            if (self.tombstones.containsKey(group.*)) return true;
            const record = self.groups.get(group) orelse return false;
            return record.ended_until != null;
        }

        /// Whether `group` has ended, or as of the latest call has left
        /// the domain's window or outlived `GROUP_TTL` since its last
        /// chunk, and ends at the next upkeep: nothing of it is served,
        /// stored or sent, and nothing that comes for it brings it back
        /// (seacast-lite.md 8.1).
        pub fn ended(self: *const Self, group: *const GroupId) bool {
            if (self.tombstones.containsKey(group.*)) return true;
            const record = self.groups.get(group) orelse return false;
            if (record.ended_until != null) return true;
            const end = self.expiryOf(record) orelse return false;
            return self.clock > end;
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
            if (!self.slots.contains(peer)) return false;
            // With no account nothing is asked on the peer's offers.
            const slot = self.accounts.bound(peer) orelse return true;
            const account = &self.accounts.recs.slots[slot].value;
            return account.ihave_frames > self.config.max_ihave_messages or
                account.ihave_asked >= self.config.max_ihave_length;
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
        /// keeps its place. A place is a connection's and its charge the
        /// node's: a group named over two connections of one node is
        /// charged to it once.
        pub fn admitGroup(self: *Self, peer: PeerId, group: *const GroupId) bool {
            if (self.hasHeader(group)) return true;
            // As long as the group's own state would live without a chunk.
            const beats = self.namedHeartbeats();
            const until = self.upkeep.beat +| beats;
            if (self.named.getMut(.{ peer, group.* })) |lapses| {
                lapses.* = until;
                return true;
            }
            if (!self.slots.contains(peer) or !self.named.hasRoom(.{ peer, group.* })) return false;
            const account = self.accounts.bind(peer) orelse return false;
            if (!self.namedBySibling(peer, account, group)) self.accounts.charge(peer, .named) catch return false;
            _ = self.named.put(.{ peer, group.* }, until) catch unreachable;
            return true;
        }

        /// Whether another peer id of the node whose account is `account`
        /// has a place for `group` in `named`: the charge is that one's
        /// too.
        fn namedBySibling(self: *const Self, peer: PeerId, account: u32, group: *const GroupId) bool {
            for (self.accounts.of_peer, 0..) |slot, other| {
                if (slot != account or other == peer) continue;
                if (self.named.containsKey(.{ other, group.* })) return true;
            }
            return false;
        }

        /// `peer`'s place for `group` in `named` goes: its charge is given
        /// back with the node's last place for the group.
        pub fn releaseNamed(self: *Self, peer: PeerId, group: *const GroupId) void {
            const account = self.accounts.bound(peer).?;
            if (!self.namedBySibling(peer, account, group)) self.accounts.releaseAt(account, .named);
        }

        /// Whether `peer` may have WANT state kept for `group`: always for
        /// an open group, else as one of the `MAX_PENDING_GROUPS` unknown
        /// groups it has named in WANTs. A place lasts `GROUP_TTL` from the
        /// group's first naming (seacast.md 4.5 `admitted_group`).
        pub fn admitWantGroup(self: *Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            if (self.hasHeader(group)) return true;
            if (self.wanted_groups.get(.{ peer, group.* })) |until| return now < until.*;
            if (!self.slots.contains(peer) or !self.wanted_groups.hasRoom(.{ peer, group.* })) return false;
            self.accounts.charge(peer, .wanted) catch return false;
            _ = self.wanted_groups.put(.{ peer, group.* }, now +| self.config.group_ttl) catch unreachable;
            return true;
        }

        /// Whether `peer`'s WANT place for `group` has run out: what it
        /// kept is answered no more, and goes at the next upkeep.
        pub fn wantLapsed(self: *const Self, peer: PeerId, group: *const GroupId, now: Timestamp) bool {
            const until = self.wanted_groups.get(.{ peer, group.* }) orelse return false;
            return now >= until.*;
        }

        /// Frees every peer's WANT place for `group`, which has opened. A
        /// place that has run out stays for the upkeep, which drops what
        /// it kept.
        pub fn releaseWantedGroup(self: *Self, group: *const GroupId, now: Timestamp) void {
            for (self.peers.constSlice()) |peer| {
                if (self.wantLapsed(peer, group, now)) continue;
                if (self.wanted_groups.remove(.{ peer, group.* }) == null) continue;
                self.accounts.release(peer, .wanted);
            }
        }

        pub fn tieRoom(
            self: *const Self,
            peer: PeerId,
            group: *const GroupId,
            index: u32,
            authority: ?types.Authority,
        ) bool {
            if (index >= max_bitmap_bits) return false;
            if (self.groups.get(group)) |record| {
                if (record.hdr) |shape| {
                    if (index >= shape.n) return false;
                }
            }
            if (self.tied.containsKey(.{ peer, group.*, authority })) return true;
            return self.slots.contains(peer) and self.accounts.hasRoom(peer, .ties);
        }

        // Ending a group

        /// Whether `retireGroup` would take `group`.
        pub fn canRetire(self: *const Self, group: *const GroupId) bool {
            return self.expiring.hasRoom(group.*) and self.tombstones.hasRoom(group.*) and
                self.sends.canCancel(group);
        }

        /// Ends `group`: its record goes, a tombstone keeps it out until
        /// `until`, and nothing of it is written from now on. What the
        /// tables hold of it goes as `advance` clears them. While too many
        /// groups are being cleared the group ends in place: its record
        /// stays, marked, and keeps it out as the tombstone would, until
        /// the upkeep finds room to clear it. `error.Full`: there is no
        /// room and the group has no record to mark; its provisional
        /// place is given up all the same.
        pub fn retireGroup(self: *Self, group: GroupId, until: Timestamp) Error!void {
            // The group's provisional place goes whatever room there is:
            // no job handed out under it is acted on from here on.
            self.dropProvisional(&group);
            if (self.groups.get(&group)) |record| {
                if (record.decode_job != 0) self.cancelDecode(record.decode_job);
            }
            if (!self.canRetire(&group)) {
                const record = self.groups.getMut(&group) orelse (self.groups.rec(group) catch return error.Full);
                if (record.ended_until == null) {
                    record.ended_until = until;
                    self.scanJobs();
                }
                if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
                record.reconsider_timer = null;
                if (record.asks_timer) |timer| _ = self.timers.cancel(timer);
                record.asks_timer = null;
                record.asks_next = null;
                record.asks_again = false;
                record.asks_held = false;
                record.reconsider_at = null;
                assert(self.expired(&group) and self.ended(&group));
                return;
            }
            _ = self.ready_groups.remove(group);
            _ = self.busy.remove(group);
            if (self.groups.remove(&group)) |record| {
                if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
                if (record.asks_timer) |timer| _ = self.timers.cancel(timer);
            }
            const clean_lap = self.reclaim_pass.doom();
            _ = self.tombstones.put(group, until) catch unreachable;
            _ = self.expiring.put(group, clean_lap) catch unreachable;
            self.sends.cancelGroup(group, clean_lap) catch unreachable;
            assert(self.expired(&group));
        }

        /// Whether a tombstone that ends at `until` may be given up: its
        /// time has passed and nothing is left of its group in the tables.
        pub fn tombstoneDone(self: *const Self, group: *const GroupId, until: Timestamp, now: Timestamp) bool {
            return now > until and !self.expiring.containsKey(group.*);
        }

        // Charged tables (rule R10)

        fn addCharged(
            self: *Self,
            comptime name: []const u8,
            comptime kind: Charge,
            group: GroupId,
            index: u32,
            peer: PeerId,
        ) Error!void {
            const sets = &@field(self, name);
            const key: GroupIndex = .{ group, index };
            if (sets.contains(key, peer)) return;
            if (!self.slots.contains(peer) or !sets.hasRoom(key)) return error.Full;
            try self.accounts.charge(peer, kind);
            sets.insert(key, peer) catch unreachable;
        }

        fn removeCharged(
            self: *Self,
            comptime name: []const u8,
            comptime kind: Charge,
            group: GroupId,
            index: u32,
            peer: PeerId,
        ) bool {
            if (!@field(self, name).remove(.{ group, index }, peer)) return false;
            self.accounts.release(peer, kind);
            return true;
        }

        /// Records `peer`'s standing request for `(group, index)`, charged
        /// to its node. `error.Full`: the table or the node's share is
        /// full, and nothing is kept.
        pub fn addStanding(self: *Self, group: GroupId, index: u32, peer: PeerId) Error!void {
            return self.addCharged("standing", .standing, group, index, peer);
        }

        /// Whether the request was on record.
        pub fn removeStanding(self: *Self, group: GroupId, index: u32, peer: PeerId) bool {
            return self.removeCharged("standing", .standing, group, index, peer);
        }

        /// Records that `peer`'s standing request for `(group, index)` was
        /// routed, charged to its node.
        pub fn addRoutedStanding(self: *Self, group: GroupId, index: u32, peer: PeerId) Error!void {
            return self.addCharged("routed_standing", .routed_standing, group, index, peer);
        }

        pub fn removeRoutedStanding(self: *Self, group: GroupId, index: u32, peer: PeerId) bool {
            return self.removeCharged("routed_standing", .routed_standing, group, index, peer);
        }

        /// As a claimant: `peer`'s probe of `(group, index)` waits for the
        /// chunk, charged to its node. `false`: the asker has one waiting
        /// for the group already, and this one is not kept.
        pub fn addProbeWaiting(self: *Self, peer: PeerId, group: GroupId, index: u32) Error!bool {
            const pair: PairKey = .{ peer, group };
            if (self.probe_waiting_of.containsKey(pair)) return false;
            if (!self.slots.contains(peer)) return error.Full;
            if (!self.probe_waiting_of.hasRoom(pair)) return error.Full;
            if (!self.probe_waiting.hasRoom(.{ group, index })) return error.Full;
            try self.accounts.charge(peer, .probe_waiting);
            _ = self.probe_waiting_of.put(pair, index) catch unreachable;
            self.probe_waiting.insert(.{ group, index }, peer) catch unreachable;
            return true;
        }

        /// The index `peer`'s probe of `group` waited for, taken off the
        /// record.
        pub fn takeProbeWaiting(self: *Self, peer: PeerId, group: GroupId) ?u32 {
            const index = self.probe_waiting_of.remove(.{ peer, group }) orelse return null;
            _ = self.probe_waiting.remove(.{ group, index }, peer);
            self.accounts.release(peer, .probe_waiting);
            return index;
        }

        /// As a claimant: the answer to `peer`'s probe of `(group, index)`
        /// is queued, charged to its node. `false`: it was on record.
        /// `(group, index)` is the chunk's own place, which the write
        /// names; `claim` the group the peer probed and the record its
        /// claim was written under, which the write is exempt against.
        pub fn addProbeAnswer(self: *Self, peer: PeerId, group: GroupId, index: u32, claim: GroupToken) Error!bool {
            const key: queue.SentKey = .{ peer, group, index };
            if (self.probe_answers.containsKey(key)) return false;
            if (!self.slots.contains(peer) or !self.probe_answers.hasRoom(key)) return error.Full;
            try self.accounts.charge(peer, .probe_answers);
            _ = self.probe_answers.put(key, claim) catch unreachable;
            return true;
        }

        /// The claim an answer to `peer`'s probe was on record against,
        /// which it is no more.
        pub fn takeProbeAnswer(self: *Self, peer: PeerId, group: GroupId, index: u32) ?GroupToken {
            const claim = self.probe_answers.remove(.{ peer, group, index }) orelse return null;
            self.accounts.release(peer, .probe_answers);
            return claim;
        }

        /// Records how the node of `key` did with the asks of its group. A
        /// record the node had not is charged to it: no node takes the
        /// table from the others by the groups it offers (rule R10).
        /// `false`: the table or the node's share is full.
        pub fn putPark(self: *Self, key: @FieldType(Self, "kept_parks").Key, value: state.Provider) bool {
            if (self.kept_parks.getMut(key)) |kept| {
                kept.* = value;
                return true;
            }
            if (!self.kept_parks.hasRoom(key)) return false;
            self.accounts.chargeNode(key[0], .parks) catch return false;
            _ = self.kept_parks.put(key, value) catch unreachable;
            return true;
        }

        pub fn dropPark(self: *Self, key: @FieldType(Self, "kept_parks").Key) void {
            if (self.kept_parks.remove(key) == null) return;
            self.accounts.releaseNode(key[0], .parks);
        }

        /// Lists `peer` as an announcer of `ask`, charged to its node.
        /// `false`: it was listed. `error.Full`: the ask has
        /// `max_offers_per_ask` announcers, or the table or the node's
        /// share is full.
        pub fn listOffer(self: *Self, ask: Ask, peer: PeerId) Error!bool {
            const most = @min(Announcers.capacity, self.config.max_offers_per_ask);
            if (self.offers.getMut(ask)) |announcers| {
                if (announcers.contains(peer)) return false;
                if (announcers.len >= most or !self.slots.contains(peer)) return error.Full;
                try self.accounts.charge(peer, .offers);
                announcers.push(peer) catch unreachable;
                return true;
            }
            if (most == 0 or !self.slots.contains(peer) or !self.offers.hasRoom(ask)) return error.Full;
            try self.accounts.charge(peer, .offers);
            _ = self.offers.put(ask, .singleton(peer)) catch unreachable;
            return true;
        }

        /// Whether `peer` was listed for `ask`.
        pub fn unlistOffer(self: *Self, ask: Ask, peer: PeerId) bool {
            const announcers = self.offers.getMut(ask) orelse return false;
            if (!announcers.removeItem(peer)) return false;
            self.accounts.release(peer, .offers);
            if (announcers.isEmpty()) _ = self.offers.remove(ask);
            return true;
        }

        /// Drops every announcer of `ask`.
        pub fn dropOfferList(self: *Self, ask: Ask) void {
            const announcers = self.offers.remove(ask) orelse return;
            for (announcers.constSlice()) |peer| self.accounts.release(peer, .offers);
        }

        /// Reserves the one ask of `ask` for `peer`, queued, with `bytes`
        /// kept for its answer until `deadline`: charged to the peer's
        /// node and counted in its group's `asks_open`. `error.Full`: the
        /// ask is reserved already, or the table or the node's share is
        /// full.
        pub fn reserveAsk(self: *Self, ask: Ask, peer: PeerId, bytes: usize, deadline: Timestamp) Error!void {
            assert(bytes <= Reservation.max_bytes);
            if (!self.slots.contains(peer) or !self.reserved.hasRoom(ask)) return error.Full;
            if (self.reserved.containsKey(ask)) return error.Full;
            try self.accounts.charge(peer, .asked);
            const account = self.accounts.bound(peer).?;
            self.accounts.at(account).asked_bytes += bytes;
            self.reserved_bytes += bytes;
            _ = self.reserved.put(ask, .{
                .peer = self.slots.stamp(peer),
                .deadline = deadline,
                .account = account,
                .held = .{ .bytes = @intCast(bytes), .state = .queued },
            }) catch unreachable;
            if (self.groups.getMut(&ask.group)) |record| record.asks_open +|= 1;
        }

        /// Gives back what a reservation held, its record gone already.
        pub fn unchargeAsk(self: *Self, group: *const GroupId, kept: *const Reservation) void {
            const bytes: usize = kept.held.bytes;
            assert(self.reserved_bytes >= bytes);
            self.reserved_bytes -= bytes;
            const account = self.accounts.at(kept.account);
            assert(account.asked_bytes >= bytes);
            account.asked_bytes -= bytes;
            self.accounts.releaseAt(kept.account, .asked);
            if (self.groups.getMut(group)) |record| record.asks_open -|= 1;
        }

        /// Whether `ask` was reserved.
        pub fn releaseAsk(self: *Self, ask: Ask) bool {
            const kept = self.reserved.remove(ask) orelse return false;
            self.unchargeAsk(&ask.group, &kept);
            return true;
        }

        /// The peer `ask` is reserved for, if its connection is open
        /// still.
        pub fn reservedFor(self: *const Self, ask: Ask) ?PeerId {
            const kept = self.reserved.get(ask) orelse return null;
            return self.slots.resolve(kept.peer);
        }

        /// The answers served to `peer`'s node since the heartbeat.
        pub fn servedNow(self: *const Self, peer: PeerId) u32 {
            const slot = self.accounts.bound(peer) orelse return 0;
            return self.accounts.recs.slots[slot].value.served_now;
        }

        /// Counts an answer to `peer` against what its node may be served
        /// in a heartbeat (`max_served_per_heartbeat`), whatever its
        /// connections (rule R11). `false`: the node has had it, and the
        /// answer is not served.
        pub fn noteServed(self: *Self, peer: PeerId) bool {
            if (!self.slots.contains(peer)) return false;
            const account = self.accounts.at(self.accounts.bind(peer) orelse return false);
            if (account.served_now >= self.config.max_served_per_heartbeat) return false;
            account.served_now += 1;
            return true;
        }

        /// Keeps `chunk`, from `peer`, until the domain can tell of its
        /// group or `until`: its buffer, its id and the bytes charged to
        /// the peer's node, together or not at all (rule R7). `false`: the
        /// id waits already, and nothing is kept. `error.Full`: nothing is
        /// kept, and nobody is to blame.
        pub fn admitDeferred(
            self: *Self,
            peer: PeerId,
            chunk: Chunk,
            authority: ?types.Authority,
            until: Timestamp,
        ) Error!bool {
            const id = chunk.cached_id;
            if (self.pending.containsKey(id)) return false;
            const size = host.bufferLen(Buffer, &chunk.frame);
            if (!self.slots.contains(peer) or !self.pending.hasRoom(id)) return error.Full;
            const account = try self.accounts.reserve(.deferred, peer, size);
            errdefer self.accounts.giveBack(.deferred, account, size);
            try self.keepBuffer();
            errdefer self.buffers_kept -= 1;
            const stamp = self.slots.stamp(peer);
            const deferred: Deferred = .{
                .until = until,
                .authority = authority,
                .peer = stamp,
                .account = account,
                .chunk = chunk,
            };
            _ = try self.pending.put(id, deferred);
            return true;
        }

        /// The charge of a chunk taken off `pending` is given back. Its
        /// buffer is still the node's: the caller stores the chunk or
        /// releases the buffer.
        pub fn unchargeDeferred(self: *Self, deferred: *const Deferred) void {
            self.accounts.giveBack(.deferred, deferred.account, host.bufferLen(Buffer, &deferred.chunk.frame));
        }

        /// Takes the chunk `id` off `pending`, its charge with it.
        pub fn takeDeferred(self: *Self, id: *const ChunkId) ?Deferred {
            const deferred = self.pending.remove(id.*) orelse return null;
            self.unchargeDeferred(&deferred);
            return deferred;
        }

        /// Queues `chunk`, from `peer`, for the host to verify under
        /// `token`: its buffer, its id and the bytes charged to the peer's
        /// node, together or not at all. `false`: the id is being verified
        /// already. The charge stays until `settleVerified`, at the
        /// verdict or when the job is disposed of.
        pub fn admitUnverified(self: *Self, peer: PeerId, token: GroupToken, chunk: Chunk) Error!bool {
            const id = chunk.cached_id;
            if (self.verifying.containsKey(id)) return false;
            const size = host.bufferLen(Buffer, &chunk.frame);
            if (!self.slots.contains(peer) or self.unverified.isFull()) return error.Full;
            if (self.verify_free.isEmpty() or !self.verifying.hasRoom(id)) return error.Full;
            const account = try self.accounts.reserve(.unverified, peer, size);
            errdefer self.accounts.giveBack(.unverified, account, size);
            try self.keepBuffer();
            errdefer self.buffers_kept -= 1;
            const slot = self.verify_free.buf[self.verify_free.len - 1];
            _ = try self.verifying.put(id, slot);
            self.verify_free.len -= 1;
            assert(self.verify_jobs.buf[slot].state == .free);
            self.verify_jobs.buf[slot] = .{
                .state = .queued,
                .generation = self.next_job,
                .peer = self.slots.stamp(peer),
                .token = token,
                .account = account,
                .bytes = size,
                .chunk = chunk,
            };
            self.next_job += 1;
            self.unverified.pushBack(slot) catch unreachable;
            return true;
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
            if (K == groups_mod.Waited) return switch (key.*) {
                .group => |*group| self.groupGone(group),
                .authority => false,
            };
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

        /// `sweepSets` for sets whose peers are charged: each peer taken
        /// out is given its charge back.
        fn sweepChargedSets(self: *Self, comptime name: []const u8, comptime kind: Charge, budget: *u32) bool {
            const Sets = @FieldType(Self, name);
            const Step = struct {
                fn keep(node: *Self, key: *const Sets.Key, row: []u64) bool {
                    const gone = node.keyGone(key);
                    for (row, node.slots.live_words, 0..) |*word, live, w| {
                        var lost = collections.wordBits(w, if (gone) word.* else word.* & ~live);
                        while (lost.next()) |peer| node.accounts.release(peer, kind);
                        word.* &= live;
                    }
                    return !gone;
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
            return @field(self, name).sweep(&self.accounts, .reclaim, budget, self, Step.keep);
        }

        /// A GRAFT or backoff of a link that is one no more: its peer
        /// closed, or took its JOIN for the type back.
        fn sweepLinks(self: *Self, comptime name: []const u8, budget: *u32) bool {
            const table = &@field(self, name);
            const map = if (@hasField(@TypeOf(table.*), "map")) &table.map else table;
            const Map = @TypeOf(map.*);
            const Step = struct {
                fn keep(node: *Self, key: *const Map.Key, _: *Map.Value) bool {
                    return !node.peerGone(key[0]) and node.linked.contains(key[1], key[0]);
                }
            };
            return map.sweep(.reclaim, budget, self, Step.keep);
        }

        const Hooks = struct {
            fn chunk(node: *Self, _: anytype, value: anytype) void {
                node.dropStored(value);
            }

            fn timer(node: *Self, _: anytype, value: anytype) void {
                _ = node.timers.cancel(value.*);
            }

            fn sampleWait(node: *Self, _: anytype, value: anytype) void {
                _ = node.timers.cancel(value.token);
                node.endSampleFlight(value);
            }

            fn tie(node: *Self, key: anytype, value: anytype) void {
                node.accounts.release(key[0], .ties);
                if (node.groupGone(&key[1])) node.tieLapsed(key, value, node.clock);
            }

            fn rejectedId(node: *Self, _: anytype, value: anytype) void {
                node.accounts.releaseAt(value.account, .rejected);
            }

            fn name(node: *Self, key: anytype, _: anytype) void {
                node.releaseNamed(key[0], &key[1]);
            }

            fn wanted(node: *Self, key: anytype, _: anytype) void {
                node.accounts.release(key[0], .wanted);
            }

            fn deferred(node: *Self, _: anytype, value: anytype) void {
                node.unchargeDeferred(value);
                node.releaseBuffer(value.chunk.frame);
            }

            fn unwantedId(node: *Self, key: anytype, _: anytype) void {
                node.accounts.release(key[0], .unwanted);
            }

            fn probeWaiting(node: *Self, key: anytype, _: anytype) void {
                node.accounts.release(key[0], .probe_waiting);
            }

            fn probeAnswer(node: *Self, key: anytype, _: anytype) void {
                node.accounts.release(key[0], .probe_answers);
            }

            fn served(node: *Self, key: anytype, _: anytype) void {
                node.accounts.releaseNode(key[0], .served);
            }

            fn asked(node: *Self, _: anytype, value: anytype) void {
                const bytes: usize = value.held.bytes;
                node.reserved_bytes -= bytes;
                node.accounts.at(value.account).asked_bytes -= bytes;
                node.accounts.releaseAt(value.account, .asked);
            }
        };

        const link_tables = [_][]const u8{ "grafted_in", "grafted_out", "backoff" };

        const plain_tables = [_][]const u8{
            "known_id",
            "held_back",
            "held_groups",
            "probe_asks",
            "sampled_from",
            "plan_refused",
            "rsample_asked",
            "rsamples",
            "seen_ids",
            "ready_groups",
            "busy",
            "authing",
            "tied_of",
        };

        const set_tables = [_][]const u8{
            "linked",        "holders",       "claims",           "asked_parked",
            "probe_waiting", "joins_pending", "joins_announcing", "joins_unserved",
        };

        const charged_sets = .{
            .{ "standing", Charge.standing },
            .{ "routed_standing", Charge.routed_standing },
        };

        const hooked_tables = .{
            .{ "chunks", Hooks.chunk },
            .{ "last_resort_armed", Hooks.timer },
            .{ "retry_armed", Hooks.timer },
            .{ "sample_armed", Hooks.sampleWait },
            .{ "tied", Hooks.tie },
            .{ "rejected_ids", Hooks.rejectedId },
            .{ "named", Hooks.name },
            .{ "wanted_groups", Hooks.wanted },
            .{ "unwanted", Hooks.unwantedId },
            .{ "probe_waiting_of", Hooks.probeWaiting },
            .{ "probe_answers", Hooks.probeAnswer },
            .{ "reserved", Hooks.asked },
            .{ "serve_count", Hooks.served },
        };

        const other_steps = [_][]const u8{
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
            "verify_out",
            "gossip",
            "batches",
            "groups",
            "sent",
            "queues",
            "cancelled",
            "expiring",
        };

        const step_count = link_tables.len + plain_tables.len + set_tables.len + charged_sets.len +
            hooked_tables.len + other_steps.len;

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
            inline for (charged_sets) |charged| {
                if (step == at) return self.sweepChargedSets(charged[0], charged[1], budget);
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

        /// The most a step that is done whole or not at all costs: a
        /// gossip batch, or one peer's lanes and what it is owed.
        fn batchCost() u32 {
            return 1 + state.max_gossip_groups / 8;
        }

        fn queueCost(self: *const Self, peer: PeerId) u32 {
            const q = self.sends.queue.get(peer) orelse return 1;
            const items = q.len() + q.owed_single.len + q.owed_single_answers.len +
                self.sends.owed.count(peer) + self.sends.owed_answers.count(peer);
            return @intCast(1 + items / 8);
        }

        fn reclaimOther(self: *Self, comptime name: []const u8, budget: *u32, now: Timestamp) bool {
            const eql = std.mem.eql;
            const pass = &self.reclaim_pass;
            if (comptime eql(u8, name, "relations_out")) {
                return self.push_out.sweepPeers(.reclaim, budget, &self.linked);
            } else if (comptime eql(u8, name, "relations_in")) {
                return self.push_in.sweepPeers(.reclaim, budget, &self.linked);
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

                    fn keep(step: @This(), key: *const @FieldType(Self, "kept_parks").Key, kept: *state.Provider) bool {
                        if (step.now < kept.until and !step.node.keyGone(key)) return true;
                        step.node.accounts.releaseNode(key[0], .parks);
                        return false;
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
                            if (gone or node.peerGone(peer)) {
                                node.accounts.release(peer, .offers);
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
                    fn visit(node: *Self, waiting: *?HeldSample) void {
                        const held_sample = waiting.* orelse return;
                        if (!node.groupGone(&held_sample.group) and !node.groupGone(&held_sample.scope)) return;
                        waiting.* = null;
                        node.held_vacant += 1;
                    }
                };
                return pass.held_samples.step(&self.held_samples, budget, self, Step.visit);
            } else if (comptime eql(u8, name, "pending")) {
                const Step = struct {
                    fn keep(node: *Self, _: *const ChunkId, deferred: *Deferred) bool {
                        const open = node.slots.resolve(deferred.peer) != null;
                        if (open and !node.groupGone(&deferred.chunk.group)) return true;
                        Hooks.deferred(node, {}, deferred);
                        return false;
                    }
                };
                return self.pending.sweep(.reclaim, budget, self, Step.keep);
            } else if (comptime eql(u8, name, "unverified")) {
                // A job the host has stays for its verdict: it is in no
                // line.
                const Step = struct {
                    fn visit(node: *Self, waiting: *?u32) void {
                        const slot = waiting.* orelse return;
                        if (node.verify_jobs.buf[slot].state == .void) {
                            node.freeVoid(slot);
                            waiting.* = null;
                            return;
                        }
                        if (!node.staleJob(&node.verify_jobs.buf[slot])) return;
                        node.disposeUnverified(slot);
                        waiting.* = null;
                    }
                };
                return pass.unverified.step(&self.unverified, budget, self, Step.visit);
            } else if (comptime eql(u8, name, "verify_out")) {
                // A job the host has, of a connection that closed or a
                // record that is its group's no more, is cancelled.
                if (pass.jobs_cursor == 0) pass.jobs_dirty = false;
                while (pass.jobs_cursor < self.verify_jobs.len) : (pass.jobs_cursor += 1) {
                    if (budget.* == 0) return false;
                    budget.* -= 1;
                    const job = &self.verify_jobs.buf[pass.jobs_cursor];
                    if (job.state == .out and self.staleJob(job)) self.cancelJob(pass.jobs_cursor);
                }
                pass.jobs_cursor = 0;
                return true;
            } else if (comptime eql(u8, name, "gossip")) {
                const Step = struct {
                    fn keep(node: *Self, group: *const GroupId) bool {
                        return !node.groupGone(group);
                    }
                };
                return self.gossip_history.sweep(&pass.gossip_cursor, budget, self, Step.keep);
            } else if (comptime eql(u8, name, "batches")) {
                const Step = struct {
                    fn keep(node: *Self, entry: *const state.GroupBitmap) bool {
                        return !node.groupGone(&entry.group);
                    }
                };
                while (pass.batch_cursor < gossip_batch_count) : (pass.batch_cursor += 1) {
                    if (!pass.afford(budget, batchCost())) return false;
                    self.gossip_batches.buf[pass.batch_cursor].retain(self, Step.keep);
                }
                pass.batch_cursor = 0;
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
                const peers = self.sends.queue.capacity();
                while (pass.queue_cursor < peers) : (pass.queue_cursor += 1) {
                    const peer: PeerId = pass.queue_cursor;
                    if (!pass.afford(budget, self.queueCost(peer))) return false;
                    self.sends.clearCancelled(peer);
                }
                pass.queue_cursor = 0;
                return true;
            } else if (comptime eql(u8, name, "cancelled")) {
                return self.sends.sweepCancelled(budget, pass.lap + 1);
            } else if (comptime eql(u8, name, "expiring")) {
                const Step = struct {
                    fn keep(finished: u64, _: *const GroupId, clean_lap: *u64) bool {
                        return clean_lap.* > finished;
                    }
                };
                return self.expiring.sweep(.reclaim, budget, pass.lap + 1, Step.keep);
            } else @compileError("no reclaim step " ++ name);
        }

        /// A claim is a connection's: a gone claimant is neither probed nor
        /// counted. Our probe of it, not yet judged, gets no verdict, and
        /// our own repair is reconsidered at the duty's own time, at once
        /// if that has passed (seacast.md 4.6 `claims_close`). With no
        /// timer free the duty keeps its time, and the heartbeat's upkeep
        /// arms it (`rearmDuties`).
        fn claimantClosed(self: *Self, group: GroupId, record: *Group, now: Timestamp) void {
            record.probed = null;
            if (record.deferred != true or record.probe_ok != null) return;
            record.probe_ok = .none;
            if (record.probe) |index| _ = self.probe_asks.remove(.init(group, index));
            self.armRecord(group, record, @max(now, record.duty_at orelse now), now) catch {};
            assert(record.reconsider_at != null);
        }

        /// Runs the pass while `budget` lasts.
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

        /// The most units of budget a lap of the reclaim pass takes,
        /// whatever is put in the tables or taken out of them while it
        /// runs: every step goes forward over a table of a fixed size.
        pub fn reclaimLapCost(self: *const Self) u64 {
            var slots: u64 = 0;
            var steps: u64 = 0;
            inline for (link_tables ++ plain_tables ++ set_tables) |name| {
                slots += slotsOf(&@field(self, name));
                steps += 1;
            }
            inline for (charged_sets) |charged| {
                slots += slotsOf(&@field(self, charged[0]));
                steps += 1;
            }
            inline for (hooked_tables) |hooked| {
                slots += slotsOf(&@field(self, hooked[0]));
                steps += 1;
            }
            const maps = .{
                &self.push_out,   &self.push_in,         &self.pairs,    &self.kept_parks,
                &self.offers,     &self.tried,           &self.promises, &self.groups,
                &self.sends.sent, &self.sends.cancelled, &self.expiring, &self.pending,
            };
            inline for (maps) |map| {
                slots += slotsOf(map);
                steps += 1;
            }
            var cost = slots + slots / 64 + steps;
            cost += self.held_samples.capacity() + self.unverified.capacity() + self.verify_jobs.len;
            cost += self.gossip_history.windows.len * self.gossip_history.windows[0].capacity();
            cost += gossip_batch_count * batchCost();
            const q = &self.sends.queue.slots[0];
            const owed = 2 * (self.sends.owed.share + q.owed_single.capacity());
            cost += self.sends.queue.capacity() * (2 + (q.urgent.capacity() + q.normal.capacity() + owed) / 8);
            return cost;
        }

        fn slotsOf(table: anytype) u64 {
            const T = @TypeOf(table.*);
            if (@hasField(T, "map")) return table.map.cap;
            if (@hasField(T, "rows")) return table.rows.cap;
            if (@hasField(T, "values")) return table.values.cap;
            if (@hasField(T, "recs")) return table.recs.cap;
            if (@hasField(T, "sets")) return table.sets.rows.cap;
            return table.cap;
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
            if (self.leaving_count > 0) {
                var open = self.slots.iterator();
                while (open.next()) |entry| {
                    const slot = entry.slot;
                    if (slot.leaving_lap == 0 or slot.leaving_lap > pass.lap) continue;
                    const left = slot.leaving;
                    slot.leaving = @splat(0);
                    slot.leaving_lap = 0;
                    self.leaving_count -= 1;
                    // A JOIN that came meanwhile links the type again now.
                    for (left, 0..) |word, w| {
                        var types_left = collections.wordBits(w, word);
                        while (types_left.next()) |t| self.relinkNow(entry.peer, @intCast(t));
                    }
                }
            }
            pass.active = self.closing_count > 0 or !self.expiring.isEmpty() or
                !self.sends.cancelled.isEmpty() or self.leaving_count > 0 or pass.jobs_dirty;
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
        pub const relatedWord = relations_methods.relatedWord;

        const groups_methods = groups_mod.Methods(Self);
        pub const Decoded = groups_mod.Decoded;
        pub const onChunk = groups_methods.onChunk;
        pub const onChunkHead = groups_methods.onChunkHead;
        pub const onValidated = groups_methods.onValidated;
        pub const fill = groups_methods.fill;
        pub const deferChunk = groups_methods.deferChunk;
        pub const endTie = groups_methods.endTie;
        pub const tieLapsed = groups_methods.tieLapsed;
        pub const onAuthorityInstalled = groups_methods.onAuthorityInstalled;
        pub const tie = groups_methods.tie;
        pub const tiedToRoot = groups_methods.tiedToRoot;
        pub const onGroupsAuthenticated = groups_methods.onGroupsAuthenticated;
        pub const drainInstalls = groups_methods.drainInstalls;
        pub const dropTie = groups_methods.dropTie;
        pub const checkCompletion = groups_methods.checkCompletion;
        pub const interestSatisfied = groups_methods.interestSatisfied;
        pub const arm = groups_methods.arm;
        pub const armRecord = groups_methods.armRecord;
        pub const decodeInputs = groups_methods.decodeInputs;
        pub const startDecode = groups_methods.startDecode;
        pub const onDecoded = groups_methods.onDecoded;
        pub const openProven = groups_methods.openProven;
        pub const importStep = groups_methods.importStep;
        pub const tokenLive = groups_methods.tokenLive;
        pub const dropProvisional = groups_methods.dropProvisional;
        pub const provisionalJobDone = groups_methods.provisionalJobDone;
        pub const runAuth = groups_methods.runAuth;
        pub const retryReady = groups_methods.retryReady;
        pub const dropGroup = groups_methods.dropGroup;
        pub const dropDelivered = groups_methods.dropDelivered;
        pub const endGroup = groups_methods.endGroup;
        pub const expireGroups = groups_methods.expireGroups;

        const push_methods = push.Methods(Self);
        pub const suppressionScope = push_methods.suppressionScope;
        pub const tell = push_methods.tell;
        pub const tellStep = push_methods.tellStep;
        pub const runChores = push_methods.runChores;
        pub const sendHave = push_methods.sendHave;
        pub const holdingOf = push_methods.holdingOf;
        pub const haveBits = push_methods.haveBits;
        pub const forward = push_methods.forward;
        pub const choosePush = push_methods.choosePush;
        pub const holdingReleases = push_methods.holdingReleases;
        pub const guardFails = push_methods.guardFails;
        pub const notePush = push_methods.notePush;
        pub const announce = push_methods.announce;
        pub const announceServed = push_methods.announceServed;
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
        pub const settleFrameProbes = pull_methods.settleFrameProbes;
        pub const refundQueued = pull_methods.refundQueued;
        pub const refundAnswer = pull_methods.refundAnswer;
        pub const giveAnswer = pull_methods.giveAnswer;
        pub const runStanding = pull_methods.runStanding;
        pub const beyondStep = pull_methods.beyondStep;
        pub const dropOutsideStep = pull_methods.dropOutsideStep;
        pub const retryLedgerStep = pull_methods.retryLedgerStep;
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
        pub const noteWritten = pull_methods.noteWritten;
        pub const askQueuedFor = pull_methods.askQueuedFor;
        pub const holdGroup = pull_methods.holdGroup;
        pub const retryGroup = pull_methods.retryGroup;
        pub const noteProven = pull_methods.noteProven;
        pub const parked = pull_methods.parked;
        pub const lastResort = pull_methods.lastResort;
        pub const askParked = pull_methods.askParked;
        pub const closePromises = pull_methods.closePromises;
        pub const closeGroupPromises = pull_methods.closeGroupPromises;
        pub const chooseOne = pull_methods.chooseOne;
        pub const dropOutside = pull_methods.dropOutside;
        pub const serveStandingStep = pull_methods.serveStandingStep;
        pub const servedOf = pull_methods.servedOf;
        pub const dropBeyond = pull_methods.dropBeyond;
        pub const dropWantsBeyond = pull_methods.dropWantsBeyond;
        pub const unreliable = pull_methods.unreliable;
        pub const strikesOf = pull_methods.strikesOf;
        pub const strike = pull_methods.strike;
        pub const holdVerifying = pull_methods.holdVerifying;
        pub const endVerifying = pull_methods.endVerifying;

        const repair_methods = repair.Methods(Self);
        pub const onHolding = repair_methods.onHolding;
        pub const probeAnswer = repair_methods.probeAnswer;
        pub const settleProbe = repair_methods.settleProbe;
        pub const probeWaits = repair_methods.probeWaits;
        pub const probeClaimant = repair_methods.probeClaimant;
        pub const noteProbeArrival = repair_methods.noteProbeArrival;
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
        pub const roomToWait = repair_methods.roomToWait;
        pub const repairCutoff = repair_methods.repairCutoff;
        pub const armWait = repair_methods.armWait;
        pub const awaitsReply = repair_methods.awaitsReply;
        pub const endSampleFlight = repair_methods.endSampleFlight;
        pub const sampleWritten = repair_methods.sampleWritten;
        pub const wakeSamples = repair_methods.wakeSamples;
        pub const resample = repair_methods.resample;

        const gossip_methods = gossip.Methods(Self);
        pub const onHeartbeat = gossip_methods.onHeartbeat;
        pub const assertRelationKeys = gossip_methods.assertRelationKeys;
        pub const runUpkeep = gossip_methods.runUpkeep;
        pub const onPaceTick = gossip_methods.onPaceTick;
        pub const announceJoins = gossip_methods.announceJoins;
        pub const joinsDrained = gossip_methods.joinsDrained;
        pub const joinRefused = gossip_methods.joinRefused;
        pub const sendGossip = gossip_methods.sendGossip;
        pub const expireHeartbeatTtls = gossip_methods.expireHeartbeatTtls;
    };
}

test {
    _ = @import("node_test.zig");
}
