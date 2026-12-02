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
//!   (`writeAborted`).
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
const frame_pool = @import("frame_pool.zig");
const wire = @import("wire.zig");
const PeerRef = @import("../peer_book.zig").Ref;
const topic_mod = @import("../topic.zig");
const active_send = @import("../active_send.zig");
const DevnetFirstSeenDomain = @import("devnet_domain.zig").DevnetFirstSeenDomain;
const time = @import("../../time.zig");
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
        return self.inner.checkProof(chunk);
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
/// Blocks installed or removed that the node had no room to take up yet.
const chores_max: usize = 8;

/// The session's frame buffer an entry is encoded into.
pub const write_bytes: usize = active_send.small_frame_bytes;
pub const WriteBuffer = [write_bytes]u8;

/// A run of whole RPC frames in a session's frame buffer.
pub const Segment = struct { start: u32, end: u32 };

const ihave_rpc_max: usize = 32 + 2 + topic_mod.topic_max_len + seacast.max_entry_control * (3 + control.string_max);
const idontwant_rpc_max: usize = 32 + seacast.max_entry_control * (3 + control.string_max);

comptime {
    // A chunk, every offer and every holding of an entry fit the buffer together, with room
    // for a frame of asks: only an entry's asks ever wait for a later fill.
    assert(wire.chunk_rpc_max + ihave_rpc_max + idontwant_rpc_max + 4096 <= write_bytes);
}

pub const Params = struct {
    /// Gossipsub's session rows.
    sessions: u16,
    /// The segment topic's ordinal and name.
    topic: u16,
    topic_name: []const u8,
    fork_digest: seacast.ForkDigest,
    /// The longest execution payload envelope of the topic's fork.
    body_bytes: u32,
    /// Host entropy, told to nobody.
    seed: u64,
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
    deliveries_unhandled: u64 = 0,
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
    wants_sent: u64 = 0,
    holdings_sent: u64 = 0,
    holdings_unsent: u64 = 0,
    /// Entries committed and not written whole: their peer was disconnected from the node.
    writes_aborted: u64 = 0,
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
const Write = struct {
    active: bool = false,
    /// The asks not yet encoded: the indices still set.
    wants: seacast.InlineVec(seacast.Want, seacast.max_entry_control) = .{},
    /// The chunk's RPC, which leaves last.
    chunk: ?Segment = null,
    /// Where the control frames are encoded, past the chunk's.
    base: u32 = 0,
    deadline_ms: u64 = 0,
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

/// The most plain or coded chunks a body of `body_bytes` is cut into
/// (seacast-lite.md 1): `K` data chunks of `unit`, doubled where a code holds them.
pub fn maxIndices(body_bytes: u32) u32 {
    const data: u32 = @intCast(@max(1, std.math.divCeil(usize, body_bytes, segment.unit) catch unreachable));
    const coded = data <= segment.max_chunks / 2;
    return @min(if (coded) 2 * data else data, segment.max_plain_chunks);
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
        const core_ids = 2 * @as(u32, params.sessions);
        var type_params = payload.payloadParams();
        type_params.max_indices = maxIndices(params.body_bytes);
        type_params.max_groups_per_slot = config.groups_per_slot;
        if (@as(u64, config.write_timeout_ms) * std.time.ns_per_ms > type_params.promise / 2) return error.InvalidLimits;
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
            .instance = std.hash.Wyhash.hash(params.seed, "seacast instance"),
            .uplink_bps = config.uplink_bps,
        };
        const cap = &node.capacities;
        cap.max_peers = core_ids;
        cap.fill_quorum = @as(usize, params.sessions) / 2 + 1;
        cap.sizeFor(&.{.{ .params = &type_params, .count = 1 }}, mirror.trackedSlots());
        cap.max_deferred_chunks = config.deferred_chunks;
        cap.max_unverified_chunks = config.unverified_chunks;
        cap.max_deliveries = config.body_slots;
        cap.max_evidence = 1;

        const frames = std.math.cast(u32, cap.max_stored_chunks + cap.max_deferred_chunks + cap.max_unverified_chunks + frames_in_flight) orelse return error.InvalidLimits;
        const pool: frame_pool.Config = .{ .frame_slots = frames, .body_slots = config.body_slots, .body_bytes = params.body_bytes };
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
    topic_name: [topic_mod.topic_max_len]u8 = undefined,
    topic_len: u8 = 0,
    chores: [chores_max]Chore = undefined,
    chores_len: usize = 0,
    clock_ns: Timestamp = 0,
    started: bool = false,
    /// `advance` left work of the node's for the next turn.
    more: bool = false,
    /// A session's state is not yet the node's: `advance` tries again.
    unsettled: bool = false,
    counters: Counters = .{},

    pub fn create(allocator: Allocator, config: *const config_mod.Config, params: Params) (Allocator.Error || error{InvalidLimits})!*Binding {
        const sizes = try Sizes.of(config, &params);
        const self = try allocator.create(Binding);
        errdefer allocator.destroy(self);
        self.config = config.*;
        self.topic = params.topic;
        self.clock_ns = 0;
        self.started = false;
        self.more = false;
        self.unsettled = false;
        self.counters = .{};
        self.chores_len = 0;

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
        if (params.topic_name.len > topic_mod.topic_max_len) return error.InvalidLimits;
        self.topic_len = @intCast(params.topic_name.len);
        @memcpy(self.topic_name[0..self.topic_len], params.topic_name);

        self.codec = .{ .inner = .init(&self.mirror, params.topic_name), .awaits_blocks = config.domain == .committed };
        self.policy = .init(&self.mirror, params.fork_digest);
        self.policy.type_params = sizes.type_params;
        self.domain = switch (config.domain) {
            .committed => .{ .committed = .{ .chain = &self.mirror } },
            .devnet_first_seen => .{ .devnet_first_seen = .{ .chain = &self.mirror } },
        };
        self.node = try Node.init(allocator, sizes.node);
        return self;
    }

    /// Takes back every buffer the node holds, then frees everything.
    pub fn destroy(self: *Binding, allocator: Allocator) void {
        const buffers = self.pool.slotCount(.frame) + self.pool.slotCount(.body);
        for (0..@as(usize, buffers) + 1) |_| {
            const buffer = self.node.drainBuffer() orelse break;
            self.pool.release(buffer);
        } else unreachable;
        assert(self.pool.freeCount(.frame) == self.pool.slotCount(.frame));
        assert(self.pool.freeCount(.body) == self.pool.slotCount(.body));
        self.node.deinit(allocator);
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
            self.node.connectPeer(id, true, now_ns, self.catalog()) catch |err| switch (err) {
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
            slot.handle = self.node.peerHandle(id);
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
            self.node.onLeave(core, object_type);
            slot.joined = false;
            self.counters.leaves +|= 1;
        }
        if (!slot.joined and slot.want_joined) {
            var rpc: Node.Rpc = .{};
            rpc.joins.push(self.policy.join) catch unreachable;
            _ = self.node.onFrame(core, &rpc, now_ns, self.catalog());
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
        const core = self.slots[session].core orelse return;
        frame.result = self.node.onFramePart(core, part, &frame.result, false, self.stamp(now_ns), self.catalog());
        frame.touched = true;
    }

    fn clearPart(part: *Node.Rpc) void {
        part.chunk = null;
        part.joins.len = 0;
        part.haves.len = 0;
        part.wants.len = 0;
        part.grafts.len = 0;
        part.prunes.len = 0;
        part.evidence = null;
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
        self.takePart(session, &part, now_ns);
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
            const core = self.slots[session].core orelse return;
            if (self.node.noteUnwanted(core, id)) self.counters.unwanted_noted +|= 1;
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
        const core = self.slots[session].core orelse return;
        var part: Node.Rpc = .{};
        comptime assert(frame_holdings <= seacast.max_entry_control);
        for (frame.holdings[0..frame.holdings_len]) |have| part.haves.push(have) catch unreachable;
        _ = self.node.onFramePart(core, &part, &frame.result, true, self.stamp(now_ns), self.catalog());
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
        const peer = self.node.nextWritablePeer() orelse return null;
        const session = self.session_of[@intCast(peer)];
        assert(session != no_session);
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
    /// entry of the session's is being written from: the chunk's RPC, kept for last, then
    /// the offers, the holdings where the session `holdings` an IDONTWANT, and the asks
    /// that fit. The entry is committed from here: `writeNext` after each segment is
    /// written whole until it answers null, or `writeAborted`.
    pub fn writeBegin(self: *Binding, session: u16, out: *WriteBuffer, holdings: bool, now_ns: Timestamp, deadline_ms: u64) Begun {
        const slot = &self.slots[session];
        const write = &self.writes[session];
        assert(!write.active);
        const core = slot.core orelse return .idle;
        var outcome = self.node.nextToSend(core, self.stamp(now_ns), self.catalog());
        const entry = switch (outcome) {
            .send => |*entry| entry,
            .again => return .again,
            .wait, .empty => return .idle,
        };
        self.counters.entries_taken +|= 1;
        write.* = .{ .active = true, .wants = entry.wants, .deadline_ms = deadline_ms };
        const haves = entry.haves;
        if (entry.chunk) |*lent| {
            const group = lent.group;
            const index = lent.index;
            const frame = wire.writeChunk(out[0..wire.chunk_rpc_max], self.topicName(), lent.frame.bytes()) orelse {
                self.writeAborted(session, now_ns);
                return .idle;
            };
            const start: u32 = @intCast(@intFromPtr(frame.ptr) - @intFromPtr(out));
            write.chunk = .{ .start = start, .end = start + @as(u32, @intCast(frame.len)) };
            write.base = wire.chunk_rpc_max;
            // The lend of the chunk ends here: the frame was read above.
            _ = self.node.setWireLen(&group, index, @intCast(frame.len));
            self.counters.chunks_sent +|= 1;
            self.counters.chunk_bytes_sent +|= frame.len;
        }

        var at: usize = write.base;
        var string: [control.string_max]u8 = undefined;
        var offers = wire.ControlFrame.begin(out[at..], wire.field_ihave, self.topicName()).?;
        for (haves.constSlice()) |*have| {
            if (!have.offer) continue;
            const added = offers.add(control.writeOffer(have, &string));
            assert(added);
            self.counters.offers_sent +|= 1;
        }
        if (offers.finish()) |frame| at += frame.len;
        var told = wire.ControlFrame.begin(out[at..], wire.field_idontwant, null).?;
        for (haves.constSlice()) |*have| {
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
        if (at > write.base) {
            self.node.setWriting(slot.handle, true);
            return .{ .segment = .{ .start = write.base, .end = @intCast(at) } };
        }
        if (write.chunk) |last| {
            write.chunk = null;
            self.node.setWriting(slot.handle, true);
            return .{ .segment = last };
        }
        write.* = .{};
        self.counters.entries_silent +|= 1;
        return .silent;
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

    /// The segment last given was written whole. The entry's next segment, or null: the
    /// entry is whole on the wire.
    pub fn writeNext(self: *Binding, session: u16, out: *WriteBuffer) ?Segment {
        const write = &self.writes[session];
        assert(write.active);
        const end = self.fillWants(write, out, write.base);
        if (end > write.base) return .{ .start = write.base, .end = @intCast(end) };
        assert(write.wants.isEmpty());
        if (write.chunk) |last| {
            write.chunk = null;
            return last;
        }
        write.* = .{};
        self.counters.entries_written +|= 1;
        const slot = &self.slots[session];
        self.node.setWriting(slot.handle, slot.blocked);
        return null;
    }

    /// `session`'s out stream was reset or closed. An entry that was not whole on the wire
    /// can be neither handed back nor written in part: its peer is disconnected from the
    /// node, and connected again as a new one.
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
        self.reconcile(session, now);
    }

    // The chain (seacast-lite.md 4.2)

    /// The host validated and applied the block `root` of `slot`, whose bid commits the
    /// descriptor with `group_id`, if any: the copies that named it are taken up.
    pub fn blockInstalled(self: *Binding, root: seacast.Bytes32, slot: u64, group_id: ?seacast.Bytes32, now_ns: Timestamp) void {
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

    /// False: the node has no room for it now, and takes it after an `advance`.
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

    /// The node's timers and the work its calls left, within the turn's
    /// budget, and the sessions whose state the node would not yet take.
    pub fn advance(self: *Binding, now: time.Now) void {
        const now_ns = self.stamp(now.nanos());
        self.mirror.setNow(now);
        if (!self.started) {
            self.node.start(now_ns);
            self.started = true;
        }
        const result = self.node.advance(now_ns, self.config.advance_budget, self.catalog());
        self.more = result.due or result.reclaiming or result.upkeep or result.prompt;
        self.runChores();
        self.more = self.more or self.chores_len > 0;
        if (!self.unsettled) return;
        self.unsettled = false;
        for (0..self.slots.len) |session| self.reconcile(@intCast(session), now_ns);
    }

    /// What the node hands back, each queue to its end: buffers to the pool,
    /// and what later stages route, counted.
    pub fn drain(self: *Binding) void {
        const cap = &self.node.config.capacities;
        for (0..cap.max_penalties + 1) |_| {
            _ = self.popPenalty() orelse break;
        } else unreachable;
        const buffers = @as(usize, self.pool.slotCount(.frame)) + self.pool.slotCount(.body);
        for (0..buffers + 1) |_| {
            const buffer = self.node.popRelease() orelse break;
            self.pool.release(buffer);
            self.counters.buffers_released +|= 1;
        } else unreachable;
        for (0..cap.max_deliveries + 1) |_| {
            const delivery = self.node.popDelivery() orelse break;
            self.pool.release(delivery.object);
            self.counters.deliveries_unhandled +|= 1;
        } else unreachable;
        for (0..cap.max_unreachable + 1) |_| {
            _ = self.node.popUnreachable() orelse break;
            self.counters.unreachable_reports +|= 1;
        } else unreachable;
    }

    /// When the node next wants `advance`.
    pub fn schedule(self: *const Binding) Schedule {
        if (!self.started) return .{ .runnable = true };
        const deadline = self.node.nextDeadline() orelse return .{ .runnable = self.more };
        return .{
            .runnable = self.more or deadline <= self.clock_ns,
            .deadline = .{ .clock = .awake, .raw = .fromNanoseconds(deadline) },
        };
    }

    pub fn coreId(self: *const Binding, session: u16) ?PeerId {
        return self.slots[session].core;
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
        assert(accounting.held() == self.node.buffers_kept);
        assert(accounting.pinned == 0 and accounting.released_pinned == 0);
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
    _ = @import("binding_receive_test.zig");
    _ = @import("binding_test.zig");
}
