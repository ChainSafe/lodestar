const std = @import("std");

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;

pub const Bytes32 = [32]u8;
/// What a copy of a chunk waits for, as its type names it (`host.Check`).
pub const Authority = Bytes32;

/// `group (35B: type, key, index LE) || index (4B LE) || content (20B)`
/// (seacast-bindings.md 1.3).
pub const ChunkId = [59]u8;

pub const NodeId = Bytes32;
pub const TypeId = u8;
pub const ForkDigest = [4]u8;
pub const FamilyId = u16;
pub const Colour = u16;

/// A connection's id. The host keeps it below `CapacityConfig.max_peers`.
pub const PeerId = u64;

/// Nanoseconds on the host's monotonic clock.
pub const Timestamp = u64;
/// Nanoseconds.
pub const Duration = u64;

/// A secret of the node's. The host draws each one from a CSPRNG when it
/// boots, and tells it to nobody: a peer that knows one can aim at the
/// node's draws or at the order of its tables.
pub const Secret = u64;

pub const ns_per_ms: Duration = std.time.ns_per_ms;
pub const ns_per_s: Duration = std.time.ns_per_s;

pub fn millis(n: u64) Duration {
    return n *| ns_per_ms;
}

pub fn seconds(n: u64) Duration {
    return n *| ns_per_s;
}

pub const GroupId = struct {
    type_id: TypeId = 0,
    key: Bytes32 = @splat(0),
    index: u16 = 0,

    pub fn init(type_id: TypeId, key: Bytes32, index: u16) GroupId {
        return .{ .type_id = type_id, .key = key, .index = index };
    }

    pub fn ofChunkId(id: *const ChunkId) GroupId {
        return .{
            .type_id = id[0],
            .key = id[1..33].*,
            .index = std.mem.readInt(u16, id[33..35], .little),
        };
    }

    pub fn eql(self: *const GroupId, other: *const GroupId) bool {
        return self.type_id == other.type_id and self.index == other.index and
            std.mem.eql(u8, &self.key, &other.key);
    }

    pub fn order(self: *const GroupId, other: *const GroupId) std.math.Order {
        if (self.type_id != other.type_id) return std.math.order(self.type_id, other.type_id);
        const by_key = std.mem.order(u8, &self.key, &other.key);
        if (by_key != .eq) return by_key;
        return std.math.order(self.index, other.index);
    }
};

/// A `PeerId` with the generation of its connection in the high 32 bits. The
/// node gives it out with what comes back to it later, and takes nothing back
/// for a connection that has closed since, though another has its peer id.
/// A peer id has `maxInt(u32)` generations and is then retired
/// (`PeerSlab.retired`): no stamp names two connections.
pub const GenerationPeerId = struct {
    value: u64,

    pub fn init(peer: PeerId, connection_generation: u32) GenerationPeerId {
        return .{ .value = @as(u64, connection_generation) << 32 | (peer & 0xffff_ffff) };
    }

    pub fn peerId(self: GenerationPeerId) PeerId {
        return self.value & 0xffff_ffff;
    }

    pub fn generation(self: GenerationPeerId) u32 {
        return @truncate(self.value >> 32);
    }
};

pub const InterestKind = enum { all, derived, declared };
pub const Duty = enum { forward, none };

pub const Direction = enum {
    out,
    in,
    both,

    pub fn includesOut(self: Direction) bool {
        return self == .out or self == .both;
    }

    pub fn includesIn(self: Direction) bool {
        return self == .in or self == .both;
    }
};

pub const AnnounceWidth = enum { all_joined, sample, none };
pub const SourceOffers = enum { ack, publish };
pub const UplinkClass = enum { home, fast };
pub const ValidationResult = enum { accept, reject, @"defer", pending, ignore };
pub const GroupState = enum { collecting, decoding, complete, invalid };
pub const RepairVerdict = enum { repaired, asked, not_repaired };

pub const PenaltyReason = enum {
    invalid_chunk_level1,
    invalid_have_bitmap,
    asked_for_claimed_chunk,
};

/// A group's index count `N` and its threshold `K`, from its header.
pub const Shape = struct {
    n: u32,
    k: u32,
};

/// `pct` percent of `total`, rounded up.
pub fn share(total: u32, pct: u8) u32 {
    const scaled = (@as(u64, total) * pct + 99) / 100;
    return std.math.cast(u32, scaled) orelse std.math.maxInt(u32);
}

pub const Ask = struct {
    group: GroupId = .{},
    index: u32 = 0,

    pub fn init(group: GroupId, index: u32) Ask {
        return .{ .group = group, .index = index };
    }

    pub fn order(self: *const Ask, other: *const Ask) std.math.Order {
        const by_group = self.group.order(&other.group);
        if (by_group != .eq) return by_group;
        return std.math.order(self.index, other.index);
    }
};

pub const GroupIndex = struct { GroupId, u32 };

/// What a timer of the node is for. The state it serves keeps the timer's
/// token: a timer that fires with another token than the one kept is stale.
pub const TimerEvent = union(enum) {
    retry_offer: Ask,
    /// `due`: when the promise's whole wait from its write is over. A
    /// timer the group's end cut short fires before it.
    promise_due: struct { ask: Ask, peer: GenerationPeerId, due: Timestamp },
    ask_parked: Ask,
    /// `generation`: of the group's record when the chunk was written.
    window_timeout: struct { peer: GenerationPeerId, group: GroupId, index: u32, generation: u64 },
    reconsider: GroupId,
    /// The asks of a group that had no room when they were due.
    retry_group: GroupId,
    /// No peer: nobody could be asked in the first phase.
    resample: struct { group: GroupId, index: u32, peer: ?GenerationPeerId, first: bool },
    pace_tick,
    heartbeat,
};

/// A group with the generation of its record: what a job handed to the host
/// names, so that its result is taken for that record and no later one of
/// the same id.
pub const GroupToken = struct {
    group: GroupId,
    generation: u64,
};

/// One job handed to the host: a place of the node's and the number of the
/// handing out, which no other job has. A result is taken for the job its
/// token names, once (rule R5). `node`: the node that handed it out
/// (`NodeConfig.instance`); no other takes its result.
pub const JobToken = struct {
    node: u64,
    slot: u32,
    generation: u64,
};

/// A group's level 2, handed to the host: the group's record and the number
/// of the handing out. `node`: as in `JobToken`.
pub const DecodeToken = struct {
    node: u64,
    group: GroupId,
    generation: u64,
    job: u64,
};

/// An object handed to the host for its level 3: the record it was rebuilt
/// under. `node`: as in `JobToken`.
pub const DeliveryToken = struct {
    node: u64,
    group: GroupId,
    generation: u64,
};

/// What `onValidated` did with a verdict. `kept`: the node keeps the
/// chunk's buffer. `returned`: the verdict was taken and the buffer is the
/// host's again. `stale`: the token names no job the host has, as one
/// answered before; nothing changed, and no buffer changed hands.
pub const Validated = enum { kept, returned, stale };

pub const LinkFloor = struct {
    family: FamilyId = 0,
    links: usize = 0,
    diverse: bool = false,
};

/// `(S_i, L_i)` of `REPAIR_SAMPLE` (seacast.md 4.6).
pub const RepairStep = struct { usize, usize };

/// Per object type (seacast.md 1.1, 6.3). The defaults are tier 4's (6.1).
pub const TypeParams = struct {
    m: u16 = 1,
    f_lo: usize = 6,
    f_hi: usize = 12,
    d_out: usize = 8,
    d_out_fast: usize = 8,
    d_out_max: usize = 12,
    symmetric: bool = false,
    host_relations: bool = false,
    cover_high: usize = 1,
    announce_extra: AnnounceWidth = .sample,
    eager: bool = true,
    repair_budget: bool = false,
    defer_window: Duration = seconds(1),
    start_delay: Duration = 0,
    serve_limit: usize = std.math.maxInt(usize),
    prune_backoff: Duration = seconds(12),
    sample_retry: Duration = seconds(2),
    sample_retry2: Duration = millis(500),
    route_hops: u8 = 1,
    forward_limit: usize = 1,
    max_relations: usize = 256,
    promise: Duration = millis(400),
    /// Borrowed: it outlives the node's use of these parameters.
    repair_sample: ?[]const RepairStep = null,
    sample_wait: Duration = 0,
    repair_reask: bool = false,
    evidence: ?TypeId = null,
    max_indices: u32 = bitmap.max_bitmap_bits,
    max_groups_per_slot: u32 = 4,
};

/// The capacities every table is allocated with, once.
pub const CapacityConfig = struct {
    max_peers: usize = 64,
    max_types: usize = 8,
    max_groups: usize = 256,
    max_wide_groups: usize = 256,
    max_pairs: usize = 64 * 256,
    max_wide_pairs: usize = 64 * 16,
    max_stored_chunks: usize = 4096,
    max_relation_keys: usize = 4096,
    max_asks: usize = 4096,
    max_seen_ids: usize = 8192,
    max_deferred_chunks: usize = 1024,
    max_queue_entries_per_peer: usize = 512,
    max_owed_pairs: usize = 4096,
    max_owed_single_per_peer: usize = 256,
    max_repair_samples: usize = 256,
    max_kept_parks: usize = 1024,
    max_ask_peers: usize = 4096,
    /// Chunks written and not yet acknowledged or timed out.
    max_sent: usize = 64 * 64,
    /// Of `max_sent`, those written to one peer. Null: `peerShare` of it.
    max_sent_per_peer: ?usize = null,
    /// What one node may hold of the chunks waiting for the domain's word,
    /// and of those waiting for the host's verdict. Each is cut to
    /// `peerShare` of the node's limit.
    max_deferred_per_peer: usize = 31,
    max_deferred_bytes: usize = 1024 * 12_000,
    max_deferred_bytes_per_peer: usize = 31 * 12_000,
    max_unverified_chunks: usize = 1024,
    max_unverified_per_peer: usize = 31,
    max_unverified_bytes: usize = 1024 * 12_000,
    max_unverified_bytes_per_peer: usize = 31 * 12_000,
    /// How many nodes it takes to fill a table that peers fill, each at
    /// its share (rule R10). Null: a majority of `max_peers`, so that fewer
    /// colluding peers leave room for the rest.
    fill_quorum: ?usize = null,
    max_deliveries: usize = 64,
    max_penalties: usize = 256,
    max_unreachable: usize = 256,
    max_evidence: usize = 64,
    /// Null: one for every record that can own a timer, so that the timers
    /// run out no sooner than the records.
    max_timers: ?usize = null,
    /// The decodes that wait for the host at one time. Null: `max_groups`,
    /// which every open group's decode has room in.
    max_decode_jobs: ?usize = null,
    /// The open groups kept for each joined type, which the groups of the
    /// other types, in any number, do not take (`Groups.typeRoom`). Null:
    /// half of `max_groups` shared out evenly over `max_types`, the other
    /// half going to whichever type needs it.
    min_groups_per_type: ?usize = null,

    pub const JoinedTypes = struct { params: *const TypeParams, count: usize };

    pub fn fillQuorum(self: *const CapacityConfig) usize {
        return @max(1, self.fill_quorum orelse self.max_peers / 2 + 1);
    }

    /// `min_groups_per_type`, and never more than an even share of
    /// `max_groups`.
    pub fn minGroupsPerType(self: *const CapacityConfig) usize {
        const types_joined = @max(1, self.max_types);
        const even = self.max_groups / types_joined;
        return @min(even, self.min_groups_per_type orelse even / 2);
    }

    /// One node's share of a table of `capacity` that peers fill: it takes
    /// `fillQuorum` nodes at their shares to fill it. At least one, so a
    /// table smaller than the quorum is filled by fewer.
    pub fn peerShare(self: *const CapacityConfig, capacity: usize) usize {
        return @max(1, capacity / self.fillQuorum());
    }

    /// Sizes the tables that grow with the groups: `joined` gives each
    /// type's parameters with the number of types joined that have them, and
    /// `slots` how many of the domain's slots a group lives.
    pub fn sizeFor(self: *CapacityConfig, joined: []const JoinedTypes, slots: usize) void {
        var types: usize = 0;
        var groups: usize = 0;
        var wide: usize = 0;
        var chunks: usize = 0;
        for (joined) |entry| {
            const of_type = entry.count *| entry.params.max_groups_per_slot *| slots;
            types +|= entry.count;
            groups +|= of_type;
            chunks +|= of_type *| entry.params.max_indices;
            if (entry.params.max_indices > 64) wide +|= of_type;
        }
        self.max_types = types;
        self.max_groups = groups;
        self.max_wide_groups = wide;
        self.max_stored_chunks = chunks;
    }
};

/// Node-wide (seacast-lite.md 8.3, seacast.md 6.3).
pub const NodeConfig = struct {
    r: usize = 2,
    r_fast: usize = 6,
    fast_uplink_bps: u64 = 500_000_000,
    uplink_bps: u64 = 50_000_000,
    stripe_uplink_bps: u64 = 1_000_000_000,
    window_scale_percent: u32 = 100,
    iwant_window: Duration = millis(200),
    retry_slack: Duration = millis(5),
    ask_uplink_bps: u64 = 50_000_000,
    park_ttl: Duration = seconds(30),
    /// A node's record of the asks it left unanswered (`state.Account`):
    /// a strike each time it is parked for a group, by a promise that ran
    /// out or a probe that failed, one a group however many of the
    /// group's promises ran out. Among the announcers of a chunk that
    /// have proved nothing of its group, one is asked after every one
    /// with fewer strikes. At `unreliable_strikes` the node is unreliable
    /// until its record decays: this node puts no repair off for its
    /// claim, asks it at first contact for no more than its share of
    /// what it offers, and lets a node that is not unreliable take its
    /// place among those a group's asks are spread over. No penalty
    /// comes of the record. A strike lapses every `strike_decay`, and no
    /// more than twice `unreliable_strikes` are kept. Zero: no record is
    /// kept.
    unreliable_strikes: u8 = 3,
    strike_decay: Duration = seconds(60),
    offer_ttl: Duration = seconds(30),
    guard_grace: Duration = millis(200),
    fan_in: u32 = 2,
    rtt_ref: Duration = millis(112),
    target_delay: Duration = millis(20),
    chunk_bytes: usize = 12_000,
    window_timeout: Duration = millis(500),
    /// The share of `W_BYTES` one node may hold in flight over all its
    /// connections, in percent; a node that holds nothing always takes one
    /// chunk, as the window does (seacast.md 4.11). A recipient that
    /// reports no holding keeps its share until `WINDOW_TIMEOUT` and the
    /// rest stays for the others. 100 is the specification's rule: the
    /// node's window alone.
    window_peer_pct: u8 = 50,
    /// How long a writer held at its node's share waits before it may
    /// borrow what the window has idle (seacast.md 4.11). The rule, with
    /// `share = window_peer_pct` of `W_BYTES`: a holding that acknowledges
    /// a chunk gives the node credit for the chunk's bytes, and a chunk
    /// of its that times out takes all its credit. A write that takes a
    /// node past `share` is made only if it fits the node's window, no
    /// writer waits in the line for the window's room, the write has
    /// waited this long at the share, the node has credit for the bytes
    /// past `share`, which the write uses up, and, where a writer of
    /// another node waits ahead of it at that node's share, a frame of
    /// `chunk_bytes` is left free. So a recipient that acknowledges what
    /// it is sent may come to hold the whole window while nobody else
    /// wants it, and one that reports nothing holds `share` at most until
    /// `WINDOW_TIMEOUT`.
    window_borrow_after: Duration = millis(50),
    /// The items one call of `nextToSend` looks at before it answers
    /// `again`: what bounds a writer's call when what waits is not
    /// written, as answers to a peer that holds them since.
    writer_steps: u32 = 64,
    heartbeat: Duration = millis(700),
    order_key: Bytes32 = @splat(0),
    d_lazy: usize = 6,
    gossip_factor_percent: u8 = 25,
    gossip_retransmission: usize = 3,
    max_ihave_messages: usize = 128,
    max_ihave_length: usize = 2 * bitmap.max_bitmap_bits,
    max_unwanted_ids: usize = 2 * bitmap.max_bitmap_bits,
    max_served_per_heartbeat: usize = 2 * bitmap.max_bitmap_bits,
    sample_outstanding: usize = 4,
    have_ttl: u32 = 3,
    push_ttl: u32 = 6,
    group_ttl: Duration = seconds(30),
    tombstone_ttl: Duration = seconds(30),
    max_pending_groups: usize = 64,
    max_asks_per_peer: usize = bitmap.max_bitmap_bits,
    max_offers_per_ask: usize = 16,
    /// The nodes the asks of one group are spread over at one time: a
    /// node past them is asked once one of them has had its window.
    ask_spread: usize = 4,
    /// What the answers to the asks outstanding of one group, and of all,
    /// may come to, each counted as `chunk_bytes`: an ask past either is
    /// made when an answer or a window's end has made room.
    max_ask_bytes_per_group: usize = 256 * 12_000,
    max_ask_bytes: usize = 2048 * 12_000,
    max_listed_per_peer: usize = 256,
    cancel_enabled: bool = true,
    rarest_enabled: bool = true,
    project_enabled: bool = true,
    window_enabled: bool = true,
    paced_gossip: bool = true,
    link_adaptive: bool = false,
    slow_push_pct: u8 = 100,
    slow_offer_pct: u8 = 50,
    slow_ask_pct: u8 = 50,
    offer_peers: usize = std.math.maxInt(usize),
    source_offers: SourceOffers = .ack,
    card16_enabled: bool = true,
    card17_enabled: bool = true,
    card13_enabled: bool = true,
    merge_holdings: bool = false,
    answers_first: bool = false,
    /// Seeds the node's draws.
    seed: Secret = 0,
    /// Tells this node from every other the host makes with the same
    /// seeds, as one that replaces it: the tokens of its jobs bear it with
    /// `hash_seed`, and a result under a token of another node is stale.
    /// Not zero, and never the same twice: there is no default.
    instance: u64,
    /// Seeds the hashing of the node's tables: with it a peer could aim
    /// keys at one run of a table. Drawn from a CSPRNG apart from `seed`,
    /// and not zero: there is no default.
    hash_seed: Secret,
    capacities: CapacityConfig = .{},

    /// `R_NODE` (seacast-lite.md 5.2).
    pub fn rNode(self: *const NodeConfig) usize {
        return if (self.uplinkClass() == .fast) self.r_fast else self.r;
    }

    pub fn uplinkClass(self: *const NodeConfig) UplinkClass {
        return if (self.card17_enabled and self.uplink_bps >= self.fast_uplink_bps) .fast else .home;
    }

    /// `IWANT_WINDOW * ask_scale()` (seacast.md 4.13): stretched by
    /// `ask_uplink_bps / uplink_bps` where that is above one.
    pub fn scaledIwantWindow(self: *const NodeConfig) Duration {
        if (self.ask_uplink_bps <= self.uplink_bps) return self.iwant_window;
        if (self.uplink_bps == 0) return std.math.maxInt(Duration);
        const scaled = @as(u128, self.iwant_window) * self.ask_uplink_bps / self.uplink_bps;
        return std.math.cast(Duration, scaled) orelse std.math.maxInt(Duration);
    }

    /// `W` (seacast-lite.md 7.1): the chunks the uplink sends in
    /// `rtt_ref + target_delay`, rounded up, at least one.
    pub fn windowSlots(self: *const NodeConfig) usize {
        if (!self.window_enabled) return std.math.maxInt(usize);
        if (self.chunk_bytes == 0) return std.math.maxInt(usize);
        const span: u128 = @as(u128, self.rtt_ref) + self.target_delay;
        const bits = std.math.mul(u128, @as(u128, self.uplink_bps) * self.window_scale_percent, span) catch
            return std.math.maxInt(usize);
        const per_slot = @as(u128, self.chunk_bytes) * 8 * 100 * ns_per_s;
        const slots = bits / per_slot + @intFromBool(bits % per_slot != 0);
        return @max(1, std.math.cast(usize, slots) orelse std.math.maxInt(usize));
    }

    /// `W_BYTES = W * CHUNK_BYTES` (seacast.md 4.11).
    pub fn windowBytes(self: *const NodeConfig) usize {
        if (!self.window_enabled) return std.math.maxInt(usize);
        return self.windowSlots() *| self.chunk_bytes;
    }

    /// One peer's share of `W_BYTES` (`window_peer_pct`).
    pub fn peerWindowBytes(self: *const NodeConfig) usize {
        const window = self.windowBytes();
        if (!self.window_enabled or self.window_peer_pct >= 100) return window;
        const scaled = @as(u128, window) * self.window_peer_pct / 100;
        return @intCast(scaled);
    }
};

/// `peer_has[p][g]` (seacast.md 3, 4.3).
pub const HaveEntry = struct {
    bits: Bitmap = .{},
    ttl: u32 = 0,
    claim_all: bool = false,
    complete: bool = false,

    pub fn has(self: *const HaveEntry, index: u32) bool {
        return self.bits.has(index);
    }
};

/// `pushed[p][g]` (seacast-lite.md 5.2, 5.3).
pub const PushEntry = struct {
    bits: Bitmap = .{},
    first_push: ?Timestamp = null,
    ttl: u32 = 0,

    pub fn isEmpty(self: *const PushEntry) bool {
        return self.bits.isEmpty();
    }

    pub fn has(self: *const PushEntry, index: u32) bool {
        return self.bits.has(index);
    }

    /// `index` must be below `max_bitmap_bits`.
    pub fn set(self: *PushEntry, index: u32) void {
        self.bits.set(index);
    }

    pub fn clear(self: *PushEntry, index: u32) void {
        self.bits.clear(index);
    }

    pub fn popcount(self: *const PushEntry) u32 {
        return self.bits.popcount();
    }
};

test {
    _ = @import("types_test.zig");
}
