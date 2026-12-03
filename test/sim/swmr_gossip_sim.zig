//! Concurrency simulation for multi-threaded gossip validation over SWMR snapshots.
//!
//! The writer applies the real blocks of `era_files[1]` to the state of `era_files[0]`. Before
//! publishing each post-state it computes, with the writer's own TreeView, the reference answer
//! to a query set derived from the slot: random validators and balances, the withdrawal sweep
//! balances that change every block, the latest block header, and the validity of synthetic
//! voluntary exits through the real `getVoluntaryExitValidity`. Reader threads meanwhile pin
//! whatever root is current, answer the same queries through `BeaconStateReadView`, and must
//! match the reference exactly. Some readers hold their pin while the writer moves on and answer
//! again, so a snapshot must also stay unchanged over time.
//!
//! Each root is published together with a `GossipContext`: the attester shufflings and their
//! decision roots from the epoch cache, a block tree projection standing in for fork choice, and
//! the attestations of the next block as gossip messages, with the writer's reference results.
//! Readers validate those attestations the way a gossip worker would: head, target and shuffling
//! dependent root from the projection, committee from the shuffling, pubkeys from the shared
//! `PubkeyCache`, and a BLS check. The writer's reference instead walks the state's `block_roots`,
//! takes attesting indices from its epoch cache and verifies with per-validator pubkeys.
//!
//! Readers also validate the next block's sync aggregate, and synthetic ones signed over another
//! root, as gossip validates sync committee contributions: participants from the published sync
//! committee cache, pubkeys from the shared `PubkeyCache`. The writer's reference instead
//! verifies against the pubkeys stored in the state's `current_sync_committee`.
//!
//! Readers that accept an attestation also mark its attesting validators in a shared per-epoch
//! seen set, as gossip deduplicates attesters across workers. The sets are published with the
//! context and outlive every reader that can reach them; at the end, the first-seen marks the
//! readers counted must add up to exactly the bits set, and their union must equal the sets.
//!
//! A torn, stale or reclaimed read shows up as a mismatch. Build for Linux with
//! `-fsanitize-thread` to also catch races that happen not to change an answer.
//!
//! Env: SIM_READERS (default 4), SIM_BLOCKS (default 200).

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const Snapshots = pmt.Snapshots;
const state_transition = @import("state_transition");
const fork_types = @import("fork_types");
const consensus_types = @import("consensus_types");
const config = @import("config");
const download_era_options = @import("download_era_options");
const era = @import("era");
const preset = state_transition.preset;
const CachedBeaconState = state_transition.CachedBeaconState;
const VoluntaryExitValidity = state_transition.VoluntaryExitValidity;
const StateView = fork_types.BeaconStateReadView(.fulu);
const Validator = consensus_types.phase0.Validator.Type;
const FAR_FUTURE_EPOCH = std.math.maxInt(u64);
const bls = @import("bls");
const constants = @import("constants");
const Attestation = consensus_types.electra.Attestation.Type;
const AttestationData = consensus_types.phase0.AttestationData.Type;
const PubkeyCache = state_transition.PubkeyCache;
const ShufflingRc = @typeInfo(@FieldType(state_transition.EpochCache, "current_shuffling")).pointer.child;
const EpochShuffling = @typeInfo(@FieldType(ShufflingRc, "instance")).pointer.child;
const SyncCommitteeRc = @typeInfo(@FieldType(state_transition.EpochCache, "current_sync_committee_indexed")).pointer.child;
const SyncAggregate = consensus_types.altair.SyncAggregate.Type;

const fork: config.ForkSeq = .fulu;
const max_slots = 8192;
const validator_queries = 256;
const sweep_queries = 16;
const exit_queries = 8;

/// The query set of a slot. Readers rebuild it from the slot and the validator count the writer
/// recorded, so both sides ask exactly the same questions.
const Queries = struct {
    validators: [validator_queries]u64,
    exits: [exit_queries]struct { index: u64, epoch: u64 },

    fn init(slot: u64, validator_count: u64) Queries {
        var rng = std.Random.DefaultPrng.init(slot *% 0x9e3779b97f4a7c15);
        const random = rng.random();
        const epoch = slot / preset.SLOTS_PER_EPOCH;
        var q: Queries = undefined;
        for (&q.validators) |*index| index.* = random.uintLessThan(u64, validator_count);
        for (&q.exits) |*exit| exit.* = .{
            // Past the registry end on purpose, to cover the `inactive` branch.
            .index = random.uintLessThan(u64, validator_count + 4),
            .epoch = epoch -| 1 + random.uintLessThan(u64, 3),
        };
        return q;
    }
};

const Expected = struct {
    slot: u64,
    validator_count: u64,
    root: [32]u8,
    digest: u64,
    exits: [exit_queries]VoluntaryExitValidity,
};

const Digest = struct {
    hasher: std.hash.Wyhash = .init(0),

    fn int(self: *Digest, value: u64) void {
        self.hasher.update(std.mem.asBytes(&value));
    }

    fn bytes(self: *Digest, value: []const u8) void {
        self.hasher.update(value);
    }

    fn validator(self: *Digest, v: *const Validator) void {
        self.bytes(&v.pubkey);
        self.bytes(&v.withdrawal_credentials);
        self.int(v.effective_balance);
        self.int(@intFromBool(v.slashed));
        self.int(v.activation_eligibility_epoch);
        self.int(v.activation_epoch);
        self.int(v.exit_epoch);
        self.int(v.withdrawable_epoch);
    }

    fn final(self: *Digest) u64 {
        return self.hasher.final();
    }
};

/// Reference answers from the writer's TreeView, computed before the state is published.
fn writerExpected(
    allocator: std.mem.Allocator,
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
) !Expected {
    const state = cached.state.castToFork(fork);
    const slot = try state.slot();
    const validator_count = try state.validatorsCount();
    const q = Queries.init(slot, validator_count);

    var d: Digest = .{};
    d.int(slot);
    d.int(validator_count);
    var validators = try state.inner.getReadonly("validators");
    var balances = try state.inner.getReadonly("balances");
    for (q.validators) |index| {
        var v: Validator = undefined;
        try validators.getValue(allocator, index, &v);
        d.validator(&v);
        d.int(try balances.get(index));
    }
    const sweep_start = try state.inner.getReadonly("next_withdrawal_validator_index");
    d.int(sweep_start);
    for (0..sweep_queries) |i| d.int(try balances.get((sweep_start + i) % validator_count));
    var header = try state.inner.getReadonly("latest_block_header");
    d.int(try header.get("slot"));
    d.int(try header.get("proposer_index"));
    d.bytes(try header.getFieldRoot("parent_root"));
    d.bytes(try header.getFieldRoot("state_root"));
    d.bytes(try header.getFieldRoot("body_root"));

    var expected: Expected = .{
        .slot = slot,
        .validator_count = validator_count,
        .root = (try state.hashTreeRoot()).*,
        .digest = d.final(),
        .exits = undefined,
    };
    for (q.exits, &expected.exits) |exit, *validity| {
        const signed: consensus_types.phase0.SignedVoluntaryExit.Type = .{
            .message = .{ .epoch = exit.epoch, .validator_index = exit.index },
            .signature = @splat(0),
        };
        validity.* = try state_transition.getVoluntaryExitValidity(fork, io, beacon_config, cached.epoch_cache, state, &signed, false);
    }
    return expected;
}

/// `getVoluntaryExitValidity` without the signature check, over a read view.
fn readerExitValidity(view: StateView, index: u64, exit_epoch: u64, current_epoch: u64, shard_committee_period: u64) !VoluntaryExitValidity {
    if (index >= try view.validatorsCount()) return .inactive;
    const v = try view.getValidator(index);
    if (!(v.activation_epoch <= current_epoch and current_epoch < v.exit_epoch)) return .inactive;
    if (v.exit_epoch != FAR_FUTURE_EPOCH) return .already_exited;
    if (current_epoch < exit_epoch) return .early_epoch;
    if (current_epoch < v.activation_epoch + shard_committee_period) return .short_time_active;
    if (try view.getPendingBalanceToWithdraw(index) != 0) return .pending_withdrawals;
    return .valid;
}

/// Blocks older than this many slots behind the head are pruned from the projection, as
/// finalization would. Four epochs cover every shuffling dependent root an includable
/// attestation needs.
const projection_window = 4 * preset.SLOTS_PER_EPOCH;
const none_index = std.math.maxInt(u32);
const attestations_per_pin = 2;
const max_epochs = 64;

const synthetic_per_context = 6;

const ChainNode = struct {
    root: [32]u8,
    slot: u64,
    parent: [32]u8,
};

fn inWindow(node: ChainNode, head_slot: u64) bool {
    return node.slot + projection_window >= head_slot;
}

/// Fork choice stand-in for gossip workers: the canonical chain and side forks within the window.
/// Immutable once published.
const Projection = struct {
    roots: [][32]u8,
    slots: []u64,
    parents: []u32,

    fn build(allocator: std.mem.Allocator, chain: []const ChainNode, forks: []const ChainNode) !Projection {
        const head_slot = chain[chain.len - 1].slot;
        var len: usize = 0;
        for (chain) |node| len += @intFromBool(inWindow(node, head_slot));
        for (forks) |node| len += @intFromBool(inWindow(node, head_slot));
        const roots = try allocator.alloc([32]u8, len);
        errdefer allocator.free(roots);
        const slots = try allocator.alloc(u64, len);
        errdefer allocator.free(slots);
        const parents = try allocator.alloc(u32, len);
        errdefer allocator.free(parents);
        const parent_roots = try allocator.alloc([32]u8, len);
        defer allocator.free(parent_roots);

        var i: usize = 0;
        for ([_][]const ChainNode{ chain, forks }) |nodes| {
            for (nodes) |node| {
                if (!inWindow(node, head_slot)) continue;
                roots[i] = node.root;
                slots[i] = node.slot;
                parent_roots[i] = node.parent;
                i += 1;
            }
        }
        const self: Projection = .{ .roots = roots, .slots = slots, .parents = parents };
        for (parent_roots, parents) |*parent_root, *parent| parent.* = self.find(parent_root) orelse none_index;
        return self;
    }

    fn deinit(self: *Projection, allocator: std.mem.Allocator) void {
        allocator.free(self.roots);
        allocator.free(self.slots);
        allocator.free(self.parents);
    }

    fn find(self: *const Projection, root: *const [32]u8) ?u32 {
        var i = self.roots.len;
        while (i > 0) {
            i -= 1;
            if (std.mem.eql(u8, &self.roots[i], root)) return @intCast(i);
        }
        return null;
    }

    /// Root of the latest block at or before `slot` on the chain of `index`, or null when that
    /// block was pruned.
    fn ancestorAt(self: *const Projection, index: u32, slot: u64) ?[32]u8 {
        var i = index;
        while (self.slots[i] > slot) {
            i = self.parents[i];
            if (i == none_index) return null;
        }
        return self.roots[i];
    }
};

const max_attesting = preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT;
/// Validator indices the seen sets cover beyond the anchor's registry.
const seen_index_headroom = 1 << 16;

const aggregate_shards = 16;

const AggregateKey = struct {
    data_root: [32]u8,
    committees: u64,
};

/// Gossip seen caches for one target epoch, shared by every reader: an attester bitset and the
/// aggregation bits accepted per attestation data. They live until the writer and every context
/// referencing them let go.
const SeenCaches = struct {
    allocator: std.mem.Allocator,
    epoch: u64,
    words: []std.atomic.Value(u64),
    aggregates: [aggregate_shards]AggregateShard = @splat(.{}),
    refs: std.atomic.Value(u32),

    const AggregateShard = struct {
        mutex: std.Io.Mutex = .init,
        accepted: std.AutoHashMapUnmanaged(AggregateKey, std.ArrayList([]u8)) = .empty,
    };

    fn create(allocator: std.mem.Allocator, epoch: u64, capacity: usize) !*SeenCaches {
        const words = try allocator.alloc(std.atomic.Value(u64), std.math.divCeil(usize, capacity, 64) catch unreachable);
        errdefer allocator.free(words);
        @memset(words, .init(0));
        const self = try allocator.create(SeenCaches);
        self.* = .{ .allocator = allocator, .epoch = epoch, .words = words, .refs = .init(1) };
        return self;
    }

    fn deinitAggregates(self: *SeenCaches) void {
        for (&self.aggregates) |*shard| {
            var it = shard.accepted.valueIterator();
            while (it.next()) |list| {
                for (list.items) |bits| self.allocator.free(bits);
                list.deinit(self.allocator);
            }
            shard.accepted.deinit(self.allocator);
        }
    }

    /// The post-signature step of aggregate dedup: unless an accepted aggregate for `key` already
    /// covers `bits`, stores them and returns a sequence number taken while the key's shard is
    /// locked. Check and insert must be one critical section, or two workers accept the same
    /// aggregate.
    fn acceptAggregate(self: *SeenCaches, io: std.Io, key: AggregateKey, bits: []const u8, seq: *std.atomic.Value(u64)) !?u64 {
        const shard = &self.aggregates[@intCast(std.hash.Wyhash.hash(0, std.mem.asBytes(&key)) % aggregate_shards)];
        shard.mutex.lockUncancelable(io);
        defer shard.mutex.unlock(io);
        const entry = try shard.accepted.getOrPut(self.allocator, key);
        if (!entry.found_existing) entry.value_ptr.* = .empty;
        for (entry.value_ptr.items) |accepted| {
            if (covers(accepted, bits)) return null;
        }
        const copy = try self.allocator.dupe(u8, bits);
        errdefer self.allocator.free(copy);
        try entry.value_ptr.append(self.allocator, copy);
        return seq.fetchAdd(1, .monotonic);
    }

    fn acceptedAggregates(self: *SeenCaches) usize {
        var count: usize = 0;
        for (&self.aggregates) |*shard| {
            var it = shard.accepted.valueIterator();
            while (it.next()) |list| count += list.items.len;
        }
        return count;
    }

    fn ref(self: *SeenCaches) *SeenCaches {
        _ = self.refs.fetchAdd(1, .monotonic);
        return self;
    }

    fn unref(self: *SeenCaches) void {
        if (self.refs.fetchSub(1, .acq_rel) != 1) return;
        self.deinitAggregates();
        self.allocator.free(self.words);
        self.allocator.destroy(self);
    }

    /// Marks `index` and returns whether this call was the first to do so.
    fn markFirst(self: *SeenCaches, index: u64) bool {
        const mask = @as(u64, 1) << @intCast(index % 64);
        return self.words[@intCast(index / 64)].fetchOr(mask, .monotonic) & mask == 0;
    }
};

/// Whether every bit set in `bits` is set in `superset`, for bit lists of the same committees.
fn covers(superset: []const u8, bits: []const u8) bool {
    if (superset.len != bits.len) return false;
    for (superset, bits) |a, b| {
        if (a & b != b) return false;
    }
    return true;
}

const Facts = struct {
    known: bool = false,
    target_ok: bool = false,
    shuffling_known: bool = false,
    dependent_root: [32]u8 = @splat(0),

    fn eql(a: Facts, b: Facts) bool {
        return a.known == b.known and a.target_ok == b.target_ok and a.shuffling_known == b.shuffling_known and
            std.mem.eql(u8, &a.dependent_root, &b.dependent_root);
    }
};

const AttestationResult = struct {
    facts: Facts = .{},
    /// Whether the context's shuffling for the attestation epoch has the dependent root the head
    /// implies. A worker defers to the chain thread otherwise.
    shuffling_matches: bool = false,
    indices_digest: u64 = 0,
    valid: bool = false,
    /// Attesting indices the worker wrote out. Only the worker sets it; not compared.
    attesting_len: u32 = 0,

    fn eql(a: AttestationResult, b: AttestationResult) bool {
        return a.facts.eql(b.facts) and a.shuffling_matches == b.shuffling_matches and
            a.indices_digest == b.indices_digest and a.valid == b.valid;
    }
};

const GossipContext = struct {
    allocator: std.mem.Allocator,
    slot: u64,
    epoch: u64,
    previous_shuffling: *ShufflingRc,
    current_shuffling: *ShufflingRc,
    previous_decision_root: [32]u8,
    current_decision_root: [32]u8,
    projection: Projection,
    /// The next block's attestations and synthetic ones. Their aggregation bits are borrowed from
    /// the preloaded blocks, which outlive every reader.
    attestations: []Attestation,
    expected: []AttestationResult,
    seen_previous: *SeenCaches,
    seen_current: *SeenCaches,
    sync_committee: *SyncCommitteeRc,
    sync_messages: []SyncMessage,
    sync_expected: []SyncResult,

    fn release(attachment: *anyopaque) void {
        const self: *GossipContext = @ptrCast(@alignCast(attachment));
        const allocator = self.allocator;
        self.previous_shuffling.unref();
        self.current_shuffling.unref();
        self.seen_previous.unref();
        self.seen_current.unref();
        self.sync_committee.unref();
        allocator.free(self.sync_messages);
        allocator.free(self.sync_expected);
        self.projection.deinit(allocator);
        allocator.free(self.expected);
        allocator.free(self.attestations);
        allocator.destroy(self);
    }

    fn seen(self: *const GossipContext, epoch: u64) *SeenCaches {
        return if (epoch == self.epoch) self.seen_current else self.seen_previous;
    }

    fn decisionRoot(self: *const GossipContext, epoch: u64) ?[32]u8 {
        if (epoch == self.epoch) return self.current_decision_root;
        if (epoch + 1 == self.epoch) return self.previous_decision_root;
        return null;
    }

    fn shuffling(self: *const GossipContext, epoch: u64) *const EpochShuffling {
        return if (epoch == self.epoch) self.current_shuffling.get() else self.previous_shuffling.get();
    }
};

fn attestationSigningRoot(beacon_config: *const config.BeaconConfig, state_epoch: u64, data: *const AttestationData) ![32]u8 {
    const domain = try beacon_config.getDomain(state_epoch, constants.DOMAIN_BEACON_ATTESTER, state_transition.computeStartSlotAtEpoch(data.target.epoch));
    var root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.phase0.AttestationData, data, domain, &root);
    return root;
}

fn digestIndices(indices: []const u64) u64 {
    return std.hash.Wyhash.hash(0, std.mem.sliceAsBytes(indices));
}

/// Shuffling dependent root of `epoch`: the block at the last slot before the epoch before it.
fn dependentSlot(epoch: u64) u64 {
    return state_transition.computeStartSlotAtEpoch(epoch -| 1) -| 1;
}

/// Gossip worker side: everything from the published context and the shared pubkey cache.
fn workerAttestation(
    ctx: *const GossipContext,
    att: *const Attestation,
    beacon_config: *const config.BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    indices_buf: *[max_attesting]u64,
) !AttestationResult {
    var result: AttestationResult = .{};
    const data = &att.data;
    const head = ctx.projection.find(&data.beacon_block_root) orelse return result;
    result.facts.known = true;
    const target = ctx.projection.ancestorAt(head, state_transition.computeStartSlotAtEpoch(data.target.epoch)) orelse return result;
    result.facts.target_ok = std.mem.eql(u8, &target, &data.target.root);
    if (!result.facts.target_ok) return result;
    const dependent = ctx.projection.ancestorAt(head, dependentSlot(data.target.epoch)) orelse return result;
    result.facts.shuffling_known = true;
    result.facts.dependent_root = dependent;
    const decision_root = ctx.decisionRoot(data.target.epoch) orelse return result;
    result.shuffling_matches = std.mem.eql(u8, &decision_root, &dependent);
    if (!result.shuffling_matches) return result;

    const shuffling = ctx.shuffling(data.target.epoch);
    const slot_committees = shuffling.committees[data.slot % preset.SLOTS_PER_EPOCH];
    var committee_indices: [preset.MAX_COMMITTEES_PER_SLOT]usize = undefined;
    const committee_count = try att.committee_bits.getTrueBitIndexes(&committee_indices);
    var len: usize = 0;
    var offset: usize = 0;
    for (committee_indices[0..committee_count]) |committee_index| {
        if (committee_index >= slot_committees.len) return error.CommitteeIndexOutOfRange;
        const committee = slot_committees[committee_index];
        for (committee, 0..) |validator_index, i| {
            if (try att.aggregation_bits.get(offset + i)) {
                indices_buf[len] = validator_index;
                len += 1;
            }
        }
        offset += committee.len;
    }
    if (offset != att.aggregation_bits.bit_len) return error.AggregationBitsLength;
    const indices = indices_buf[0..len];
    result.indices_digest = digestIndices(indices);
    result.attesting_len = @intCast(len);

    const pubkey = try pubkey_cache.aggregateIndices(io, u64, indices);
    const signing_root = try attestationSigningRoot(beacon_config, ctx.epoch, data);
    const signature = try bls.Signature.uncompress(&att.signature);
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return result;
    result.valid = true;
    return result;
}

/// The canonical chain from `state`'s `block_roots`, newest first, back to the window start.
fn oracleChain(allocator: std.mem.Allocator, state: *fork_types.BeaconState(fork), head: ChainNode) ![]ChainNode {
    var nodes: std.ArrayList(ChainNode) = .empty;
    errdefer nodes.deinit(allocator);
    try nodes.append(allocator, head);
    nodes.items[0].parent = @splat(0);
    const window_start = head.slot -| projection_window;
    var current: ?ChainNode = null;
    var s = head.slot;
    while (s > 0) {
        s -= 1;
        const root = (try state_transition.getBlockRootAtSlot(fork, state, s)).*;
        if (std.mem.eql(u8, &root, &nodes.items[nodes.items.len - 1].root)) continue;
        if (current) |c| {
            if (std.mem.eql(u8, &c.root, &root)) {
                current.?.slot = s;
                continue;
            }
            if (c.slot < window_start) break;
            try nodes.append(allocator, c);
        }
        current = .{ .root = root, .slot = s, .parent = @splat(0) };
    }
    if (current) |c| if (c.slot >= window_start) try nodes.append(allocator, c);
    // Newest first, so each node's parent is the next one.
    for (nodes.items[0 .. nodes.items.len - 1], nodes.items[1..]) |*child, parent| child.parent = parent.root;
    return nodes.toOwnedSlice(allocator);
}

/// The writer's reference block tree: the canonical chain read from the state plus the side forks.
const OracleTree = struct {
    canonical: []const ChainNode,
    forks: []const ChainNode,
    head_slot: u64,

    fn find(self: OracleTree, root: *const [32]u8) ?ChainNode {
        for (self.canonical) |node| if (std.mem.eql(u8, &node.root, root)) return node;
        for (self.forks) |node| if (inWindow(node, self.head_slot) and std.mem.eql(u8, &node.root, root)) return node;
        return null;
    }

    fn ancestorAt(self: OracleTree, root: [32]u8, slot: u64) ?[32]u8 {
        var node = self.find(&root) orelse return null;
        while (node.slot > slot) node = self.find(&node.parent) orelse return null;
        return node.root;
    }
};

/// Writer side reference: chain facts from the state's `block_roots`, attesting indices from the
/// epoch cache, per-validator pubkeys and `fastAggregateVerify`.
fn writerAttestation(
    allocator: std.mem.Allocator,
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    tree: OracleTree,
    att: *const Attestation,
) !AttestationResult {
    var result: AttestationResult = .{};
    const data = &att.data;
    const head = data.beacon_block_root;
    if (tree.find(&head) == null) return result;
    result.facts.known = true;
    const target = tree.ancestorAt(head, state_transition.computeStartSlotAtEpoch(data.target.epoch)) orelse return result;
    result.facts.target_ok = std.mem.eql(u8, &target, &data.target.root);
    if (!result.facts.target_ok) return result;
    const dependent = tree.ancestorAt(head, dependentSlot(data.target.epoch)) orelse return result;
    result.facts.shuffling_known = true;
    result.facts.dependent_root = dependent;
    const epoch_cache = cached.epoch_cache;
    const decision_root = if (data.target.epoch == epoch_cache.epoch)
        epoch_cache.current_decision_root
    else if (data.target.epoch + 1 == epoch_cache.epoch)
        epoch_cache.previous_decision_root
    else
        return result;
    result.shuffling_matches = std.mem.eql(u8, &decision_root, &dependent);
    if (!result.shuffling_matches) return result;

    var indices = try epoch_cache.getAttestingIndices(fork, allocator, att);
    defer indices.deinit(allocator);
    result.indices_digest = digestIndices(indices.items);

    const pubkeys = try allocator.alloc(bls.PublicKey, indices.items.len);
    defer allocator.free(pubkeys);
    try epoch_cache.pubkey_cache.getPubkeys(io, indices.items, pubkeys);
    const signing_root = try attestationSigningRoot(beacon_config, epoch_cache.epoch, data);
    const signature = try bls.Signature.uncompress(&att.signature);
    result.valid = try state_transition.bls.fastAggregateVerify(&signing_root, pubkeys, &signature, .{ .sig_groupcheck = true });
    return result;
}

/// A sync committee signature over `block_root` at `slot`, shaped like a gossip contribution
/// covering the whole committee.
const SyncMessage = struct {
    slot: u64,
    block_root: [32]u8,
    /// Borrowed from the preloaded next block.
    aggregate: *const SyncAggregate,
};

const SyncResult = struct {
    known: bool = false,
    participants: u32 = 0,
    valid: bool = false,

    fn eql(a: SyncResult, b: SyncResult) bool {
        return a.known == b.known and a.participants == b.participants and a.valid == b.valid;
    }
};

fn syncSigningRoot(beacon_config: *const config.BeaconConfig, state_epoch: u64, msg: *const SyncMessage) ![32]u8 {
    const domain = try beacon_config.getDomain(state_epoch, constants.DOMAIN_SYNC_COMMITTEE, msg.slot);
    var root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.primitive.Root, &msg.block_root, domain, &root);
    return root;
}

/// Gossip worker side: participants from the published sync committee cache.
fn workerSync(
    ctx: *const GossipContext,
    msg: *const SyncMessage,
    beacon_config: *const config.BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
) !SyncResult {
    var result: SyncResult = .{};
    if (ctx.projection.find(&msg.block_root) == null) return result;
    result.known = true;
    var committee = ctx.sync_committee.get();
    const members = try committee.getValidatorIndices();
    var participants: [preset.SYNC_COMMITTEE_SIZE]u64 = undefined;
    var len: usize = 0;
    for (members, 0..) |validator_index, i| {
        if (try msg.aggregate.sync_committee_bits.get(i)) {
            participants[len] = validator_index;
            len += 1;
        }
    }
    result.participants = @intCast(len);
    if (len == 0) return result;
    const pubkey = try pubkey_cache.aggregateIndices(io, u64, participants[0..len]);
    const signing_root = try syncSigningRoot(beacon_config, ctx.epoch, msg);
    const signature = try bls.Signature.uncompress(&msg.aggregate.sync_committee_signature);
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return result;
    result.valid = true;
    return result;
}

/// Writer side reference: pubkeys straight from the state's current sync committee.
fn writerSync(
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    tree: OracleTree,
    committee_pubkeys: []const bls.PublicKey,
    msg: *const SyncMessage,
) !SyncResult {
    _ = io;
    var result: SyncResult = .{};
    if (tree.find(&msg.block_root) == null) return result;
    result.known = true;
    var participants: [preset.SYNC_COMMITTEE_SIZE]bls.PublicKey = undefined;
    var len: usize = 0;
    for (committee_pubkeys, 0..) |pubkey, i| {
        if (try msg.aggregate.sync_committee_bits.get(i)) {
            participants[len] = pubkey;
            len += 1;
        }
    }
    result.participants = @intCast(len);
    if (len == 0) return result;
    const signing_root = try syncSigningRoot(beacon_config, cached.epoch_cache.epoch, msg);
    const signature = try bls.Signature.uncompress(&msg.aggregate.sync_committee_signature);
    result.valid = try state_transition.bls.fastAggregateVerify(&signing_root, participants[0..len], &signature, .{ .sig_groupcheck = true });
    return result;
}

fn committeePubkeys(allocator: std.mem.Allocator, cached: *CachedBeaconState) ![]bls.PublicKey {
    var committee: consensus_types.altair.SyncCommittee.Type = undefined;
    try cached.state.castToFork(fork).inner.getValue(allocator, "current_sync_committee", &committee);
    const pubkeys = try allocator.alloc(bls.PublicKey, committee.pubkeys.len);
    errdefer allocator.free(pubkeys);
    for (&committee.pubkeys, pubkeys) |*bytes, *pubkey| pubkey.* = try bls.PublicKey.uncompress(bytes);
    return pubkeys;
}

fn blockSyncAggregate(block: *const fork_types.AnySignedBeaconBlock) !*const SyncAggregate {
    return block.beaconBlock().beaconBlockBody().syncAggregate();
}

fn blockAttestations(block: *const fork_types.AnySignedBeaconBlock) []const Attestation {
    const body = block.beaconBlock().beaconBlockBody();
    return switch (body.attestations().items()) {
        .electra => |items| items,
        else => unreachable,
    };
}

/// Builds the context published with `cached`, whose head block is the last `chain` node.
fn buildContext(
    allocator: std.mem.Allocator,
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    chain: []const ChainNode,
    forks: []const ChainNode,
    block_attestations: []const Attestation,
    seen_previous: *SeenCaches,
    seen_current: *SeenCaches,
    next_block: *const fork_types.AnySignedBeaconBlock,
    counts: *ResultCounts,
) !*GossipContext {
    const state = cached.state.castToFork(fork);
    const head = chain[chain.len - 1];
    const oracle = try oracleChain(allocator, state, head);
    defer allocator.free(oracle);
    const tree: OracleTree = .{ .canonical = oracle, .forks = forks, .head_slot = head.slot };

    const synthetic: usize = if (block_attestations.len > 0) synthetic_per_context else 0;
    const attestations = try allocator.alloc(Attestation, block_attestations.len + synthetic);
    errdefer allocator.free(attestations);
    @memcpy(attestations[0..block_attestations.len], block_attestations);
    var rng = std.Random.DefaultPrng.init(head.slot *% 0x2545f4914f6cdd1d);
    for (attestations[block_attestations.len..]) |*att| {
        att.* = syntheticAttestation(rng.random(), tree, forks, block_attestations);
    }

    const expected = try allocator.alloc(AttestationResult, attestations.len);
    errdefer allocator.free(expected);
    for (attestations, expected) |*att, *result| {
        result.* = try writerAttestation(allocator, io, beacon_config, cached, tree, att);
        counts.add(result.*);
    }

    // The next block's sync aggregate signs this head; synthetic ones claim a side fork or an
    // unknown root with the same signature.
    const next_sync_aggregate = try blockSyncAggregate(next_block);
    const sync_slot = next_block.beaconBlock().slot() - 1;
    const sync_messages = try allocator.alloc(SyncMessage, 3);
    errdefer allocator.free(sync_messages);
    sync_messages[0] = .{ .slot = sync_slot, .block_root = head.root, .aggregate = next_sync_aggregate };
    sync_messages[1] = .{ .slot = sync_slot, .block_root = undefined, .aggregate = next_sync_aggregate };
    rng.random().bytes(&sync_messages[1].block_root);
    sync_messages[2] = sync_messages[0];
    for (forks) |node| {
        if (inWindow(node, head.slot)) sync_messages[2].block_root = node.root;
    }
    const committee_pubkeys = try committeePubkeys(allocator, cached);
    defer allocator.free(committee_pubkeys);
    const sync_expected = try allocator.alloc(SyncResult, sync_messages.len);
    errdefer allocator.free(sync_expected);
    for (sync_messages, sync_expected) |*msg, *result| {
        result.* = try writerSync(io, beacon_config, cached, tree, committee_pubkeys, msg);
        counts.addSync(result.*);
    }

    var projection = try Projection.build(allocator, chain, forks);
    errdefer projection.deinit(allocator);
    const slot = try state.slot();
    const ctx = try allocator.create(GossipContext);
    const epoch_cache = cached.epoch_cache;
    ctx.* = .{
        .allocator = allocator,
        .slot = slot,
        .epoch = epoch_cache.epoch,
        .previous_shuffling = epoch_cache.previous_shuffling.ref(),
        .current_shuffling = epoch_cache.current_shuffling.ref(),
        .previous_decision_root = epoch_cache.previous_decision_root,
        .current_decision_root = epoch_cache.current_decision_root,
        .projection = projection,
        .attestations = attestations,
        .expected = expected,
        .seen_previous = seen_previous.ref(),
        .seen_current = seen_current.ref(),
        .sync_committee = epoch_cache.current_sync_committee_indexed.ref(),
        .sync_messages = sync_messages,
        .sync_expected = sync_expected,
    };
    return ctx;
}

/// A gossip attestation that is not in the block: a real one with its head or target replaced,
/// to reach the unknown head, wrong target, other shuffling and bad signature outcomes. It shares
/// the real attestation's aggregation bits, which outlive every context.
fn syntheticAttestation(random: std.Random, tree: OracleTree, forks: []const ChainNode, real: []const Attestation) Attestation {
    var att = real[random.uintLessThan(usize, real.len)];
    const data = &att.data;
    const kind = random.uintLessThan(u32, 4);
    if (kind == 3) {
        random.bytes(&data.target.root);
        return att;
    }
    var fork_head: ?ChainNode = null;
    if (kind != 0) {
        var eligible: u32 = 0;
        for (forks) |node| {
            if (!inWindow(node, tree.head_slot) or node.slot > data.slot) continue;
            eligible += 1;
            if (random.uintLessThan(u32, eligible) == 0) fork_head = node;
        }
    }
    const node = fork_head orelse {
        random.bytes(&data.beacon_block_root);
        return att;
    };
    data.beacon_block_root = node.root;
    // Kind 2 votes for the fork's own target, so only the shuffling or the signature can fail.
    if (kind == 2) {
        if (tree.ancestorAt(node.root, state_transition.computeStartSlotAtEpoch(data.target.epoch))) |target| data.target.root = target;
    }
    return att;
}

/// Grows a side fork off a canonical block up to `max_depth` blocks behind the head, or off an
/// earlier fork, and prunes forks that left the window.
fn growForks(allocator: std.mem.Allocator, random: std.Random, chain: []const ChainNode, forks: *std.ArrayList(ChainNode)) !void {
    const head_slot = chain[chain.len - 1].slot;
    var i: usize = 0;
    while (i < forks.items.len) {
        if (inWindow(forks.items[i], head_slot)) i += 1 else _ = forks.swapRemove(i);
    }
    if (random.boolean()) return;

    const max_depth = 100;
    const parent = if (forks.items.len > 0 and random.uintLessThan(u32, 3) == 0)
        forks.items[random.uintLessThan(usize, forks.items.len)]
    else
        chain[chain.len - 1 - random.uintLessThan(usize, @min(max_depth, chain.len))];
    if (!inWindow(parent, head_slot) or parent.slot >= head_slot) return;
    var node: ChainNode = .{
        .root = undefined,
        .slot = parent.slot + 1 + random.uintLessThan(u64, head_slot - parent.slot),
        .parent = parent.root,
    };
    random.bytes(&node.root);
    try forks.append(allocator, node);
}

const ResultCounts = struct {
    total: u32 = 0,
    unknown_head: u32 = 0,
    bad_target: u32 = 0,
    deferred: u32 = 0,
    valid: u32 = 0,
    invalid: u32 = 0,

    sync_valid: u32 = 0,
    sync_invalid: u32 = 0,
    sync_unknown: u32 = 0,

    fn addSync(self: *ResultCounts, r: SyncResult) void {
        if (!r.known) {
            self.sync_unknown += 1;
        } else if (r.valid) {
            self.sync_valid += 1;
        } else {
            self.sync_invalid += 1;
        }
    }

    fn add(self: *ResultCounts, r: AttestationResult) void {
        self.total += 1;
        if (!r.facts.known) {
            self.unknown_head += 1;
        } else if (!r.facts.target_ok) {
            self.bad_target += 1;
        } else if (!r.shuffling_matches) {
            self.deferred += 1;
        } else if (r.valid) {
            self.valid += 1;
        } else {
            self.invalid += 1;
        }
    }
};

/// The writer's own reference to every epoch's seen set.
const SeenSets = struct {
    capacity: usize,
    sets: std.ArrayList(*SeenCaches) = .empty,

    fn get(self: *SeenSets, allocator: std.mem.Allocator, epoch: u64) !*SeenCaches {
        for (self.sets.items) |set| if (set.epoch == epoch) return set;
        const set = try SeenCaches.create(allocator, epoch, self.capacity);
        errdefer set.unref();
        try self.sets.append(allocator, set);
        return set;
    }

    fn deinit(self: *SeenSets, allocator: std.mem.Allocator) void {
        for (self.sets.items) |set| set.unref();
        self.sets.deinit(allocator);
    }

    /// After the readers joined: each set's bits must be exactly the union of what the readers
    /// marked, and the readers' first-seen counts must add up to the bits set. Returns whether
    /// a set failed.
    fn check(self: *const SeenSets, readers: []const Reader, first_epoch: u64, out: *std.Io.Writer) !bool {
        var failed = false;
        var total_bits: u64 = 0;
        var total_marks: u64 = 0;
        for (self.sets.items) |set| {
            const e: usize = @intCast(set.epoch - first_epoch);
            var bits: u64 = 0;
            var union_mismatch = false;
            for (set.words, 0..) |*word, w| {
                const value = word.load(.monotonic);
                bits += @popCount(value);
                var merged: u64 = 0;
                for (readers) |reader| {
                    if (reader.marked[e]) |marked| merged |= marked[w];
                }
                union_mismatch = union_mismatch or merged != value;
            }
            var marks: u64 = 0;
            for (readers) |reader| marks += reader.first_marks[e];
            total_bits += bits;
            total_marks += marks;
            if (bits != marks or union_mismatch) {
                failed = true;
                try out.print("SEEN MISMATCH epoch {}: bits {} first marks {} union mismatch {}\n", .{ set.epoch, bits, marks, union_mismatch });
            }
        }
        try out.print("seen sets {}: {} attesters marked, {} first-seen marks\n", .{ self.sets.items.len, total_bits, total_marks });
        return failed;
    }
};

const AcceptedAggregate = struct {
    seq: u64,
    epoch: u64,
    key: AggregateKey,
    /// Borrowed from the preloaded blocks.
    bits: []const u8,

    fn lessThan(_: void, a: AcceptedAggregate, b: AcceptedAggregate) bool {
        return a.seq < b.seq;
    }
};

/// Replays every reader's accepted aggregates in the order their shard locks granted them: an
/// aggregate must never be accepted while an earlier accepted one for the same data covers it,
/// and the caches must hold exactly the accepted ones. Returns whether the check failed.
fn checkAggregates(allocator: std.mem.Allocator, readers: []const Reader, sets: []const *SeenCaches, out: *std.Io.Writer) !bool {
    var log: std.ArrayList(AcceptedAggregate) = .empty;
    defer log.deinit(allocator);
    var duplicates: u64 = 0;
    for (readers) |reader| {
        try log.appendSlice(allocator, reader.accepted.items);
        duplicates += reader.aggregate_duplicates;
    }
    std.mem.sort(AcceptedAggregate, log.items, {}, AcceptedAggregate.lessThan);
    var violations: u64 = 0;
    for (log.items, 0..) |later, i| {
        if (i > 0 and log.items[i - 1].seq == later.seq) violations += 1;
        for (log.items[0..i]) |earlier| {
            if (earlier.epoch == later.epoch and std.meta.eql(earlier.key, later.key) and covers(earlier.bits, later.bits)) violations += 1;
        }
    }
    var stored: usize = 0;
    for (sets) |set| stored += set.acceptedAggregates();
    try out.print("aggregates: {} accepted, {} ignored as already seen, {} stored\n", .{ log.items.len, duplicates, stored });
    if (violations == 0 and stored == log.items.len) return false;
    try out.print("AGGREGATE DEDUP MISMATCH: {} violations, {} stored for {} accepted\n", .{ violations, stored, log.items.len });
    return true;
}

const Mismatch = struct {
    slot: u64,
    what: []const u8,
};

const Reader = struct {
    id: u32,
    snapshots: *Snapshots,
    pool: *const Node.Pool,
    expected: []const Expected,
    first_slot: u64,
    shard_committee_period: u64,
    stop: *const std.atomic.Value(bool),
    writer_blocked: *const std.atomic.Value(u64),
    beacon_config: *const config.BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    checks: u64 = 0,
    attestation_checks: u64 = 0,
    sync_checks: u64 = 0,
    /// First-seen marks and the indices this reader marked, per epoch since `first_epoch`.
    first_epoch: u64,
    first_marks: [max_epochs]u64 = @splat(0),
    marked: [max_epochs]?[]u64 = @splat(null),
    indices_buf: [max_attesting]u64 = undefined,
    aggregate_seq: *std.atomic.Value(u64),
    accepted: std.ArrayList(AcceptedAggregate) = .empty,
    aggregate_duplicates: u64 = 0,
    long_holds: u64 = 0,
    rechecks: u64 = 0,
    slots_seen: u64 = 0,
    last_slot: u64 = 0,
    burst_slot: u64 = 0,
    mismatch: ?Mismatch = null,
    failed: std.atomic.Value(bool) = .init(false),

    fn run(self: *Reader) void {
        var rng = std.Random.DefaultPrng.init(0xc0ffee + self.id);
        const random = rng.random();
        while (!self.stop.load(.acquire) and self.mismatch == null) {
            const pinned = self.snapshots.acquireWith(self.id);
            defer self.snapshots.release(self.id);
            const view = StateView.init(self.pool, pinned.root);
            const ctx: *const GossipContext = @ptrCast(@alignCast(pinned.attachment.?));

            // Every reader polls for new roots, so they all reach a fresh context together. Offer
            // its valid aggregates for dedup right away, skipping the signature check the slow
            // path does, so readers race on the same keys.
            if (ctx.slot != self.burst_slot) {
                self.burst_slot = ctx.slot;
                for (ctx.attestations, ctx.expected) |*att, expected| {
                    if (!expected.valid) continue;
                    self.acceptAggregate(ctx.seen(att.data.target.epoch), att) catch |err| {
                        self.fail(ctx.slot, @errorName(err));
                        return;
                    };
                }
            }

            // Holding the pin while the writer moves on checks that a pinned tree does not change
            // underneath. A long hold lasts until the writer runs out of retired slots and stalls
            // on `RetiredFull`, then releases so the writer resumes.
            const roll = random.uintLessThan(u32, 512);
            const long_hold = roll == 0;
            const passes: u32 = if (roll < 64) 8 else 1;
            const blocked_at = self.writer_blocked.load(.acquire);
            var pass: u32 = 0;
            while (true) : (pass += 1) {
                self.check(view) catch |err| {
                    self.fail(ctx.slot, @errorName(err));
                    return;
                };
                if (self.mismatch != null) return;
                self.checkAttestations(view, ctx, random) catch |err| {
                    self.fail(ctx.slot, @errorName(err));
                    return;
                };
                if (self.mismatch != null) return;
                if (pass > 0) self.rechecks += 1;
                if (long_hold) {
                    if (self.stop.load(.acquire)) break;
                    if (self.writer_blocked.load(.acquire) == blocked_at) continue;
                    self.long_holds += 1;
                    break;
                }
                if (pass + 1 >= passes) break;
            }
        }
    }

    fn check(self: *Reader, view: StateView) !void {
        const slot = try view.slot();
        if (slot < self.first_slot or slot - self.first_slot >= self.expected.len) return self.fail(slot, "slot out of range");
        const expected = &self.expected[slot - self.first_slot];
        if (expected.slot != slot) return self.fail(slot, "no reference for slot");
        if (slot != self.last_slot) self.slots_seen += 1;
        self.last_slot = slot;

        if (!std.mem.eql(u8, &expected.root, try view.inner.hashTreeRoot())) return self.fail(slot, "state root");

        const q = Queries.init(slot, expected.validator_count);
        var d: Digest = .{};
        d.int(slot);
        d.int(try view.validatorsCount());
        for (q.validators) |index| {
            d.validator(try view.getValidator(index));
            d.int(try view.getBalance(index));
        }
        const sweep_start = try view.inner.get("next_withdrawal_validator_index");
        d.int(sweep_start);
        for (0..sweep_queries) |i| d.int(try view.getBalance((sweep_start + i) % expected.validator_count));
        const header = try view.inner.get("latest_block_header");
        d.int(try header.get("slot"));
        d.int(try header.get("proposer_index"));
        d.bytes(try (try header.get("parent_root")).hashTreeRoot());
        d.bytes(try (try header.get("state_root")).hashTreeRoot());
        d.bytes(try (try header.get("body_root")).hashTreeRoot());
        if (d.final() != expected.digest) return self.fail(slot, "validator/balance/header digest");

        const current_epoch = slot / preset.SLOTS_PER_EPOCH;
        for (q.exits, expected.exits) |exit, want| {
            const got = try readerExitValidity(view, exit.index, exit.epoch, current_epoch, self.shard_committee_period);
            if (got != want) return self.fail(slot, "voluntary exit validity");
        }
        self.checks += 1;
    }

    fn checkAttestations(self: *Reader, view: StateView, ctx: *const GossipContext, random: std.Random) !void {
        if (try view.slot() != ctx.slot) return self.fail(ctx.slot, "context does not belong to the pinned root");
        if (ctx.attestations.len == 0) return;
        for (0..attestations_per_pin) |_| {
            const i = random.uintLessThan(usize, ctx.attestations.len);
            const att = &ctx.attestations[i];
            const got = try workerAttestation(ctx, att, self.beacon_config, self.pubkey_cache, self.io, &self.indices_buf);
            if (!got.eql(ctx.expected[i])) return self.fail(ctx.slot, "attestation result");
            self.attestation_checks += 1;
            if (got.valid) {
                const seen = ctx.seen(att.data.target.epoch);
                try self.markSeen(seen, self.indices_buf[0..got.attesting_len]);
                try self.acceptAggregate(seen, att);
            }
        }
        const i = random.uintLessThan(usize, ctx.sync_messages.len);
        const got = try workerSync(ctx, &ctx.sync_messages[i], self.beacon_config, self.pubkey_cache, self.io);
        if (!got.eql(ctx.sync_expected[i])) return self.fail(ctx.slot, "sync aggregate result");
        self.sync_checks += 1;
    }

    fn markSeen(self: *Reader, seen: *SeenCaches, indices: []const u64) !void {
        const e: usize = @intCast(seen.epoch - self.first_epoch);
        if (e >= max_epochs) return error.TooManyEpochs;
        const marked = self.marked[e] orelse blk: {
            const words = try std.heap.c_allocator.alloc(u64, seen.words.len);
            @memset(words, 0);
            self.marked[e] = words;
            break :blk words;
        };
        for (indices) |index| {
            if (seen.markFirst(index)) self.first_marks[e] += 1;
            marked[@intCast(index / 64)] |= @as(u64, 1) << @intCast(index % 64);
        }
    }

    fn acceptAggregate(self: *Reader, seen: *SeenCaches, att: *const Attestation) !void {
        var key: AggregateKey = .{ .data_root = undefined, .committees = 0 };
        try consensus_types.phase0.AttestationData.hashTreeRoot(&att.data, &key.data_root);
        var committee_indices: [preset.MAX_COMMITTEES_PER_SLOT]usize = undefined;
        const committee_count = try att.committee_bits.getTrueBitIndexes(&committee_indices);
        for (committee_indices[0..committee_count]) |i| key.committees |= @as(u64, 1) << @intCast(i);
        const bits = att.aggregation_bits.data.items[0 .. (att.aggregation_bits.bit_len + 7) / 8];
        const seq = try seen.acceptAggregate(self.io, key, bits, self.aggregate_seq) orelse {
            self.aggregate_duplicates += 1;
            return;
        };
        try self.accepted.append(std.heap.c_allocator, .{ .seq = seq, .epoch = seen.epoch, .key = key, .bits = bits });
    }

    fn deinit(self: *Reader) void {
        self.accepted.deinit(std.heap.c_allocator);
        for (self.marked) |marked| if (marked) |words| std.heap.c_allocator.free(words);
    }

    fn fail(self: *Reader, slot: u64, what: []const u8) void {
        self.mismatch = .{ .slot = slot, .what = what };
        self.failed.store(true, .release);
    }
};

fn envInt(map: *const std.process.Environ.Map, name: []const u8, default: u32) !u32 {
    const value = map.get(name) orelse return default;
    return std.fmt.parseInt(u32, value, 10);
}

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    var stdout_buf: [4096]u8 = undefined;
    var stdout_file_writer = std.Io.File.stdout().writer(io, &stdout_buf);
    const stdout = &stdout_file_writer.interface;

    const reader_count = try envInt(init.environ_map, "SIM_READERS", 4);
    const block_limit = try envInt(init.environ_map, "SIM_BLOCKS", 200);
    if (reader_count == 0 or reader_count > Snapshots.max_readers) return error.InvalidReaderCount;

    const allocator = std.heap.c_allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = std.heap.c_allocator, .allocator = allocator, .pool_size = 32_000_000 });
    defer pool.deinit();

    const state_path = try std.fs.path.join(allocator, &.{ download_era_options.era_out_dir, download_era_options.era_files[0] });
    defer allocator.free(state_path);
    var state_reader = try era.Reader.open(allocator, io, config.mainnet.config, state_path);
    defer state_reader.close(allocator);
    const state_bytes = try state_reader.readSerializedState(allocator, null);
    defer allocator.free(state_bytes);

    const blocks_path = try std.fs.path.join(allocator, &.{ download_era_options.era_out_dir, download_era_options.era_files[1] });
    defer allocator.free(blocks_path);
    var blocks_reader = try era.Reader.open(allocator, io, config.mainnet.config, blocks_path);
    defer blocks_reader.close(allocator);

    const beacon_state = try allocator.create(fork_types.AnyBeaconState);
    beacon_state.* = try fork_types.AnyBeaconState.deserialize(allocator, &pool, fork, state_bytes);
    const beacon_config = config.BeaconConfig.init(config.mainnet.chain_config, (try beacon_state.genesisValidatorsRoot()).*);
    var pubkey_cache = try state_transition.PubkeyCache.initCapacity(
        allocator,
        io,
        try std.math.add(usize, try beacon_state.validatorsCount(), preset.MAX_DEPOSITS),
    );
    defer pubkey_cache.deinit();

    const anchor = try CachedBeaconState.createCachedBeaconState(allocator, io, beacon_state, .{
        .config = &beacon_config,
        .pubkey_cache = &pubkey_cache,
    }, .{ .skip_sync_committee_cache = false, .skip_sync_pubkeys = false });
    try state_transition.buildSlashingsCacheFromStateIfNeeded(allocator, anchor.state, &anchor.slashings_cache);
    _ = try anchor.state.hashTreeRootParallel(io);

    // Gossip for the state after block i is the content of block i + 1, so load them all first.
    var blocks: std.ArrayList(fork_types.AnySignedBeaconBlock) = .empty;
    defer {
        for (blocks.items) |*block| block.deinit(allocator);
        blocks.deinit(allocator);
    }
    {
        var block_slot = try anchor.state.slot() + 1;
        while (blocks.items.len < block_limit + 1 and block_slot - (try anchor.state.slot()) < max_slots) : (block_slot += 1) {
            const block_bytes = try blocks_reader.readSerializedBlock(allocator, block_slot) orelse continue;
            defer allocator.free(block_bytes);
            try blocks.append(allocator, try fork_types.AnySignedBeaconBlock.deserialize(allocator, .full, fork, block_bytes));
        }
    }
    if (blocks.items.len < 2) return error.NotEnoughBlocks;

    // The canonical chain the projection is cut from, seeded from the anchor's block roots.
    var chain: std.ArrayList(ChainNode) = .empty;
    defer chain.deinit(allocator);
    {
        const anchor_head: ChainNode = .{
            .root = blocks.items[0].beaconBlock().parentRoot().*,
            .slot = try (try anchor.state.castToFork(fork).latestBlockHeader()).get("slot"),
            .parent = @splat(0),
        };
        const seed = try oracleChain(allocator, anchor.state.castToFork(fork), anchor_head);
        defer allocator.free(seed);
        var i = seed.len;
        while (i > 0) {
            i -= 1;
            try chain.append(allocator, seed[i]);
        }
    }
    var attestation_counts: ResultCounts = .{};
    var forks: std.ArrayList(ChainNode) = .empty;
    defer forks.deinit(allocator);
    var fork_rng = std.Random.DefaultPrng.init(0x5eed);

    const first_slot = try anchor.state.slot();
    const expected = try allocator.alloc(Expected, max_slots);
    defer allocator.free(expected);
    for (expected) |*e| e.slot = std.math.maxInt(u64);

    // The writer keeps every seen set until the end, for the final check.
    var seen_sets: SeenSets = .{ .capacity = try anchor.state.validatorsCount() + seen_index_headroom };
    defer seen_sets.deinit(allocator);
    const first_epoch = (first_slot / preset.SLOTS_PER_EPOCH) -| 1;

    var snapshots = Snapshots.initWithAttachments(&pool, GossipContext.release);
    defer snapshots.deinit();
    expected[0] = try writerExpected(allocator, io, &beacon_config, anchor);
    {
        const epoch = anchor.epoch_cache.epoch;
        const ctx = try buildContext(allocator, io, &beacon_config, anchor, chain.items, forks.items, blockAttestations(&blocks.items[0]), try seen_sets.get(allocator, epoch -| 1), try seen_sets.get(allocator, epoch), &blocks.items[0], &attestation_counts);
        errdefer GossipContext.release(ctx);
        try snapshots.publishWith(anchor.state.root(), ctx);
    }

    var stop: std.atomic.Value(bool) = .init(false);
    var writer_blocked: std.atomic.Value(u64) = .init(0);
    var aggregate_seq: std.atomic.Value(u64) = .init(0);
    const readers = try allocator.alloc(Reader, reader_count);
    defer allocator.free(readers);
    const threads = try allocator.alloc(std.Thread, reader_count);
    defer allocator.free(threads);
    // Readers walk the pool, the blocks and the snapshots, so every exit stops them first.
    var spawned: usize = 0;
    defer {
        stop.store(true, .release);
        for (threads[0..spawned]) |thread| thread.join();
    }
    for (readers, threads, 0..) |*reader, *thread, i| {
        reader.* = .{
            .id = @intCast(i),
            .snapshots = &snapshots,
            .pool = &pool,
            .expected = expected,
            .first_slot = first_slot,
            .shard_committee_period = beacon_config.chain.SHARD_COMMITTEE_PERIOD,
            .stop = &stop,
            .writer_blocked = &writer_blocked,
            .beacon_config = &beacon_config,
            .pubkey_cache = &pubkey_cache,
            .io = io,
            .first_epoch = first_epoch,
            .aggregate_seq = &aggregate_seq,
        };
        thread.* = try std.Thread.spawn(.{}, Reader.run, .{reader});
        spawned += 1;
    }

    var exit_counts = std.EnumArray(VoluntaryExitValidity, u32).initFill(0);
    var retired_full: u32 = 0;
    var max_retired: u32 = 0;
    var kept: [4]?*CachedBeaconState = .{ anchor, null, null, null };
    defer for (&kept) |*entry| if (entry.*) |state| {
        state.deinit();
        allocator.destroy(state);
    };
    var next: usize = 1;
    var pre = anchor;
    var imported: u32 = 0;
    for (blocks.items[0 .. blocks.items.len - 1], blocks.items[1..]) |*block, *gossip_block| {
        const post = try state_transition.state_transition.stateTransition(
            allocator,
            io,
            pre,
            block.*,
            .{ .verify_signatures = false, .verify_proposer = false },
            null,
        );
        if (kept[next]) |old| {
            old.deinit();
            allocator.destroy(old);
        }
        kept[next] = post;
        next = (next + 1) % kept.len;
        const slot = try post.state.slot();
        var block_root: [32]u8 = undefined;
        try block.beaconBlock().hashTreeRoot(allocator, &block_root);
        try chain.append(allocator, .{ .root = block_root, .slot = slot, .parent = chain.items[chain.items.len - 1].root });
        try growForks(allocator, fork_rng.random(), chain.items, &forks);

        const e = try writerExpected(allocator, io, &beacon_config, post);
        for (e.exits) |validity| exit_counts.getPtr(validity).* += 1;
        // Written before `publish`, whose seq_cst swap orders it before any reader's root load.
        expected[slot - first_slot] = e;
        const epoch = post.epoch_cache.epoch;
        const ctx = try buildContext(allocator, io, &beacon_config, post, chain.items, forks.items, blockAttestations(gossip_block), try seen_sets.get(allocator, epoch - 1), try seen_sets.get(allocator, epoch), gossip_block, &attestation_counts);
        var blocked = false;
        while (true) {
            snapshots.publishWith(post.state.root(), ctx) catch |err| switch (err) {
                error.RetiredFull => {
                    if (!blocked) _ = writer_blocked.fetchAdd(1, .release);
                    blocked = true;
                    retired_full += 1;
                    std.Thread.yield() catch {};
                    continue;
                },
                else => {
                    GossipContext.release(ctx);
                    return err;
                },
            };
            break;
        }
        max_retired = @max(max_retired, snapshots.retired_len);
        pre = post;
        imported += 1;

        var mismatch = false;
        for (readers) |*reader| mismatch = mismatch or reader.failed.load(.acquire);
        if (mismatch) break;
    }

    stop.store(true, .release);
    for (threads) |thread| thread.join();
    spawned = 0;

    var failed = false;
    try stdout.print("blocks {} readers {} | max retired {} | writer stalls {} ({} RetiredFull retries) | exits:", .{ imported, reader_count, max_retired, writer_blocked.load(.monotonic), retired_full });
    var it = exit_counts.iterator();
    while (it.next()) |entry| if (entry.value.* > 0) try stdout.print(" {s}={}", .{ @tagName(entry.key), entry.value.* });
    try stdout.print("\nsync aggregates: valid {} invalid {} unknown root {}", .{ attestation_counts.sync_valid, attestation_counts.sync_invalid, attestation_counts.sync_unknown });
    try stdout.print("\nattestations {}: valid {} invalid {} unknown head {} bad target {} deferred {}\n", .{
        attestation_counts.total,
        attestation_counts.valid,
        attestation_counts.invalid,
        attestation_counts.unknown_head,
        attestation_counts.bad_target,
        attestation_counts.deferred,
    });
    defer for (readers) |*reader| reader.deinit();
    if (try seen_sets.check(readers, first_epoch, stdout)) failed = true;
    if (try checkAggregates(allocator, readers, seen_sets.sets.items, stdout)) failed = true;
    for (readers) |reader| {
        try stdout.print("reader {}: checks {} rechecks {} attestation checks {} sync checks {} long holds {} slots seen {}", .{ reader.id, reader.checks, reader.rechecks, reader.attestation_checks, reader.sync_checks, reader.long_holds, reader.slots_seen });
        if (reader.mismatch) |m| {
            failed = true;
            try stdout.print(" MISMATCH at slot {}: {s}", .{ m.slot, m.what });
        }
        try stdout.print("\n", .{});
    }
    try stdout.print("{s}\n", .{if (failed) "FAIL" else "PASS"});
    try stdout.flush();
    if (failed) return error.SimulationMismatch;
}
