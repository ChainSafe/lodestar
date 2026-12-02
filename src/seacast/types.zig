const std = @import("std");

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;

pub const Bytes32 = [32]u8;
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

/// Drawn by the host from a CSPRNG at boot and told to nobody: a peer that knows one can
/// aim at the node's draws or at the order of its tables.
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

/// A `PeerId` with its connection's generation in the high 32 bits: a handle of a closed
/// connection names nothing, though another has its peer id.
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

/// The state a timer serves keeps its token: one that fires with another token is stale.
pub const TimerEvent = union(enum) {
    retry_offer: Ask,
    /// `due`: when the promise's whole wait is over. A timer the group's end cut short fires
    /// before it.
    promise_due: struct { ask: Ask, peer: GenerationPeerId, due: Timestamp },
    ask_parked: Ask,
    /// `generation`: of the group's record when the chunk was written.
    window_timeout: struct { peer: GenerationPeerId, group: GroupId, index: u32, generation: u64 },
    reconsider: GroupId,
    retry_group: GroupId,
    /// No peer: nobody could be asked in the first phase.
    resample: struct { group: GroupId, index: u32, peer: ?GenerationPeerId, first: bool },
    pace_tick,
    heartbeat,
};

/// A group with the generation of its record: a job's result is taken for that record and
/// no later one of the same id.
pub const GroupToken = struct {
    group: GroupId,
    generation: u64,
};

/// `generation`: the number of the handing out, which no other job has (rule R5). `node`:
/// the node that handed it out (`NodeConfig.instance`); no other takes its result.
pub const JobToken = struct {
    node: u64,
    slot: u32,
    generation: u64,
};

pub const DecodeToken = struct {
    node: u64,
    group: GroupId,
    generation: u64,
    job: u64,
};

pub const DeliveryToken = struct {
    node: u64,
    group: GroupId,
    generation: u64,
};

/// `kept`: the node keeps the chunk's buffer. `returned`: it is the host's again. `stale`:
/// the token names no job the host has; nothing changed.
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
    /// Per node, of the chunks waiting for the domain's word and for the host's verdict. Each
    /// is cut to `peerShare` of the node's limit.
    max_deferred_per_peer: usize = 31,
    max_deferred_bytes: usize = 1024 * 12_000,
    max_deferred_bytes_per_peer: usize = 31 * 12_000,
    max_unverified_chunks: usize = 1024,
    max_unverified_per_peer: usize = 31,
    max_unverified_bytes: usize = 1024 * 12_000,
    max_unverified_bytes_per_peer: usize = 31 * 12_000,
    /// How many nodes it takes to fill a table that peers fill, each at its share (rule R10).
    /// Null: a majority of `max_peers`.
    fill_quorum: ?usize = null,
    max_deliveries: usize = 64,
    max_penalties: usize = 256,
    max_unreachable: usize = 256,
    max_evidence: usize = 64,
    /// Null: one for every record that can own a timer.
    max_timers: ?usize = null,
    /// Null: `max_groups`.
    max_decode_jobs: ?usize = null,
    /// Open groups kept for each joined type, which the other types' groups do not take. Null:
    /// half of `max_groups` shared evenly over `max_types`.
    min_groups_per_type: ?usize = null,

    pub const JoinedTypes = struct { params: *const TypeParams, count: usize };

    pub fn fillQuorum(self: *const CapacityConfig) usize {
        return @max(1, self.fill_quorum orelse self.max_peers / 2 + 1);
    }

    pub fn minGroupsPerType(self: *const CapacityConfig) usize {
        const types_joined = @max(1, self.max_types);
        const even = self.max_groups / types_joined;
        return @min(even, self.min_groups_per_type orelse even / 2);
    }

    /// One node's share of a table that peers fill: it takes `fillQuorum` nodes to fill it.
    pub fn peerShare(self: *const CapacityConfig, capacity: usize) usize {
        return @max(1, capacity / self.fillQuorum());
    }

    /// `joined`: each type's parameters with the number of joined types that have them.
    /// `slots`: how many of the domain's slots a group lives.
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
    iwant_window: Duration = millis(200),
    retry_slack: Duration = millis(5),
    ask_uplink_bps: u64 = 50_000_000,
    park_ttl: Duration = seconds(30),
    /// Strikes at which a node is unreliable until its record decays: one strike each time it
    /// is parked for a group. Its claims put no repair off and it is asked after nodes with
    /// fewer strikes. No penalty comes of it. Zero: no record is kept.
    unreliable_strikes: u8 = 3,
    strike_decay: Duration = seconds(60),
    offer_ttl: Duration = seconds(30),
    guard_grace: Duration = millis(200),
    fan_in: u32 = 2,
    rtt_ref: Duration = millis(112),
    target_delay: Duration = millis(20),
    chunk_bytes: usize = 12_000,
    window_timeout: Duration = millis(500),
    /// The share of `W_BYTES` one node may hold in flight over all its connections, in percent
    /// (seacast.md 4.11). 100 is the specification's rule.
    window_peer_pct: u8 = 50,
    /// How long a writer held at its node's share waits before it may borrow idle window. It
    /// borrows only with credit from chunks the node acknowledged, which a timeout takes away,
    /// so a recipient that reports nothing holds its share at most.
    window_borrow_after: Duration = millis(50),
    /// The items one `nextToSend` looks at before it answers `again`.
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
    /// The nodes the asks of one group are spread over at one time.
    ask_spread: usize = 4,
    /// What the answers to the asks outstanding may come to, each counted as `chunk_bytes`.
    max_ask_bytes_per_group: usize = 256 * 12_000,
    max_ask_bytes: usize = 2048 * 12_000,
    max_listed_per_peer: usize = 256,
    seed: Secret = 0,
    /// Tells this node's job tokens from those of any other the host makes. Not zero, and
    /// never the same twice.
    instance: u64,
    /// Seeds the tables' hashing. From a CSPRNG, apart from `seed`, not zero.
    hash_seed: Secret,
    capacities: CapacityConfig = .{},

    /// `R_NODE` (seacast-lite.md 5.2).
    pub fn rNode(self: *const NodeConfig) usize {
        return if (self.uplinkClass() == .fast) self.r_fast else self.r;
    }

    pub fn uplinkClass(self: *const NodeConfig) UplinkClass {
        return if (self.uplink_bps >= self.fast_uplink_bps) .fast else .home;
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
        if (self.chunk_bytes == 0) return std.math.maxInt(usize);
        const span: u128 = @as(u128, self.rtt_ref) + self.target_delay;
        const bits = std.math.mul(u128, @as(u128, self.uplink_bps), span) catch
            return std.math.maxInt(usize);
        const per_slot = @as(u128, self.chunk_bytes) * 8 * ns_per_s;
        const slots = bits / per_slot + @intFromBool(bits % per_slot != 0);
        return @max(1, std.math.cast(usize, slots) orelse std.math.maxInt(usize));
    }

    /// `W_BYTES = W * CHUNK_BYTES` (seacast.md 4.11).
    pub fn windowBytes(self: *const NodeConfig) usize {
        return self.windowSlots() *| self.chunk_bytes;
    }

    pub fn peerWindowBytes(self: *const NodeConfig) usize {
        const window = self.windowBytes();
        if (self.window_peer_pct >= 100) return window;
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
