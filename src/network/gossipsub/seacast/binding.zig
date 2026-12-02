//! SEACAST on gossipsub's wires (seacast-bindings.md, "Lite"): owns the core
//! node, the buffers it holds and the chain's mirror, and tells the node what
//! gossipsub knows of each session.
//!
//! - A session is a core peer, under a core peer id of the binding's own: the
//!   node clears a closed peer's id over later `advance` calls, so there are
//!   twice as many ids as sessions and an id is reused oldest first.
//! - A peer's subscription to the segment topic is its JOIN, its unsubscription
//!   its leave (seacast-bindings.md 0).
//! - The relation of the payload type with a peer is the topic's mesh: the peer
//!   is meshed and subscribed (`TypeParams.host_relations`).
//!
//! - A gossipsub RPC is one frame of the node's, handed over in parts
//!   (`Node.onFramePart`): a chunk, offers and asks as their items arrive, and
//!   every holding at the frame's end, after the asks, with the `last` flag. The
//!   holdings of an RPC are kept until then, those of one group as one: the node
//!   adds a holding to what it has of the peer, so their union is what it takes.
//!
//! - The node's entries leave by gossipsub's out stream, one at a time
//!   (`writeBegin`, `writeNext`). An entry `Node.nextToSend` gave is committed
//!   (`seacast.host` "Writes"): it is encoded at once into the session's frame
//!   buffer, its asks kept where they do not all fit, and is on the wire whole
//!   before its deadline or its peer is disconnected from the node
//!   (`writeAborted`), which is all a missed deadline costs the peer.
//!
//! - Offers leave in few RPCs: a peer asks on the offers of so many RPCs a
//!   heartbeat and holds back the rest (`offer_rpcs_per_heartbeat`). The
//!   offers of an entry past that many wait, a group's as one, and go out
//!   together after the next heartbeat (`heartbeat`, `Offers`).
//!
//! - Proofs the codec defers, level 2 and the encoding of a body this node
//!   publishes are jobs (`jobs.zig`), one at a time. The network thread starts
//!   a job, takes the slots its result needs from the pool, and gives the
//!   result to the node; the executor runs the steps between. A job the node
//!   cancels is acknowledged once its phase has stopped. A decoded body leaves
//!   by `nextBody` and is the binding's until `bodyDone`.
//!
//! - The segment topic follows the chain's fork digest (`Params.later`): at a
//!   boundary's first slot the groups of the topic left are ended, and once the
//!   job at hand has stopped the codec, the policy and the topic are the next
//!   boundary's, and every session joins again by what gossipsub holds of it on
//!   that topic (`takeResync`). A body the application still has is a message
//!   of the topic it was decoded on, whatever the binding follows by then.
//!
//! Everything is allocated in `create`. The binding keeps no allocator.
//!
//! The node's clock is the binding's: every call into the node bears the
//! latest time any caller gave, so a hook that knows the time only to the
//! millisecond never turns the node's clock back.

const std = @import("std");
const seacast = @import("seacast");
const chain_mirror = @import("chain_mirror.zig");
const config_mod = @import("config.zig");
const control = @import("control.zig");
const envelope = @import("envelope.zig");
const frame_pool = @import("frame_pool.zig");
const jobs = @import("jobs.zig");
const wire = @import("wire.zig");
const PeerRef = @import("../peer_book.zig").Ref;
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;
const topic_mod = @import("../topic.zig");
const active_send = @import("../active_send.zig");
const DevnetFirstSeenDomain = @import("devnet_domain.zig").DevnetFirstSeenDomain;
const time = @import("../../time.zig");
const timing = @import("../../metrics/timing.zig");
const topics_max = @import("../topic_policy.zig").boundary_max;
const Schedule = @import("../../schedule.zig").Schedule;

const assert = std.debug.assert;
const Allocator = std.mem.Allocator;
const ChainMirror = chain_mirror.ChainMirror;
const FramePool = frame_pool.FramePool;
const NodeId = seacast.NodeId;
const PeerId = seacast.PeerId;
const Timestamp = seacast.Timestamp;
const payload = seacast.eth.payload;
const segment = seacast.codec.segment;

pub const Buffer = frame_pool.Buffer;
pub const PayloadCodec = payload.Codec(Buffer, ChainMirror);
pub const Policy = payload.Policy(ChainMirror);

/// The payload's domain, by the operator's choice.
pub const Domain = union(config_mod.Domain) {
    committed: payload.Domain(ChainMirror),
    devnet_first_seen: DevnetFirstSeenDomain,

    pub fn authenticate(self: *Domain, group: *const seacast.GroupId, header_id: *const seacast.Bytes32, group_context: []const u8) seacast.ValidationResult {
        return switch (self.*) {
            inline else => |*domain| domain.authenticate(group, header_id, group_context),
        };
    }

    pub fn authenticable(self: *const Domain, group: *const seacast.GroupId) bool {
        return switch (self.*) {
            inline else => |*domain| domain.authenticable(group),
        };
    }

    pub fn deadline(self: *const Domain, group: *const seacast.GroupId, group_context: []const u8) seacast.host.Deadline {
        return switch (self.*) {
            inline else => |*domain| domain.deadline(group, group_context),
        };
    }
};

/// The payload's codec. `devnet_first_seen`: no block commits a group, so a copy waits for
/// none: what the frame says of itself is all of level 1 but the proof, and the domain
/// admits the group.
pub const Codec = struct {
    inner: PayloadCodec,
    awaits_blocks: bool,
    mirror: *ChainMirror,

    pub const Chunk = PayloadCodec.Chunk;

    pub fn shape(self: *const Codec, chunk: *const Chunk) ?seacast.Shape {
        return self.inner.shape(chunk);
    }

    pub fn check(self: *const Codec, chunk: *const Chunk) seacast.host.Check {
        const told = self.inner.check(chunk);
        if (told == .@"defer" and !self.awaits_blocks) return .accept;
        return told;
    }

    pub fn checkProof(self: *Codec, chunk: *const Chunk) seacast.ValidationResult {
        const told = self.inner.checkProof(chunk);
        if (told == .accept) self.mirror.markProven(&chunk.group.key);
        return told;
    }

    pub fn headerId(self: *const Codec, chunk: *const Chunk) seacast.Bytes32 {
        return self.inner.headerId(chunk);
    }

    pub fn context(self: *const Codec, chunk: *const Chunk) []const u8 {
        return self.inner.context(chunk);
    }

    pub fn wireSize(self: *const Codec, chunk: *const Chunk, first_of_group: bool) usize {
        return self.inner.wireSize(chunk, first_of_group);
    }

    pub fn maxFrameLen(self: *const Codec, t: seacast.TypeId) ?usize {
        return self.inner.maxFrameLen(t);
    }
};

pub const Catalog = seacast.Catalog(Codec, Domain, Policy);
pub const Node = seacast.Node(Buffer, Catalog);

const object_type = payload.payload_type;
const family: seacast.FamilyId = 0;
const colour: seacast.Colour = 0;
const no_session: u16 = std.math.maxInt(u16);
/// Frame slots beyond what the node keeps: a frame being received and one being published.
const frames_in_flight: u32 = 2;
/// The groups whose holdings of one RPC are kept until its end: more than a peer holds
/// chunks of at one time.
pub const frame_holdings: usize = 8;
/// Blocks installed or removed that the node had no room for (`seacast.host` "Installs and
/// ends"): made again when an `advance` answers `refused`.
const chores_max: usize = 8;

/// How often a job that waits for slots, or for room in the node, is looked at again
/// where a waker tells of a worker's result: what frees either is this thread's own doing,
/// and the next turn takes it up before this is due.
const job_wait_ms: u64 = 50;

/// Bodies this node publishes that wait for the job before them. However many there
/// are, one body slot is not theirs: a decode ahead of them in the line never waits for
/// a slot they hold.
const publishes_max: usize = 2;
/// Turns a publisher's encoded group waits for frame slots before it is given up.
const encode_tries_max: u32 = 4096;

/// The session's frame buffer an entry is encoded into.
pub const write_bytes: usize = active_send.small_frame_bytes;
pub const WriteBuffer = [write_bytes]u8;

/// A run of whole RPC frames in a session's frame buffer.
pub const Segment = struct { start: u32, end: u32 };

/// The IHAVE RPCs with offers written to one peer between two heartbeats of this node.
/// A peer counts them by its own heartbeat, which spans two of ours at most, and asks
/// on the offers of the first ten: go-libp2p-pubsub `GossipSubMaxIHaveMessages` = 10 as
/// Prysm runs it (`MaxIHaveMessages` of its SEACAST node, at a 700 ms heartbeat), and
/// seacast-rs `max_ihave_messages` = 128. What it gets past them it holds back a heartbeat.
pub const offer_rpcs_per_heartbeat: u8 = 5;
/// The groups whose offers wait for the next heartbeat at one time.
pub const offers_held_max: usize = frame_holdings;

const ihave_rpc_max: usize = 32 + 2 + topic_mod.topic_max_len + (seacast.max_entry_control + offers_held_max) * (3 + control.string_max);
const idontwant_rpc_max: usize = 32 + seacast.max_entry_control * (3 + control.string_max);

comptime {
    // A chunk, every offer and every holding of an entry fit the buffer together, with room
    // for a frame of asks: only an entry's asks ever wait for a later fill.
    assert(wire.chunk_rpc_max + ihave_rpc_max + idontwant_rpc_max + 4096 <= write_bytes);
}

/// A segment topic of a later fork digest, and the whole payload's topic beside it.
pub const Later = struct {
    /// The first slot of the topic's boundary.
    start_slot: u64,
    topic: u16,
    topic_name: []const u8,
    fork_digest: seacast.ForkDigest,
    payload_topic: u16,
    payload_topic_name: []const u8,
};

/// What an installed block's bid commits of its payload's segments. `none`: the bid
/// carries no descriptor, as the Gloas and Heze bids do: under the `committed` domain no
/// group of the block is authentic.
pub const Commitment = union(enum) {
    none,
    group_id: seacast.Bytes32,
};

pub const Params = struct {
    /// Gossipsub's session rows.
    sessions: u16,
    /// The segment topic's ordinal and name.
    topic: u16,
    topic_name: []const u8,
    fork_digest: seacast.ForkDigest,
    /// The longest execution payload envelope of the topic's fork, and of those in `later`.
    body_bytes: u32,
    /// The whole payload's topic of the same fork, which a decoded body is a message of.
    payload_topic: u16,
    payload_topic_name: []const u8,
    /// Host entropy, told to nobody.
    seed: u64,
    /// Called from the job worker's thread when a result waits. Null: the network thread
    /// polls (`Config.job_poll_ms`).
    waker: ?jobs.Waker = null,
    /// The topics of the boundaries after the first's, by `start_slot`, each later than the last.
    later: []const Later = &.{},
};

pub const Counters = struct {
    peers_opened: u64 = 0,
    peers_closed: u64 = 0,
    /// Sessions that waited for a core peer id.
    peers_deferred: u64 = 0,
    ids_retired: u64 = 0,
    joins: u64 = 0,
    leaves: u64 = 0,
    relations_added: u64 = 0,
    relations_removed: u64 = 0,
    relations_refused: u64 = 0,
    /// Penalties the node raised, by reason.
    penalties: [@typeInfo(seacast.PenaltyReason).@"enum".fields.len]u64 = @splat(0),
    unreachable_reports: u64 = 0,
    buffers_released: u64 = 0,
    chunks_received: u64 = 0,
    chunks_kept: u64 = 0,
    /// Segment messages that are no chunk: over a frame's size, not snappy, or not a `Chunk`.
    chunks_malformed: u64 = 0,
    /// Chunks dropped for want of a free slot or of a core peer id.
    chunks_refused: u64 = 0,
    offers_received: u64 = 0,
    wants_received: u64 = 0,
    holdings_received: u64 = 0,
    /// Holdings of an RPC past the groups kept until its end.
    holdings_dropped: u64 = 0,
    unwanted_noted: u64 = 0,
    /// Control IDs on the segment topic that are no string this node reads.
    strings_ignored: u64 = 0,
    /// RPCs whose parts were settled when the next began: reset or abandoned before their end.
    frames_abandoned: u64 = 0,
    /// Penalties for a peer whose row the score table holds no more.
    penalties_stale: u64 = 0,
    chores_dropped: u64 = 0,
    entries_taken: u64 = 0,
    /// Entries that are whole on the wire.
    entries_written: u64 = 0,
    /// Entries with nothing gossipsub writes: a JOIN, or holdings for a session that has no IDONTWANT.
    entries_silent: u64 = 0,
    chunks_sent: u64 = 0,
    chunk_bytes_sent: u64 = 0,
    offers_sent: u64 = 0,
    /// Offers that waited for a heartbeat: counted again in `offers_sent` once written.
    offers_held: u64 = 0,
    wants_sent: u64 = 0,
    holdings_sent: u64 = 0,
    holdings_unsent: u64 = 0,
    /// Entries committed and not written whole: their peer was disconnected from the node.
    writes_aborted: u64 = 0,
    proofs_checked: u64 = 0,
    decodes_started: u64 = 0,
    /// Groups that passed level 2 and whose body the node took.
    decodes_taken: u64 = 0,
    /// Groups that failed level 2, or whose body is none this node takes.
    decodes_failed: u64 = 0,
    decodes_stale: u64 = 0,
    jobs_cancelled: u64 = 0,
    /// Turns a job waited for slots or for room in the node.
    job_waits: u64 = 0,
    publishes_queued: u64 = 0,
    /// Bodies not published as chunks: no envelope, no slot, or the node had no room.
    publishes_refused: u64 = 0,
    published: u64 = 0,
    bodies_delivered: u64 = 0,
    /// Decoded bodies that had come whole on the payload's topic before.
    bodies_duplicate: u64 = 0,
    bodies_rejected: u64 = 0,
    bodies_ignored: u64 = 0,
    /// Decoded bodies the application gave no verdict on by their deadline.
    bodies_expired: u64 = 0,
    /// Times the application had no room for a decoded body, which waits.
    bodies_deferred: u64 = 0,
    topic_switches: u64 = 0,
    /// Turns that left a session's input unread and held the node's timers for it.
    timer_holds: u64 = 0,
};

/// What became of a segment message.
pub const ChunkVerdict = enum {
    /// The node keeps the chunk's buffer.
    kept,
    /// A chunk the node did not keep: a duplicate, one refused or one deferred elsewhere.
    dropped,
    /// Not a chunk: the sender's fault.
    malformed,
    /// No slot, or no core peer id: nobody's fault.
    refused,
};

/// A penalty the node raised, for the peer's score.
pub const Penalised = struct {
    /// Null: the peer's connection closed and its id was taken since.
    ref: ?PeerRef,
    reason: seacast.PenaltyReason,
};

const Frame = struct {
    /// A part of the RPC at hand was given to the node.
    touched: bool = false,
    result: seacast.FrameResult = .{},
    holdings: [frame_holdings]seacast.Have = undefined,
    holdings_len: u8 = 0,
};

/// The entry a session is writing.
pub const Write = struct {
    active: bool = false,
    /// The asks not yet encoded: the indices still set.
    wants: seacast.InlineVec(seacast.Want, seacast.max_entry_control) = .{},
    deadline_ms: u64 = 0,
};

/// What a session was offered since the last heartbeat, and the offers that wait for the next.
pub const Offers = struct {
    rpcs: u8 = 0,
    held: [offers_held_max]seacast.Have = undefined,
    held_len: u8 = 0,

    fn budget(self: *const Offers) bool {
        return self.rpcs < offer_rpcs_per_heartbeat;
    }

    /// Keeps `have` with what is held of its group. False: no room for another group.
    fn hold(self: *Offers, have: *const seacast.Have) bool {
        assert(have.offer);
        for (self.held[0..self.held_len]) |*held| {
            if (!held.group.eql(&have.group)) continue;
            for (&held.bits.words, have.bits.words) |*word, told| word.* |= told;
            return true;
        }
        if (self.held_len == offers_held_max) return false;
        self.held[self.held_len] = have.*;
        self.held_len += 1;
        return true;
    }
};

pub const Begun = union(enum) {
    /// The entry's first frames, to write whole.
    segment: Segment,
    /// An entry was taken that writes nothing: the next may be asked for.
    silent,
    /// The node looked at its bound of items: ask again.
    again,
    /// Nothing waits for the peer, or it waits for the window.
    idle,
};

const JobStage = enum {
    idle,
    /// The executor runs a phase.
    running,
    /// The solve phase is done and the result's slots are not all taken yet.
    slots,
    /// The node had no room for the result.
    answering,
};

const Publish = struct {
    body: Buffer,
    named: payload.Context,
};

/// A decoded body, level 2 passed, for the application's level 3.
pub const Body = struct {
    token: seacast.types.DeliveryToken,
    buffer: Buffer,
    /// Its message ID on the whole payload's topic.
    id: [payload.content_id_bytes]u8,
    /// Not known to have come whole before: shown by `nextBody`, and a whole copy is its
    /// duplicate until its verdict (`awaitsVerdict`).
    ready: bool = false,
    /// The whole payload's topic the body is a message of.
    topic: u16 = 0,
    /// The sessions that sent the message whole while its verdict was awaited.
    whole_from: SessionSet = .initEmpty(),
    /// When the application's verdict is awaited no more (`expireBodies`). Zero: no end.
    deadline_ms: u64 = 0,

    pub fn bytes(self: *const Body) []const u8 {
        return self.buffer.bytes();
    }
};

pub const SessionSet = std.StaticBitSet(@import("../constants.zig").peers_cap);

pub const BodyVerdict = enum { accepted, rejected, ignored, duplicate, expired };

const DecodedId = struct {
    buffer: Buffer,
    id: [payload.content_id_bytes]u8,
    /// The whole payload's topic when the body was decoded.
    topic: u16,
};

const Topic = struct {
    start_slot: u64,
    topic: u16,
    payload_topic: u16,
    fork_digest: seacast.ForkDigest,
    name: [topic_mod.topic_max_len]u8 = undefined,
    name_len: u8 = 0,
    payload_name: [topic_mod.topic_max_len]u8 = undefined,
    payload_name_len: u8 = 0,
};

const Chore = union(enum) {
    authority: seacast.Bytes32,
    authenticated: seacast.GroupId,
    ended: seacast.GroupId,
};

const Slot = struct {
    open: bool = false,
    core: ?PeerId = null,
    handle: seacast.GenerationPeerId = .{ .value = 0 },
    ref: PeerRef = .{ .index = 0, .generation = 0 },
    node_id: NodeId = @splat(0),
    want_joined: bool = false,
    want_meshed: bool = false,
    joined: bool = false,
    related: bool = false,
    /// The node was told the session's writer is busy: its out stream takes no entry.
    blocked: bool = false,

    fn settled(self: *const Slot) bool {
        if (!self.open) return self.core == null;
        if (self.core == null or self.joined != self.want_joined) return false;
        return self.related == (self.want_joined and self.want_meshed);
    }
};

/// The most chunks of a group whose body is at most `body_bytes` (seacast-lite.md 1).
/// A body the code holds, of at most `max_chunks / 2` units, is `K` data chunks and as
/// many of parity. A longer one is cut plain: its compression at the unit, which snappy
/// grows by a sixth at most, or the body itself where that is more than a group names.
pub fn maxIndices(body_bytes: u32) u32 {
    const units: usize = @max(1, std.math.divCeil(usize, body_bytes, segment.unit) catch unreachable);
    const coded_units: usize = segment.max_chunks / 2;
    const coded: usize = 2 * @as(usize, @min(units, coded_units));
    if (units <= coded_units) return @intCast(coded);
    const compressed = seacast.codec.snappy.maxCompressedLen(body_bytes);
    const plain: usize = @min(std.math.divCeil(usize, compressed, segment.unit) catch unreachable, segment.max_plain_chunks);
    return @intCast(@max(coded, plain));
}

pub const Sizes = struct {
    core_ids: u32,
    node: seacast.NodeConfig,
    type_params: seacast.TypeParams,
    mirror: chain_mirror.Config,
    pool: frame_pool.Config,

    pub fn of(config: *const config_mod.Config, params: *const Params) error{InvalidLimits}!Sizes {
        try config.validate();
        if (params.sessions == 0 or params.body_bytes == 0 or params.topic_name.len == 0) return error.InvalidLimits;
        if (params.topic_name.len > topic_mod.topic_max_len or params.later.len > topics_max) return error.InvalidLimits;
        var began: u64 = 0;
        for (params.later) |*next| {
            if (next.start_slot <= began) return error.InvalidLimits;
            if (next.topic_name.len == 0 or next.topic_name.len > topic_mod.topic_max_len) return error.InvalidLimits;
            if (next.payload_topic_name.len == 0 or next.payload_topic_name.len > topic_mod.topic_max_len) return error.InvalidLimits;
            began = next.start_slot;
        }
        const core_ids = 2 * @as(u32, params.sessions);
        var type_params = payload.payloadParams();
        type_params.max_indices = maxIndices(params.body_bytes);
        type_params.max_groups_per_slot = config.groups_per_slot;
        if (@as(u64, config.write_timeout_ms) * std.time.ns_per_ms > type_params.promise / 2) return error.InvalidLimits;
        if (@as(u64, config.timer_hold_ms) * std.time.ns_per_ms > type_params.promise / 2) return error.InvalidLimits;
        const mirror: chain_mirror.Config = .{
            .clock = config.clock,
            .mode = config.domain,
            .peers = core_ids,
            .live_slots = config.live_slots,
            .groups_per_slot = config.groups_per_slot,
        };
        try mirror.validate();

        const hash_seed = std.hash.Wyhash.hash(params.seed, "seacast tables");
        var node: seacast.NodeConfig = .{
            .hash_seed = if (hash_seed == 0) 1 else hash_seed,
            .seed = std.hash.Wyhash.hash(params.seed, "seacast draws"),
            .instance = @max(1, std.hash.Wyhash.hash(params.seed, "seacast instance")),
            .uplink_bps = config.uplink_bps,
        };
        // The node's tables for this deployment: one type of one family and one colour,
        // `groups` live groups of `max_indices` chunks, `core_ids` peers.
        const cap = &node.capacities;
        cap.max_peers = core_ids;
        cap.fill_quorum = @as(usize, params.sessions) / 2 + 1;
        cap.sizeFor(&.{.{ .params = &type_params, .count = 1 }}, mirror.trackedSlots());
        const groups = cap.max_groups;
        const pairs = std.math.mul(usize, core_ids, groups) catch return error.InvalidLimits;
        // A peer and a group: every peer on every live group, and no more.
        cap.max_pairs = pairs;
        cap.max_owed_pairs = pairs;
        // The one relation the type has (`Policy.families` times `m`).
        cap.max_relation_keys = type_params.m;
        cap.max_queue_entries_per_peer = config.queue_entries;
        // A group of one chunk is owed in a ring: one place a live group.
        cap.max_owed_single_per_peer = groups;
        cap.max_asks = @max(cap.max_asks, cap.max_stored_chunks);
        // A peer names the live groups, and as many again it is ahead on.
        node.max_pending_groups = 2 * groups;
        cap.max_deferred_chunks = config.deferred_chunks;
        cap.max_unverified_chunks = config.unverified_chunks;
        cap.max_deliveries = config.body_slots;

        // A slot for every frame the node may keep, and one a frame being received and
        // one a job writes. `large` holds one group of any shape whole; the rest are of
        // the unit's size, and a unit's frame takes a large slot when none is free.
        const resident = cap.max_stored_chunks + cap.max_deferred_chunks + cap.max_unverified_chunks + frames_in_flight;
        const large: usize = type_params.max_indices;
        if (resident <= large) return error.InvalidLimits;
        const pool: frame_pool.Config = .{
            .frame_slots = std.math.cast(u32, resident - large) orelse return error.InvalidLimits,
            .large_slots = std.math.cast(u32, large) orelse return error.InvalidLimits,
            .body_slots = config.body_slots,
            .body_bytes = params.body_bytes,
        };
        try pool.validate();
        return .{ .core_ids = core_ids, .node = node, .type_params = type_params, .mirror = mirror, .pool = pool };
    }
};

pub const Binding = struct {
    config: config_mod.Config,
    topic: u16,
    node: Node,
    pool: FramePool,
    mirror: ChainMirror,
    codec: Codec,
    domain: Domain,
    policy: Policy,
    slots: []Slot,
    /// The core peer ids no session has, oldest released first.
    free_ids: []PeerId,
    free_head: usize = 0,
    free_len: usize,
    session_of: []u16,
    /// By core peer id: the connection that has it, or had it last, and its score row.
    handles: []seacast.GenerationPeerId,
    refs: []PeerRef,
    frames: []Frame,
    writes: []Write,
    offers: []Offers,
    topic_name: [topic_mod.topic_max_len]u8 = undefined,
    topic_len: u8 = 0,
    payload_topic: u16,
    /// Hashes a body as a message of the whole payload's topic.
    whole: PayloadCodec,
    bench: jobs.Bench,
    job_stage: JobStage = .idle,
    /// The node awaits the job at hand no more.
    job_cancel: bool = false,
    job_ack: ?seacast.Cancelled = null,
    /// Proofs of the batch at hand the node cancelled.
    proof_acks: [jobs.verify_batch]seacast.types.JobToken = undefined,
    proof_acks_len: usize = 0,
    /// A decode's body slot, or the body an encode reads: the binding's.
    job_body: ?Buffer = null,
    job_pinned: u32 = 0,
    job_tries: u32 = 0,
    publishes: [publishes_max]Publish = undefined,
    publishes_len: usize = 0,
    /// Bodies the node holds for delivery, with the ID their decode computed.
    decoded: []DecodedId,
    decoded_len: usize = 0,
    bodies: []Body,
    bodies_len: usize = 0,
    chores: [chores_max]Chore = undefined,
    chores_len: usize = 0,
    /// The topics of the boundaries to come, and how many of them were taken up.
    later: []Topic,
    later_at: usize = 0,
    /// A boundary began and its topic waits for the job at hand to stop.
    switch_due: bool = false,
    /// The topic changed: gossipsub tells again what it holds of each session.
    resync: bool = false,
    /// A waker tells of a worker's result: the network thread does not poll for it.
    woken: bool = false,
    job_began_ns: Timestamp = 0,
    decode_time: timing.Duration = .{},
    /// What `create` took of its allocator, the worker's stack apart.
    allocated_bytes: usize = 0,
    clock_ns: Timestamp = 0,
    /// The time the node's timers were last fired to.
    timers_ns: Timestamp = 0,
    /// When the turns that left input unread began to hold the timers.
    held_since_ns: ?Timestamp = null,
    /// The wall slot the node's period was last begun in (`Node.resetPeriod`).
    period_slot: ?u64 = null,
    started: bool = false,
    /// `advance` left work of the node's for the next turn.
    more: bool = false,
    /// A session's state is not yet the node's: `advance` tries again.
    unsettled: bool = false,
    counters: Counters = .{},

    pub fn create(backing: Allocator, config: *const config_mod.Config, params: Params) (Allocator.Error || error{InvalidLimits})!*Binding {
        const sizes = try Sizes.of(config, &params);
        var counting: CountingAllocator = .{ .backing = backing };
        const allocator = counting.allocator();
        const self = try allocator.create(Binding);
        errdefer allocator.destroy(self);
        self.config = config.*;
        self.topic = params.topic;
        self.clock_ns = 0;
        self.timers_ns = 0;
        self.held_since_ns = null;
        self.period_slot = null;
        self.started = false;
        self.more = false;
        self.unsettled = false;
        self.counters = .{};
        self.chores_len = 0;
        self.payload_topic = params.payload_topic;
        self.job_stage = .idle;
        self.job_cancel = false;
        self.job_ack = null;
        self.proof_acks_len = 0;
        self.job_body = null;
        self.job_pinned = 0;
        self.job_tries = 0;
        self.publishes_len = 0;
        self.decoded_len = 0;
        self.bodies_len = 0;
        self.later_at = 0;
        self.switch_due = false;
        self.resync = false;
        self.woken = params.waker != null and config.executor == .worker;
        self.job_began_ns = 0;
        self.decode_time = .{};

        self.pool = try FramePool.init(allocator, sizes.pool);
        errdefer self.pool.deinit(allocator);
        self.mirror = try ChainMirror.init(allocator, sizes.mirror);
        errdefer self.mirror.deinit(allocator);
        self.slots = try allocator.alloc(Slot, params.sessions);
        errdefer allocator.free(self.slots);
        @memset(self.slots, .{});
        self.free_ids = try allocator.alloc(PeerId, sizes.core_ids);
        errdefer allocator.free(self.free_ids);
        for (self.free_ids, 0..) |*id, index| id.* = index;
        self.free_head = 0;
        self.free_len = sizes.core_ids;
        self.session_of = try allocator.alloc(u16, sizes.core_ids);
        errdefer allocator.free(self.session_of);
        @memset(self.session_of, no_session);
        self.handles = try allocator.alloc(seacast.GenerationPeerId, sizes.core_ids);
        errdefer allocator.free(self.handles);
        @memset(self.handles, .{ .value = std.math.maxInt(u64) });
        self.refs = try allocator.alloc(PeerRef, sizes.core_ids);
        errdefer allocator.free(self.refs);
        @memset(self.refs, .{ .index = 0, .generation = 0 });
        self.frames = try allocator.alloc(Frame, params.sessions);
        errdefer allocator.free(self.frames);
        @memset(self.frames, .{});
        self.writes = try allocator.alloc(Write, params.sessions);
        errdefer allocator.free(self.writes);
        @memset(self.writes, .{});
        self.offers = try allocator.alloc(Offers, params.sessions);
        errdefer allocator.free(self.offers);
        @memset(self.offers, .{});
        self.topic_len = @intCast(params.topic_name.len);
        @memcpy(self.topic_name[0..self.topic_len], params.topic_name);
        self.later = try allocator.alloc(Topic, params.later.len);
        errdefer allocator.free(self.later);
        for (self.later, params.later) |*kept, *next| {
            kept.* = .{ .start_slot = next.start_slot, .topic = next.topic, .payload_topic = next.payload_topic, .fork_digest = next.fork_digest };
            kept.name_len = @intCast(next.topic_name.len);
            @memcpy(kept.name[0..kept.name_len], next.topic_name);
            kept.payload_name_len = @intCast(next.payload_topic_name.len);
            @memcpy(kept.payload_name[0..kept.payload_name_len], next.payload_topic_name);
        }

        self.decoded = try allocator.alloc(DecodedId, sizes.node.capacities.max_deliveries);
        errdefer allocator.free(self.decoded);
        self.bodies = try allocator.alloc(Body, config.body_slots);
        errdefer allocator.free(self.bodies);

        self.codec = .{ .inner = .init(&self.mirror, params.topic_name), .awaits_blocks = config.domain == .committed, .mirror = &self.mirror };
        self.codec.inner.proofs_deferred = config.defer_proofs;
        self.whole = .init(&self.mirror, params.payload_topic_name);
        self.policy = .init(&self.mirror, params.fork_digest);
        self.policy.type_params = sizes.type_params;
        self.domain = switch (config.domain) {
            .committed => .{ .committed = .{ .chain = &self.mirror } },
            .devnet_first_seen => .{ .devnet_first_seen = .{ .chain = &self.mirror } },
        };
        self.node = try Node.init(allocator, sizes.node);
        errdefer self.node.deinit(allocator);
        self.bench.init(allocator, .{
            .max_indices = sizes.type_params.max_indices,
            .stepped = if (config.executor == .stepped) config.job_steps else null,
            .waker = params.waker,
        }, &self.codec.inner, &self.whole) catch |err| switch (err) {
            error.OutOfMemory => return error.OutOfMemory,
            else => return error.InvalidLimits,
        };
        self.allocated_bytes = counting.bytes;
        return self;
    }

    /// Shuts down in the node's order (`seacast.host` "Shutdown"): the worker stops, the
    /// jobs the node cancelled are acknowledged, and every buffer is taken back. Then
    /// everything is freed.
    pub fn destroy(self: *Binding, allocator: Allocator) void {
        self.bench.stop();
        const cap = &self.node.config.capacities;
        for (0..cap.max_unverified_chunks + cap.max_groups + 2) |_| {
            const cancelled = self.node.popCancelled() orelse break;
            _ = self.node.onCancelled(cancelled);
        } else unreachable;
        if (self.job_ack) |cancelled| _ = self.node.onCancelled(cancelled);
        for (self.proof_acks[0..self.proof_acks_len]) |token| _ = self.node.onCancelled(.{ .verify = token });
        self.releaseJob();
        for (self.publishes[0..self.publishes_len]) |*waiting| self.pool.release(waiting.body);
        for (self.bodies[0..self.bodies_len]) |*body| self.pool.release(body.buffer);
        for (0..self.pool.slotTotal() + 1) |_| {
            const buffer = self.node.drainBuffer() orelse break;
            self.pool.release(buffer);
        } else unreachable;
        assert(self.pool.freeTotal() == self.pool.slotTotal());
        self.bench.deinit(allocator);
        self.node.deinit(allocator);
        allocator.free(self.bodies);
        allocator.free(self.decoded);
        allocator.free(self.later);
        allocator.free(self.offers);
        allocator.free(self.writes);
        allocator.free(self.frames);
        allocator.free(self.refs);
        allocator.free(self.handles);
        allocator.free(self.session_of);
        allocator.free(self.free_ids);
        allocator.free(self.slots);
        self.mirror.deinit(allocator);
        self.pool.deinit(allocator);
        allocator.destroy(self);
    }

    pub fn catalog(self: *Binding) Catalog {
        return .{ .codec = &self.codec, .domain = &self.domain, .policy = &self.policy };
    }

    fn stamp(self: *Binding, now_ns: Timestamp) Timestamp {
        self.clock_ns = @max(self.clock_ns, now_ns);
        return self.clock_ns;
    }

    fn popFreeId(self: *Binding) ?PeerId {
        if (self.free_len == 0) return null;
        const id = self.free_ids[self.free_head];
        self.free_head = (self.free_head + 1) % self.free_ids.len;
        self.free_len -= 1;
        return id;
    }

    fn pushFreeId(self: *Binding, id: PeerId) void {
        assert(self.free_len < self.free_ids.len and id < self.session_of.len);
        self.free_ids[(self.free_head + self.free_len) % self.free_ids.len] = id;
        self.free_len += 1;
    }

    /// A core peer id the node takes a connection under. An id the node is
    /// still clearing goes to the back of the line; one that has had every
    /// connection its generations tell apart is never offered again.
    fn connect(self: *Binding, slot: *Slot, session: u16, now_ns: Timestamp) bool {
        assert(slot.open and slot.core == null);
        for (0..self.free_len) |_| {
            const id = self.popFreeId().?;
            assert(self.session_of[@intCast(id)] == no_session);
            self.mirror.setNodeId(id, slot.node_id);
            const handle = self.node.connectPeer(id, true, now_ns, self.catalog()) catch |err| switch (err) {
                error.PeerClosing => {
                    self.pushFreeId(id);
                    continue;
                },
                error.PeerRetired => {
                    self.counters.ids_retired +|= 1;
                    continue;
                },
            };
            slot.core = id;
            slot.handle = handle;
            self.handles[@intCast(id)] = slot.handle;
            self.refs[@intCast(id)] = slot.ref;
            self.session_of[@intCast(id)] = session;
            return true;
        }
        return false;
    }

    fn reconcile(self: *Binding, session: u16, now_ns: Timestamp) void {
        const slot = &self.slots[session];
        if (!slot.open) return;
        defer self.unsettled = self.unsettled or !slot.settled();
        if (slot.core == null and !self.connect(slot, session, now_ns)) return;
        const core = slot.core.?;
        const want_related = slot.want_joined and slot.want_meshed;
        if (slot.related and !want_related) {
            self.node.relationRemoved(core, object_type, family, colour);
            slot.related = false;
            self.counters.relations_removed +|= 1;
        }
        if (slot.joined and !slot.want_joined) {
            self.node.onLeave(slot.handle, object_type);
            slot.joined = false;
            self.counters.leaves +|= 1;
        }
        if (!slot.joined and slot.want_joined) {
            var rpc: Node.Rpc = .{};
            rpc.joins.push(self.policy.join) catch unreachable;
            _ = self.node.onFrame(slot.handle, &rpc, now_ns, self.catalog());
            slot.joined = self.node.joinRecv(core, object_type) != null;
            self.counters.joins +|= @intFromBool(slot.joined);
        }
        if (!slot.related and want_related and slot.joined) {
            slot.related = self.node.relationAdded(core, object_type, family, colour, now_ns, self.catalog());
            if (slot.related) self.counters.relations_added +|= 1 else self.counters.relations_refused +|= 1;
        }
    }

    /// A session opened for the peer whose libp2p peer id is `identity` and whose score row
    /// is `ref`.
    pub fn peerOpened(self: *Binding, session: u16, identity: []const u8, ref: PeerRef, now_ns: Timestamp) void {
        const slot = &self.slots[session];
        assert(!slot.open and slot.core == null);
        slot.* = .{ .open = true, .ref = ref };
        self.frames[session] = .{};
        self.writes[session] = .{};
        self.offers[session] = .{};
        std.crypto.hash.sha2.Sha256.hash(identity, &slot.node_id, .{});
        self.counters.peers_opened +|= 1;
        self.reconcile(session, self.stamp(now_ns));
        if (slot.core == null) self.counters.peers_deferred +|= 1;
    }

    pub fn peerClosed(self: *Binding, session: u16, now_ns: Timestamp) void {
        const slot = &self.slots[session];
        if (!slot.open) return;
        if (slot.core) |core| {
            self.node.disconnectPeer(slot.handle, self.stamp(now_ns));
            self.session_of[@intCast(core)] = no_session;
            self.pushFreeId(core);
        }
        slot.* = .{};
        self.frames[session] = .{};
        self.writes[session] = .{};
        self.offers[session] = .{};
        self.counters.peers_closed +|= 1;
    }

    /// What gossipsub now holds of `session` on `topic`: whether the peer is
    /// subscribed and whether it is in the mesh.
    pub fn sessionChanged(self: *Binding, topic: u16, session: u16, subscribed: bool, meshed: bool, now_ns: Timestamp) void {
        if (topic != self.topic) return;
        const slot = &self.slots[session];
        if (!slot.open) return;
        slot.want_joined = subscribed;
        slot.want_meshed = meshed;
        self.reconcile(session, self.stamp(now_ns));
    }

    // Receive (seacast-bindings.md 4)

    /// A part of `session`'s RPC is about to be given: the parts of an RPC that ended
    /// without `frameEnd`, as one whose stream was reset, are settled first.
    pub fn frameBegin(self: *Binding, session: u16, now_ns: Timestamp) void {
        if (!self.frames[session].touched) return;
        self.counters.frames_abandoned +|= 1;
        self.frameEnd(session, now_ns);
    }

    /// Gives `part` to the node as a part of `session`'s RPC that is not its last, and
    /// empties it.
    pub fn takePart(self: *Binding, session: u16, part: *Node.Rpc, now_ns: Timestamp) void {
        const frame = &self.frames[session];
        defer clearPart(part);
        if (part.isEmpty()) return;
        const slot = &self.slots[session];
        if (slot.core == null) return;
        frame.result = self.node.onFramePart(slot.handle, part, &frame.result, false, self.stamp(now_ns), self.catalog());
        frame.touched = true;
    }

    fn clearPart(part: *Node.Rpc) void {
        part.chunk = null;
        part.joins.len = 0;
        part.haves.len = 0;
        part.wants.len = 0;
        part.grafts.len = 0;
        part.prunes.len = 0;
    }

    /// A message on the segment topic: `data` is a peer's. Decompressed straight into a
    /// slot, which goes back unless the node kept the chunk.
    pub fn chunk(self: *Binding, session: u16, data: []const u8, now_ns: Timestamp) ChunkVerdict {
        self.counters.chunks_received +|= 1;
        if (self.slots[session].core == null) {
            self.counters.chunks_refused +|= 1;
            return .refused;
        }
        const buffer = switch (wire.decompress(&self.pool, data)) {
            .frame => |buffer| buffer,
            .size, .malformed => {
                self.counters.chunks_malformed +|= 1;
                return .malformed;
            },
            .exhausted => {
                self.counters.chunks_refused +|= 1;
                return .refused;
            },
        };
        var part: Node.Rpc = .{};
        part.chunk = self.codec.inner.read(buffer, 0) orelse {
            self.pool.release(buffer);
            self.counters.chunks_malformed +|= 1;
            return .malformed;
        };
        self.mirror.sender = self.slots[session].node_id;
        self.takePart(session, &part, now_ns);
        self.mirror.sender = null;
        if (!self.frames[session].result.chunk_kept) {
            self.pool.release(buffer);
            return .dropped;
        }
        self.counters.chunks_kept +|= 1;
        return .kept;
    }

    /// An ID of an IHAVE on the segment topic. One that is no offer is ignored.
    pub fn offer(self: *Binding, session: u16, part: *Node.Rpc, entry: []const u8, now_ns: Timestamp) void {
        const have = control.readOffer(object_type, entry) orelse {
            self.counters.strings_ignored +|= 1;
            return;
        };
        self.counters.offers_received +|= 1;
        if (part.haves.isFull()) self.takePart(session, part, now_ns);
        part.haves.push(have) catch unreachable;
    }

    /// An ID of an IWANT that is SEACAST's by its form. One that is no WANT, as a chunk's
    /// ID, is ignored. The strings of one group and one set of flags are one WANT.
    pub fn want(self: *Binding, session: u16, part: *Node.Rpc, entry: []const u8, now_ns: Timestamp) void {
        const asked = control.readWant(object_type, entry, self.policy.type_params.route_hops) orelse {
            self.counters.strings_ignored +|= 1;
            return;
        };
        self.counters.wants_received +|= 1;
        const index = asked.bits.firstIndex().?;
        for (part.wants.slice()) |*held| {
            if (!held.group.eql(&asked.group)) continue;
            if (held.standing != asked.standing or held.probe != asked.probe or held.hops != asked.hops) continue;
            _ = held.bits.setChecked(index);
            return;
        }
        if (part.wants.isFull()) self.takePart(session, part, now_ns);
        part.wants.push(asked) catch unreachable;
    }

    /// An ID of an IDONTWANT that is SEACAST's by its form: a holding, kept until the
    /// RPC's end, or a chunk's ID, which its sender does not want.
    pub fn holding(self: *Binding, session: u16, entry: []const u8) void {
        const frame = &self.frames[session];
        const have = control.readHolding(object_type, entry) orelse {
            const id = payload.chunkIdOf(object_type, entry) orelse {
                self.counters.strings_ignored +|= 1;
                return;
            };
            const slot = &self.slots[session];
            if (slot.core == null) return;
            if (self.node.noteUnwanted(slot.handle, id)) self.counters.unwanted_noted +|= 1;
            return;
        };
        self.counters.holdings_received +|= 1;
        if (self.slots[session].core == null) return;
        frame.touched = true;
        for (frame.holdings[0..frame.holdings_len]) |*held| {
            if (!held.group.eql(&have.group)) continue;
            for (&held.bits.words, have.bits.words) |*word, told| word.* |= told;
            held.claim_all = held.claim_all or have.claim_all;
            held.complete = held.complete or have.complete;
            return;
        }
        if (frame.holdings_len == frame_holdings) {
            self.counters.holdings_dropped +|= 1;
            return;
        }
        frame.holdings[frame.holdings_len] = have;
        frame.holdings_len += 1;
    }

    /// `session`'s RPC has no more items: its holdings go to the node, after every ask
    /// of it, in the part that is its last.
    pub fn frameEnd(self: *Binding, session: u16, now_ns: Timestamp) void {
        const frame = &self.frames[session];
        if (!frame.touched) return;
        defer frame.* = .{};
        const slot = &self.slots[session];
        if (slot.core == null) return;
        var part: Node.Rpc = .{};
        comptime assert(frame_holdings <= seacast.max_entry_control);
        for (frame.holdings[0..frame.holdings_len]) |have| part.haves.push(have) catch unreachable;
        _ = self.node.onFramePart(slot.handle, &part, &frame.result, true, self.stamp(now_ns), self.catalog());
    }

    /// The next penalty the node raised, with the score row of its peer.
    pub fn popPenalty(self: *Binding) ?Penalised {
        const penalty = self.node.popPenalty() orelse return null;
        self.counters.penalties[@intFromEnum(penalty.reason)] +|= 1;
        const id: usize = @intCast(penalty.peer.peerId());
        if (id >= self.handles.len or self.handles[id].value != penalty.peer.value) {
            self.counters.penalties_stale +|= 1;
            return .{ .ref = null, .reason = penalty.reason };
        }
        return .{ .ref = self.refs[id], .reason = penalty.reason };
    }

    // The writer's side (seacast-lite.md 7, `seacast.host` "Writes")

    fn topicName(self: *const Binding) []const u8 {
        return self.topic_name[0..self.topic_len];
    }

    /// The next peer the node has an entry for and whose writer it takes to be free.
    pub fn nextWritable(self: *Binding) ?u16 {
        const handle = self.node.nextWritablePeer() orelse return null;
        const session = self.session_of[@intCast(handle.peerId())];
        assert(session != no_session and self.slots[session].handle.value == handle.value);
        return session;
    }

    /// Tells the node whether `session`'s out stream takes no entry now: blocked, or gone.
    pub fn setBlocked(self: *Binding, session: u16, is_blocked: bool) void {
        const slot = &self.slots[session];
        if (slot.core == null or slot.blocked == is_blocked) return;
        slot.blocked = is_blocked;
        if (!self.writes[session].active) self.node.setWriting(slot.handle, is_blocked);
    }

    pub fn blocked(self: *const Binding, session: u16) bool {
        return self.slots[session].blocked;
    }

    pub fn writing(self: *const Binding, session: u16) bool {
        return self.writes[session].active;
    }

    pub fn writeDeadline(self: *const Binding, session: u16) u64 {
        assert(self.writes[session].active);
        return self.writes[session].deadline_ms;
    }

    /// Takes `session`'s next entry from the node and encodes it into `out`, which no
    /// entry of the session's is being written from. The entry is committed from here:
    /// `writeNext` after each segment is written whole until it answers null, or
    /// `writeAborted`.
    pub fn writeBegin(self: *Binding, session: u16, out: *WriteBuffer, holdings: bool, now_ns: Timestamp, deadline_ms: u64) Begun {
        const slot = &self.slots[session];
        const write = &self.writes[session];
        assert(!write.active);
        if (slot.core == null) return .idle;
        var outcome = self.node.nextToSend(slot.handle, self.stamp(now_ns), self.catalog());
        const entry = switch (outcome) {
            .send => |*entry| entry,
            .again => return .again,
            .wait, .empty => return self.heldOffers(session, out),
        };
        self.counters.entries_taken +|= 1;
        write.* = .{ .active = true, .wants = entry.wants, .deadline_ms = deadline_ms };
        const encoded = self.encodeEntry(entry, write, &self.offers[session], out, holdings) orelse {
            self.writeAborted(session, now_ns);
            return .idle;
        };
        if (entry.chunk) |*lent| {
            const group = lent.group;
            const index = lent.index;
            // The lend of the chunk ends here: its frame was read by the encoding.
            _ = self.node.setWireLen(&group, index, encoded.chunk_len);
        }
        if (encoded.start == encoded.end) {
            write.* = .{};
            self.counters.entries_silent +|= 1;
            return .silent;
        }
        self.node.setWriting(slot.handle, true);
        return .{ .segment = .{ .start = encoded.start, .end = encoded.end } };
    }

    pub const EncodedEntry = struct {
        start: u32,
        end: u32,
        /// The bytes of the chunk's RPC, or zero.
        chunk_len: u32,
    };

    /// Encodes `entry` from the start of `out` as whole RPC frames, one after the other:
    /// the chunk's first, so that its receiver knows the group before what is said of it,
    /// then the offers, the holdings where the session `holdings` an IDONTWANT, and of
    /// `write.wants`, the entry's asks, as many as fit, which are cleared as they are
    /// written. The offers go with those `pending` holds while the session's heartbeat has
    /// an RPC of them left, and are held with them otherwise. A JOIN writes nothing: the
    /// subscription said it. Null: the chunk could not be compressed.
    pub fn encodeEntry(self: *Binding, entry: *const Node.Entry, write: *Write, pending: *Offers, out: *WriteBuffer, holdings: bool) ?EncodedEntry {
        var start: usize = 0;
        var at: usize = 0;
        if (entry.chunk) |*lent| {
            const frame = wire.writeChunk(out[0..wire.chunk_rpc_max], self.topicName(), lent.frame.bytes()) orelse return null;
            start = @intFromPtr(frame.ptr) - @intFromPtr(out);
            at = start + frame.len;
            self.counters.chunks_sent +|= 1;
            self.counters.chunk_bytes_sent +|= frame.len;
        }
        const chunk_len = at - start;

        var string: [control.string_max]u8 = undefined;
        var offers = wire.ControlFrame.begin(out[at..], wire.field_ihave, self.topicName()).?;
        const now = pending.budget();
        if (now) self.addHeld(&offers, pending);
        for (entry.haves.constSlice()) |*have| {
            if (!have.offer) continue;
            // Past the heartbeat's RPCs an offer waits, unless too many groups wait already.
            if (!now and pending.hold(have)) {
                self.counters.offers_held +|= 1;
                continue;
            }
            const added = offers.add(control.writeOffer(have, &string));
            assert(added);
            self.counters.offers_sent +|= 1;
        }
        if (offers.finish()) |frame| {
            at += frame.len;
            pending.rpcs +|= 1;
        }
        var told = wire.ControlFrame.begin(out[at..], wire.field_idontwant, null).?;
        for (entry.haves.constSlice()) |*have| {
            if (have.offer) continue;
            if (!holdings) {
                self.counters.holdings_unsent +|= 1;
                continue;
            }
            const added = told.add(control.writeHolding(have, &string));
            assert(added);
            self.counters.holdings_sent +|= 1;
        }
        if (told.finish()) |frame| at += frame.len;
        at = self.fillWants(write, out, at);
        return .{ .start = @intCast(start), .end = @intCast(at), .chunk_len = @intCast(chunk_len) };
    }

    fn addHeld(self: *Binding, offers: *wire.ControlFrame, pending: *Offers) void {
        var string: [control.string_max]u8 = undefined;
        for (pending.held[0..pending.held_len]) |*have| {
            const added = offers.add(control.writeOffer(have, &string));
            assert(added);
            self.counters.offers_sent +|= 1;
        }
        pending.held_len = 0;
    }

    /// With no entry to write: the offers held for `session`, as one RPC, once its
    /// heartbeat has one left.
    fn heldOffers(self: *Binding, session: u16, out: *WriteBuffer) Begun {
        const pending = &self.offers[session];
        if (pending.held_len == 0 or !pending.budget()) return .idle;
        var offers = wire.ControlFrame.begin(out, wire.field_ihave, self.topicName()).?;
        self.addHeld(&offers, pending);
        const frame = offers.finish().?;
        pending.rpcs +|= 1;
        return .{ .segment = .{ .start = 0, .end = @intCast(frame.len) } };
    }

    /// Whether offers held for `session` can be written now.
    pub fn offersDue(self: *const Binding, session: u16) bool {
        const pending = &self.offers[session];
        return self.slots[session].core != null and pending.held_len > 0 and pending.budget();
    }

    /// Gossipsub's heartbeat: every session has its RPCs of offers again.
    pub fn heartbeat(self: *Binding) void {
        for (self.offers) |*pending| pending.rpcs = 0;
    }

    /// Encodes the asks still set into frames from `out[from..]`, while frames fit,
    /// and returns where they end.
    fn fillWants(self: *Binding, write: *Write, out: *WriteBuffer, from: usize) usize {
        var at = from;
        const frames_max = write_bytes / 64;
        for (0..frames_max) |_| {
            if (write.wants.isEmpty()) break;
            var frame = wire.ControlFrame.begin(out[at..], wire.field_iwant, null) orelse break;
            fill: for (0..seacast.max_entry_control) |_| {
                if (write.wants.isEmpty()) break;
                const asked = &write.wants.slice()[write.wants.len - 1];
                for (0..seacast.max_bitmap_bits + 1) |_| {
                    const index = asked.bits.firstIndex() orelse break;
                    if (!frame.add(&control.writeWant(asked, index))) break :fill;
                    asked.bits.clear(index);
                    self.counters.wants_sent +|= 1;
                } else unreachable;
                write.wants.len -= 1;
            }
            const written = frame.finish() orelse break;
            at += written.len;
        }
        assert(at <= write_bytes);
        return at;
    }

    /// The segment last given was written whole. The entry's next segment, of the asks
    /// that had no room yet, or null: the entry is whole on the wire.
    pub fn writeNext(self: *Binding, session: u16, out: *WriteBuffer) ?Segment {
        const write = &self.writes[session];
        assert(write.active);
        const end = self.fillWants(write, out, 0);
        if (end > 0) return .{ .start = 0, .end = @intCast(end) };
        assert(write.wants.isEmpty());
        write.* = .{};
        self.counters.entries_written +|= 1;
        const slot = &self.slots[session];
        self.node.setWriting(slot.handle, slot.blocked);
        return null;
    }

    /// `session`'s out stream was reset or closed, or its entry's deadline passed. An entry
    /// that was not whole on the wire in time can be neither handed back nor written in
    /// part: its peer is disconnected from the node, and connected again as a new one.
    pub fn writeAborted(self: *Binding, session: u16, now_ns: Timestamp) void {
        const slot = &self.slots[session];
        if (!self.writes[session].active) return;
        self.writes[session] = .{};
        self.counters.writes_aborted +|= 1;
        const core = slot.core.?;
        const now = self.stamp(now_ns);
        self.node.disconnectPeer(slot.handle, now);
        self.session_of[@intCast(core)] = no_session;
        self.pushFreeId(core);
        slot.core = null;
        slot.joined = false;
        slot.related = false;
        slot.blocked = false;
        self.frames[session] = .{};
        self.offers[session].held_len = 0;
        self.reconcile(session, now);
    }

    // Jobs (`seacast.host` "Jobs", "Cancellation")

    fn jobContext(self: *Binding) jobs.Context {
        return .{ .group = &self.bench.group, .codec = &self.codec.inner, .whole = &self.whole };
    }

    /// Whether a job is with the executor or waits on the network thread.
    pub fn jobBusy(self: *const Binding) bool {
        return self.job_stage != .idle;
    }

    /// One turn of the job at hand, and the next job where none is.
    fn runJobs(self: *Binding) void {
        self.takeCancelled();
        switch (self.job_stage) {
            .idle => {},
            .running => {
                const context = self.jobContext();
                if (!self.bench.executor.poll(&self.bench.job, &context, self.job_cancel)) return;
                self.phaseEnded();
            },
            .slots => self.takeSlots(),
            .answering => self.answerDecode(),
        }
        if (self.job_stage == .idle) self.startJob();
    }

    /// The jobs the node awaits no more. One the executor has is stopped first, and
    /// acknowledged when its phase has ended; any other is acknowledged at once.
    fn takeCancelled(self: *Binding) void {
        const cap = &self.node.config.capacities;
        for (0..cap.max_unverified_chunks + cap.max_groups + 2) |_| {
            const cancelled = self.node.popCancelled() orelse break;
            self.counters.jobs_cancelled +|= 1;
            if (self.holdsJob(&cancelled)) continue;
            _ = self.node.onCancelled(cancelled);
        } else unreachable;
    }

    fn holdsJob(self: *Binding, cancelled: *const seacast.Cancelled) bool {
        if (self.job_stage == .idle) return false;
        const job = &self.bench.job;
        switch (cancelled.*) {
            .decode => |token| {
                if (job.kind != .decode or job.token.job != token.job or job.token.generation != token.generation) return false;
                if (!job.token.group.eql(&token.group)) return false;
                assert(self.job_ack == null);
                self.job_cancel = true;
                self.job_ack = cancelled.*;
                return true;
            },
            .verify => |token| {
                if (job.kind != .verify) return false;
                for (job.proofs[0..job.proofs_len]) |*proof| {
                    if (proof.token.slot != token.slot or proof.token.generation != token.generation) continue;
                    assert(self.proof_acks_len < jobs.verify_batch);
                    self.proof_acks[self.proof_acks_len] = token;
                    self.proof_acks_len += 1;
                    return true;
                }
                return false;
            },
        }
    }

    fn startJob(self: *Binding) void {
        assert(self.job_stage == .idle and self.job_pinned == 0 and self.job_body == null);
        if (self.switch_due) return;
        const job = &self.bench.job;
        job.* = .{ .outputs = self.bench.outputs, .rebuilt = self.bench.rebuilt, .body_cap = self.pool.capacity(.body) };
        self.job_tries = 0;
        self.job_began_ns = self.clock_ns;
        if (self.codec.inner.proofs_deferred) {
            const rounds = self.node.config.capacities.max_unverified_chunks / seacast.node.pop_unverified_bound + jobs.verify_batch + 2;
            for (0..rounds) |_| {
                if (job.proofs_len == jobs.verify_batch) break;
                switch (self.node.popUnverified()) {
                    .job => |unverified| {
                        job.proofs[job.proofs_len] = .{ .token = unverified.job, .chunk = unverified.chunk };
                        job.proofs_len += 1;
                    },
                    .again => {},
                    .empty => break,
                }
            }
            if (job.proofs_len > 0) {
                job.kind = .verify;
                return self.startPhase();
            }
        }
        if (self.node.popDecodeJob(self.bench.inputs)) |decode| {
            for (decode.chunks) |*lent| self.pool.pin(&lent.frame);
            self.job_pinned = @intCast(decode.chunks.len);
            job.kind = .decode;
            job.token = decode.token;
            job.inputs = decode.chunks;
            self.counters.decodes_started +|= 1;
            return self.startPhase();
        }
        if (self.publishes_len == 0) return;
        const waiting = self.publishes[0];
        self.publishes_len -= 1;
        std.mem.copyForwards(Publish, self.publishes[0..self.publishes_len], self.publishes[1 .. self.publishes_len + 1]);
        self.job_body = waiting.body;
        job.kind = .encode;
        job.body = waiting.body.bytes();
        job.named = waiting.named;
        self.startPhase();
    }

    fn startPhase(self: *Binding) void {
        self.bench.executor.start();
        self.job_stage = .running;
    }

    fn phaseEnded(self: *Binding) void {
        const job = &self.bench.job;
        if (job.kind == .verify) return self.answerProofs();
        if (self.job_cancel) return self.endJob();
        if (job.failed) {
            if (job.kind == .decode) return self.answerDecode();
            self.publishRefused("encode_failed");
            return self.endJob();
        }
        if (job.phase == .solve) {
            self.job_stage = .slots;
            return self.takeSlots();
        }
        if (job.kind == .decode) return self.answerDecode();
        self.publishEncoded();
    }

    /// Takes the frame slots, and a decode's body slot, the write phase fills: all or none.
    fn takeSlots(self: *Binding) void {
        if (self.job_cancel) return self.endJob();
        const job = &self.bench.job;
        const group = &self.bench.group;
        assert(job.phase == .solve and job.n > 0 and job.n <= job.outputs.len);
        var taken = true;
        for (job.outputs[0..job.n], 0..) |*output, at| {
            const index: u32 = @intCast(at);
            if (job.kind == .decode and group.wasGiven(index)) continue;
            const buffer = self.pool.acquireFrame(payload.frameLen(group, index)) orelse {
                taken = false;
                break;
            };
            output.* = .{ .buffer = buffer, .bytes = self.pool.writable(&buffer) };
        }
        if (taken and job.kind == .decode) {
            if (self.pool.acquire(.body, job.body_len)) |buffer| {
                self.job_body = buffer;
                job.body_out = self.pool.writable(&buffer);
            } else taken = false;
        }
        if (!taken) {
            self.releaseOutputs();
            self.counters.job_waits +|= 1;
            self.job_tries += 1;
            if (job.kind == .encode and self.job_tries > encode_tries_max) {
                self.publishRefused("no_frame_slots");
                self.endJob();
            }
            return;
        }
        job.phase = .write;
        job.cursor = 0;
        job.input_at = 0;
        self.startPhase();
    }

    fn releaseOutputs(self: *Binding) void {
        const job = &self.bench.job;
        for (job.outputs) |*output| {
            if (output.buffer) |buffer| self.pool.release(buffer);
            output.* = .{};
        }
        if (job.kind == .decode) {
            if (self.job_body) |buffer| self.pool.release(buffer);
            self.job_body = null;
            job.body_out = &.{};
        }
    }

    /// Gives the proofs' verdicts to the node. A buffer the node does not keep is the pool's.
    fn answerProofs(self: *Binding) void {
        const job = &self.bench.job;
        const now_ns = self.clock_ns;
        for (job.proofs[0..job.proofs_len]) |*proof| {
            self.counters.proofs_checked +|= 1;
            if (proof.verdict == .accept) self.mirror.markProven(&proof.chunk.group.key);
            switch (self.node.onValidated(proof.token, proof.verdict, now_ns, self.catalog())) {
                .kept, .stale => {},
                .returned => self.pool.release(proof.chunk.frame),
            }
        }
        for (self.proof_acks[0..self.proof_acks_len]) |token| _ = self.node.onCancelled(.{ .verify = token });
        self.proof_acks_len = 0;
        self.endJob();
    }

    /// Gives level 2's result to the node. What the node takes of the slots written is
    /// its own from here; the rest goes back to the pool.
    fn answerDecode(self: *Binding) void {
        if (self.job_cancel) return self.endJob();
        const job = &self.bench.job;
        if (!job.failed and self.decoded_len == self.decoded.len) {
            self.job_stage = .answering;
            self.counters.job_waits +|= 1;
            return;
        }
        const body: ?Buffer = if (job.failed) null else self.job_body.?;
        const rebuilt: []const jobs.Chunk = if (job.failed) &.{} else job.rebuilt[0..job.n];
        const result = self.node.onDecoded(job.token, body, rebuilt, self.clock_ns, self.catalog()) catch |err| {
            // A result no decode gives would be this binding's fault: the group is answered as failed.
            if (err == error.Malformed) job.failed = true;
            self.job_stage = .answering;
            self.counters.job_waits +|= 1;
            return;
        };
        if (!result.taken) self.counters.decodes_stale +|= 1;
        self.decode_time.observe(self.clock_ns -| self.job_began_ns);
        if (job.failed) {
            self.counters.decodes_failed +|= @intFromBool(result.taken);
            return self.endJob();
        }
        for (job.outputs[0..job.n], 0..) |*output, index| {
            const buffer = output.buffer orelse continue;
            if (!(result.taken and result.chunks.has(@intCast(index)))) self.pool.release(buffer);
            output.* = .{};
        }
        if (result.taken and result.object) {
            assert(self.decoded_len < self.decoded.len);
            self.decoded[self.decoded_len] = .{ .buffer = body.?, .id = job.body_id, .topic = self.payload_topic };
            self.decoded_len += 1;
            self.counters.decodes_taken +|= 1;
        } else self.pool.release(body.?);
        self.job_body = null;
        self.endJob();
    }

    /// Hands the group encoded to the node as its source. The node keeps every frame, or none.
    fn publishEncoded(self: *Binding) void {
        const job = &self.bench.job;
        const group = job.rebuilt[0].group;
        if (self.config.domain == .devnet_first_seen) self.mirror.admitOwn(group.key, job.named.slot);
        if (self.node.publish(group, .{ .n = job.n, .k = job.k }, job.rebuilt[0..job.n], self.clock_ns, self.catalog())) {
            for (job.outputs[0..job.n]) |*output| output.* = .{};
            self.counters.published +|= 1;
        } else |err| {
            self.publishRefused(@errorName(err));
        }
        self.endJob();
    }

    /// Gives back what the job at hand holds of the pool.
    fn releaseJob(self: *Binding) void {
        const job = &self.bench.job;
        for (job.inputs[0..self.job_pinned]) |*lent| self.pool.unpin(&lent.frame);
        self.job_pinned = 0;
        for (self.bench.outputs) |*output| {
            if (output.buffer) |buffer| self.pool.release(buffer);
            output.* = .{};
        }
        if (self.job_body) |buffer| self.pool.release(buffer);
        self.job_body = null;
    }

    /// The job at hand is over: its executor runs no step of it, so what it read and
    /// wrote is free, and a cancelled job is acknowledged.
    fn endJob(self: *Binding) void {
        self.releaseJob();
        if (self.job_ack) |cancelled| _ = self.node.onCancelled(cancelled);
        self.job_ack = null;
        self.job_cancel = false;
        self.job_stage = .idle;
        self.bench.job = .{};
    }

    /// A body this node publishes on the whole payload's topic, to go out as chunks too.
    /// Copied: `ssz` is the caller's, and so is the slot it names: one outside the live
    /// window has no group here. False: it is not published as chunks.
    pub fn publish(self: *Binding, ssz: []const u8, now_ns: Timestamp) bool {
        _ = self.stamp(now_ns);
        const named = envelope.context(ssz);
        const live = if (named) |*told| self.mirror.deadline(told.slot) != null else false;
        const encoding = self.job_stage != .idle and self.bench.job.kind == .encode;
        const queued = self.publishes_len == publishes_max or self.publishes_len + @intFromBool(encoding) + 1 >= self.pool.slotCount(.body);
        const buffer = if (live and !queued) self.pool.acquire(.body, ssz.len) else null;
        const body = buffer orelse {
            self.publishRefused(if (named == null) "not_an_envelope" else if (!live) "slot_not_live" else if (queued) "queue_full" else "no_body_slot");
            return false;
        };
        @memcpy(self.pool.writable(&body), ssz);
        self.publishes[self.publishes_len] = .{ .body = body, .named = named.? };
        self.publishes_len += 1;
        self.counters.publishes_queued +|= 1;
        return true;
    }

    /// A body this node published goes out whole and not as chunks: counted and told.
    fn publishRefused(self: *Binding, reason: []const u8) void {
        self.counters.publishes_refused +|= 1;
        std.log.scoped(.network_gossip).warn("seacast_publish_refused reason={s} refused_total={d}", .{ reason, self.counters.publishes_refused });
    }

    fn forgetDecoded(self: *Binding, buffer: *const Buffer) ?DecodedId {
        for (self.decoded[0..self.decoded_len], 0..) |*held, at| {
            if (!Node.sameHandle(&held.buffer, buffer)) continue;
            const known = held.*;
            self.decoded_len -= 1;
            self.decoded[at] = self.decoded[self.decoded_len];
            return known;
        }
        return null;
    }

    /// A body not yet held against the whole payload's topic: the caller marks it
    /// `ready`, or ends it as a duplicate.
    pub fn freshBody(self: *Binding) ?*Body {
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (!body.ready) return body;
        }
        return null;
    }

    /// The body delivered under `token`, while its verdict is awaited.
    pub fn bodyOf(self: *const Binding, token: seacast.types.DeliveryToken) ?*const Body {
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (body.ready and body.token.generation == token.generation and body.token.group.eql(&token.group)) return body;
        }
        return null;
    }

    /// Whether a body of message ID `id` is with the application for its verdict
    /// (`messages.Awaited`).
    pub fn awaitsVerdict(context: *const anyopaque, id: *const [payload.content_id_bytes]u8) bool {
        const self: *const Binding = @ptrCast(@alignCast(context));
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (body.ready and std.mem.eql(u8, &body.id, id)) return true;
        }
        return false;
    }

    /// `session` sent the message `id` whole: if a body of it awaits its verdict, the
    /// session is not forwarded the body once it is accepted.
    pub fn noteWhole(self: *Binding, session: u16, id: *const [payload.content_id_bytes]u8) void {
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (body.ready and std.mem.eql(u8, &body.id, id)) body.whole_from.set(session);
        }
    }

    /// Whether `session`'s peer told the node that it holds `group` whole.
    pub fn holdsWhole(self: *const Binding, session: u16, group: *const seacast.GroupId) bool {
        const core = self.slots[session].core orelse return false;
        const held = self.node.pairs.peerHas(.{ core, group.* }) orelse return false;
        return held.complete;
    }

    /// The oldest decoded body the application has not answered for.
    pub fn nextBody(self: *const Binding) ?*const Body {
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (body.ready) return body;
        }
        return null;
    }

    /// The application's word on the body delivered under `token`, which is the pool's
    /// again. `rejected`: level 3 failed, and the group is dropped. False: no such body.
    pub fn bodyDone(self: *Binding, token: seacast.types.DeliveryToken, verdict: BodyVerdict, now_ns: Timestamp) bool {
        for (self.bodies[0..self.bodies_len], 0..) |*body, at| {
            if (body.token.generation != token.generation or !body.token.group.eql(&token.group)) continue;
            self.pool.release(body.buffer);
            self.bodies_len -= 1;
            std.mem.copyForwards(Body, self.bodies[at..self.bodies_len], self.bodies[at + 1 .. self.bodies_len + 1]);
            // A job that waits for the slot is the next turn's.
            self.more = self.more or self.job_stage == .slots or self.job_stage == .answering;
            switch (verdict) {
                .accepted => self.counters.bodies_delivered +|= 1,
                .duplicate => self.counters.bodies_duplicate +|= 1,
                .ignored => self.counters.bodies_ignored +|= 1,
                .expired => self.counters.bodies_expired +|= 1,
                .rejected => {
                    self.counters.bodies_rejected +|= 1;
                    _ = self.node.dropDelivered(token, self.stamp(now_ns));
                },
            }
            return true;
        }
        return false;
    }

    /// Ends the bodies whose verdict was due by `now_ms`: the application gave none, and
    /// their slots are the pool's again. Nothing is held against their groups.
    pub fn expireBodies(self: *Binding, now_ms: u64) void {
        for (0..self.bodies.len + 1) |_| {
            const due = for (self.bodies[0..self.bodies_len]) |*body| {
                if (body.deadline_ms != 0 and now_ms >= body.deadline_ms) break body.token;
            } else break;
            const done = self.bodyDone(due, .expired, self.clock_ns);
            assert(done);
        } else unreachable;
    }

    // The chain (seacast-lite.md 4.2)

    /// The host validated and applied the block `root` of `slot`, with what its bid commits
    /// of its payload's segments: the copies that named it are taken up.
    pub fn blockInstalled(self: *Binding, root: seacast.Bytes32, slot: u64, commitment: Commitment, now_ns: Timestamp) void {
        const group_id: ?seacast.Bytes32 = switch (commitment) {
            .none => null,
            .group_id => |id| id,
        };
        self.mirror.installBlock(root, slot, group_id);
        if (self.config.domain != .committed) return;
        _ = self.stamp(now_ns);
        self.chore(.{ .authority = root });
        if (group_id) |id| self.chore(.{ .authenticated = payload.topicGroup(object_type, payload.groupKey(&id, slot)) });
    }

    /// The block `root` left the chain: a group it alone committed ends.
    pub fn blockRemoved(self: *Binding, root: seacast.Bytes32, now_ns: Timestamp) void {
        const committed = self.mirror.commitment(&root);
        self.mirror.removeBlock(&root);
        if (committed != .committed) return;
        const key = payload.groupKey(&committed.committed.group_id, committed.committed.slot);
        if (self.mirror.commits(&key)) return;
        _ = self.stamp(now_ns);
        self.chore(.{ .ended = payload.topicGroup(object_type, key) });
    }

    fn chore(self: *Binding, what: Chore) void {
        if (self.runChore(what)) return;
        if (self.chores_len == chores_max) {
            self.counters.chores_dropped +|= 1;
            return;
        }
        self.chores[self.chores_len] = what;
        self.chores_len += 1;
    }

    /// False: the node has no room, and the call is made again once it says `refused`.
    fn runChore(self: *Binding, what: Chore) bool {
        const now_ns = self.clock_ns;
        switch (what) {
            .authority => |root| self.node.onAuthorityInstalled(root, now_ns, self.catalog()) catch return false,
            .authenticated => |group| self.node.onGroupsAuthenticated(&.{group}, now_ns, self.catalog()) catch return false,
            .ended => |group| self.node.endGroup(group, now_ns) catch return false,
        }
        return true;
    }

    fn runChores(self: *Binding) void {
        var kept: usize = 0;
        for (self.chores[0..self.chores_len]) |what| {
            if (self.runChore(what)) continue;
            self.chores[kept] = what;
            kept += 1;
        }
        self.chores_len = kept;
    }

    /// The turn's clock, before anything of the turn is read: the wall slot, and the
    /// topic of a boundary that began.
    pub fn turnBegan(self: *Binding, now: time.Now) void {
        const now_ns = self.stamp(now.nanos());
        self.mirror.setNow(now);
        if (!self.started) {
            self.node.start(now_ns);
            self.started = true;
            self.timers_ns = now_ns;
        }
        if (self.mirror.wall_slot != self.period_slot) {
            self.period_slot = self.mirror.wall_slot;
            self.node.resetPeriod();
        }
        self.followFork(now_ns);
    }

    /// A turn with nothing left unread.
    pub fn advance(self: *Binding, now: time.Now) void {
        self.turnBegan(now);
        self.turnEnded(now, false);
    }

    /// The node's timers and the work its calls left, within the turn's
    /// budget, and the sessions whose state the node would not yet take. Called once the
    /// turn has read what it will (`seacast.host` "Time"). `unread`: a session's input waits
    /// for a later turn, and may answer a promise: the timers stay where they were, for
    /// `Config.timer_hold_ms` at most.
    pub fn turnEnded(self: *Binding, now: time.Now, unread: bool) void {
        assert(self.started);
        const now_ns = self.stamp(now.nanos());
        var timers_at = now_ns;
        if (unread) {
            const since = self.held_since_ns orelse now_ns;
            if (now_ns - since < @as(u64, self.config.timer_hold_ms) * std.time.ns_per_ms) {
                self.held_since_ns = since;
                timers_at = self.timers_ns;
                self.counters.timer_holds +|= 1;
            } else self.held_since_ns = null;
        } else self.held_since_ns = null;
        assert(self.timers_ns <= timers_at and timers_at <= now_ns);
        self.timers_ns = timers_at;
        const result = self.node.advanceHeld(now_ns, timers_at, self.config.advance_budget, self.catalog());
        self.more = result.due or result.reclaiming or result.upkeep or result.prompt or result.cancels;
        if (result.refused) self.runChores();
        self.runJobs();
        if (!self.unsettled) return;
        self.unsettled = false;
        for (0..self.slots.len) |session| self.reconcile(@intCast(session), now_ns);
    }

    /// What the node hands back, each queue to its end: buffers to the pool, decoded
    /// bodies to the line `nextBody` reads, while it has room. A job whose work the
    /// turn made is started.
    pub fn drain(self: *Binding) void {
        const cap = &self.node.config.capacities;
        for (0..cap.max_penalties + 1) |_| {
            _ = self.popPenalty() orelse break;
        } else unreachable;
        for (0..cap.max_deliveries + 1) |_| {
            if (self.bodies_len == self.bodies.len) break;
            const delivery = self.node.popDelivery() orelse break;
            const known = self.forgetDecoded(&delivery.object) orelse DecodedId{ .buffer = delivery.object, .id = self.whole.contentId(delivery.object.bytes()), .topic = self.payload_topic };
            self.bodies[self.bodies_len] = .{ .token = delivery.token, .buffer = delivery.object, .id = known.id, .topic = known.topic };
            self.bodies_len += 1;
        } else unreachable;
        for (0..self.pool.slotTotal() + 1) |_| {
            const buffer = self.node.popRelease() orelse break;
            _ = self.forgetDecoded(&buffer);
            self.pool.release(buffer);
            self.counters.buffers_released +|= 1;
        } else unreachable;
        self.runJobs();
        for (0..cap.max_unreachable + 1) |_| {
            _ = self.node.popUnreachable() orelse break;
            self.counters.unreachable_reports +|= 1;
        } else unreachable;
    }

    /// When the node next wants `advance`.
    pub fn schedule(self: *const Binding) Schedule {
        if (!self.started) return .{ .runnable = true };
        const idle = self.job_stage == .idle;
        var result: Schedule = .{ .runnable = self.more or (idle and self.publishes_len > 0 and !self.switch_due) };
        result.runnable = result.runnable or (idle and self.switch_due);
        if (self.node.nextDeadline()) |deadline| {
            result.runnable = result.runnable or deadline <= self.clock_ns;
            result.deadline = .{ .clock = .awake, .raw = .fromNanoseconds(deadline) };
        }
        for (self.bodies[0..self.bodies_len]) |*body| {
            if (body.deadline_ms == 0) continue;
            result = result.merge(.{ .deadline = .{ .clock = .awake, .raw = .fromNanoseconds(body.deadline_ms *| std.time.ns_per_ms) } });
        }
        // A phase the network thread runs is its own next turn's work. One a worker runs
        // is told of by its waker, or looked for shortly where there is none; a job that
        // waits for room is looked at again.
        if (self.job_stage == .idle) return result;
        if (self.job_stage == .running and self.bench.executor == .stepped) result.runnable = true;
        if (self.job_stage == .running and self.woken) return result;
        const wait_ms: u64 = if (self.woken) job_wait_ms else self.config.job_poll_ms;
        const poll = self.clock_ns +| wait_ms * std.time.ns_per_ms;
        return result.merge(.{ .deadline = .{ .clock = .awake, .raw = .fromNanoseconds(poll) } });
    }

    /// `waker` is called from the worker's thread when a phase ends, from the next job on:
    /// the network thread polls for a worker's result no more.
    pub fn setWaker(self: *Binding, waker: jobs.Waker) void {
        assert(self.job_stage == .idle);
        const worker = self.bench.worker orelse return;
        worker.waker = waker;
        self.woken = true;
    }

    /// The boundary of the next topic began. The live groups of the topic at hand are ended
    /// at once, and with them the jobs the node awaits of them, so what the switch waits for
    /// is the phase an executor runs and never the application: a body it still has keeps
    /// its own topic (`Body.topic`), and one decoded but not yet shown goes with its group.
    /// The next topic is taken up once no job is at hand. A boundary passed over while the
    /// node was away is not taken up at all.
    fn followFork(self: *Binding, now_ns: Timestamp) void {
        if (self.later_at == self.later.len) return;
        const wall = self.mirror.wall_slot orelse return;
        if (wall < self.later[self.later_at].start_slot) return;
        if (!self.switch_due) {
            self.switch_due = true;
            self.endLive();
        }
        if (self.job_stage == .slots and self.bench.job.kind == .encode) {
            self.publishRefused("fork_boundary");
            self.endJob();
        }
        if (self.job_stage != .idle) return;
        var at = self.later_at;
        for (self.later[self.later_at..]) |*next| {
            if (next.start_slot > wall) break;
            at += 1;
        }
        const next = &self.later[at - 1];
        self.later_at = at;
        self.endLive();
        for (0..self.slots.len) |session| {
            const slot = &self.slots[session];
            slot.want_joined = false;
            slot.want_meshed = false;
            self.reconcile(@intCast(session), now_ns);
        }
        self.topic = next.topic;
        self.payload_topic = next.payload_topic;
        self.topic_len = next.name_len;
        @memcpy(self.topic_name[0..next.name_len], next.name[0..next.name_len]);
        const proofs_deferred = self.codec.inner.proofs_deferred;
        self.codec.inner = .init(&self.mirror, next.name[0..next.name_len]);
        self.codec.inner.proofs_deferred = proofs_deferred;
        self.whole = .init(&self.mirror, next.payload_name[0..next.payload_name_len]);
        self.policy.join = payload.topicJoin(object_type, next.fork_digest);
        self.switch_due = false;
        self.resync = true;
        self.counters.topic_switches +|= 1;
    }

    /// Ends every group of a live slot: those of the topic being left.
    fn endLive(self: *Binding) void {
        switch (self.config.domain) {
            .devnet_first_seen => for (self.mirror.groups) |*group| {
                if (self.mirror.deadline(group.slot) == null) continue;
                self.chore(.{ .ended = payload.topicGroup(object_type, group.key) });
            },
            .committed => for (self.mirror.blocks) |*block| {
                if (block.group_id == null or self.mirror.deadline(block.slot) == null) continue;
                self.chore(.{ .ended = payload.topicGroup(object_type, block.key) });
            },
        }
    }

    /// Whether the topic changed since the last call: the caller then tells what it holds
    /// of every session on `topic` (`sessionChanged`).
    pub fn takeResync(self: *Binding) bool {
        defer self.resync = false;
        return self.resync;
    }

    /// The jobs this node has in hand or waiting.
    pub fn jobsQueued(self: *const Binding) usize {
        return self.publishes_len + @intFromBool(self.job_stage != .idle);
    }

    /// The strikes on the records of the nodes connected now, and how many of those the
    /// node takes to be unreliable.
    pub fn strikes(self: *const Binding) struct { strikes: u32, unreliable: u32 } {
        var total: u32 = 0;
        var doubted: u32 = 0;
        for (self.slots) |*slot| {
            const core = slot.core orelse continue;
            total += self.node.strikesOf(core, self.clock_ns);
            doubted += @intFromBool(self.node.unreliable(core, self.clock_ns));
        }
        return .{ .strikes = total, .unreliable = doubted };
    }

    pub fn coreId(self: *const Binding, session: u16) ?PeerId {
        return self.slots[session].core;
    }

    /// The handle the node gave `session`'s connection.
    pub fn handleOf(self: *const Binding, session: u16) ?seacast.GenerationPeerId {
        const slot = &self.slots[session];
        return if (slot.core == null) null else slot.handle;
    }

    /// Whether the node holds the relation of the payload type with `session`'s peer.
    pub fn related(self: *const Binding, session: u16) bool {
        const slot = &self.slots[session];
        const core = slot.core orelse return false;
        const pushing = self.node.inSet(self.node.outPushees(object_type, family, colour), core);
        assert(pushing == slot.related or !self.node.isLinked(core, object_type));
        return pushing;
    }

    /// Proves the node's count of the buffers it keeps and that the pool
    /// holds exactly those. Walks every table: for tests.
    pub fn audit(self: *Binding) void {
        self.node.auditBuffers();
        const accounting = self.pool.accounting();
        var own: usize = self.publishes_len + self.bodies_len + @intFromBool(self.job_body != null);
        for (self.bench.outputs) |*output| own += @intFromBool(output.buffer != null);
        assert(accounting.held() == self.node.buffers_kept + own);
        assert(accounting.pinned == self.job_pinned and accounting.released_pinned == 0);
        if (self.job_stage == .idle) assert(self.job_pinned == 0 and self.job_body == null and self.job_ack == null and self.proof_acks_len == 0);
        var open: usize = 0;
        for (self.slots, 0..) |*slot, session| {
            if (slot.core) |core| {
                assert(slot.open and self.session_of[@intCast(core)] == session);
                open += 1;
            } else assert(!slot.joined and !slot.related);
        }
        var owned: usize = 0;
        for (self.session_of) |session| owned += @intFromBool(session != no_session);
        assert(open == owned);
        assert(self.free_len + open + self.counters.ids_retired == self.free_ids.len);
    }
};

test {
    _ = @import("binding_delivery_test.zig");
    _ = @import("binding_net_test.zig");
    _ = @import("binding_receive_test.zig");
    _ = @import("binding_test.zig");
}
