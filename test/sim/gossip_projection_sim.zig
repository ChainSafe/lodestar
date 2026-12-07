//! Concurrency simulation for multi-threaded gossip validation over published projections.
//!
//! The chain thread alone owns the node pool and the states. It applies the real blocks of
//! `era_files[1]` to the state of `era_files[0]` and after each block publishes a `GossipContext`
//! through a `Publisher`. Worker threads validate gossip from the context, the shared
//! `PubkeyCache` and the message only, and must match the reference answers the chain thread
//! computed from its own state:
//!
//! - attestations (the next block's and synthetic ones): head, target and shuffling dependent
//!   root from the projection, committee from the published shuffling. Reference: canonical chain
//!   from the state's `block_roots`, attesting indices from the epoch cache, per-validator pubkeys.
//! - the next block's sync aggregate, also over a side fork root and an unknown root. Reference:
//!   pubkeys in the state's `current_sync_committee`.
//! - the next block's proposer and signature, also with a wrong proposer and a wrong signature.
//!   Reference: proposer from the state's lookahead, pubkey from the state's validators.
//! - voluntary exits: forged ones must fail the worker's signature check and never reach the
//!   chain thread. Exits the sim cannot sign (it has no keys) skip that check, go through the
//!   bounded request queue, and the chain thread answers with `getVoluntaryExitValidity` on its
//!   head between blocks. Every queued request must get exactly one reply; one answered by the
//!   state the request's context came from must match the reference.
//!
//! Workers also dedupe attesters and aggregates in the shared per-epoch seen caches; the run
//! replays every accepted aggregate in acceptance order and checks the attester bitsets against
//! what each worker marked. Some workers hold a context until the chain thread has replaced it
//! several times, so retired contexts are read while the chain thread reclaims others.
//!
//! Build for Linux with `-fsanitize-thread` to also catch races that happen not to change an
//! answer.
//!
//! Env: SIM_WORKERS (default 4), SIM_BLOCKS (default 200).

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const state_transition = @import("state_transition");
const fork_types = @import("fork_types");
const consensus_types = @import("consensus_types");
const config = @import("config");
const download_era_options = @import("download_era_options");
const era = @import("era");
const bls = @import("bls");
const gossip = @import("beacon_node").chain.gossip;
const GossipContext = gossip.GossipContext;
const Projection = gossip.Projection;
const SeenCaches = gossip.SeenCaches;
const validation = gossip.validation;
const state_requests = gossip.state_requests;
const ContextPublisher = gossip.Publisher(GossipContext);
const preset = state_transition.preset;
const CachedBeaconState = state_transition.CachedBeaconState;
const VoluntaryExitValidity = state_transition.VoluntaryExitValidity;
const PubkeyCache = state_transition.PubkeyCache;
const Attestation = consensus_types.electra.Attestation.Type;
const SyncAggregate = consensus_types.altair.SyncAggregate.Type;
const SignedVoluntaryExit = consensus_types.phase0.SignedVoluntaryExit.Type;
const Validator = consensus_types.phase0.Validator.Type;

const fork: config.ForkSeq = .fulu;
const max_slots = 8192;
/// Blocks older than this many slots behind the head are left out of the projection, as
/// finalization would prune them. Four epochs cover every shuffling dependent root an includable
/// attestation needs.
const projection_window = 4 * preset.SLOTS_PER_EPOCH;
const attestations_per_pin = 2;
const synthetic_attestations = 6;
const exits_per_context = 8;
const max_epochs = 64;
/// Validator indices the seen caches cover beyond the anchor's registry.
const seen_index_headroom = 1 << 16;
const exit_queue_capacity = 64;
const max_outstanding = 8;
const served_per_block = 32;
/// Contexts a long-holding worker waits to see replaced before it lets go.
const long_hold_publishes = 4;

const Block = Projection.Block;

fn inWindow(block: Block, head_slot: u64) bool {
    return block.slot + projection_window >= head_slot;
}

/// The canonical chain from `state`'s `block_roots`, newest first, back to the window start.
fn oracleChain(allocator: std.mem.Allocator, state: *fork_types.BeaconState(fork), head: Block) ![]Block {
    var blocks: std.ArrayList(Block) = .empty;
    errdefer blocks.deinit(allocator);
    try blocks.append(allocator, head);
    blocks.items[0].parent_root = @splat(0);
    const window_start = head.slot -| projection_window;
    var current: ?Block = null;
    var s = head.slot;
    while (s > 0) {
        s -= 1;
        const root = (try state_transition.getBlockRootAtSlot(fork, state, s, null)).*;
        if (std.mem.eql(u8, &root, &blocks.items[blocks.items.len - 1].root)) continue;
        if (current) |c| {
            if (std.mem.eql(u8, &c.root, &root)) {
                current.?.slot = s;
                continue;
            }
            if (c.slot < window_start) break;
            try blocks.append(allocator, c);
        }
        current = .{ .root = root, .slot = s, .parent_root = @splat(0) };
    }
    if (current) |c| if (c.slot >= window_start) try blocks.append(allocator, c);
    // Newest first, so each block's parent is the next one.
    for (blocks.items[0 .. blocks.items.len - 1], blocks.items[1..]) |*child, parent| child.parent_root = parent.root;
    return blocks.toOwnedSlice(allocator);
}

/// The chain thread's reference block tree: the canonical chain read from the state plus the
/// side forks.
const OracleTree = struct {
    canonical: []const Block,
    forks: []const Block,
    head_slot: u64,

    fn find(self: OracleTree, root: *const [32]u8) ?Block {
        for (self.canonical) |block| if (std.mem.eql(u8, &block.root, root)) return block;
        for (self.forks) |block| if (inWindow(block, self.head_slot) and std.mem.eql(u8, &block.root, root)) return block;
        return null;
    }

    fn ancestorAt(self: OracleTree, root: [32]u8, slot: u64) ?[32]u8 {
        var block = self.find(&root) orelse return null;
        while (block.slot > slot) block = self.find(&block.parent_root) orelse return null;
        return block.root;
    }
};

/// Grows a side fork off a canonical block up to `max_depth` blocks behind the head, or off an
/// earlier fork, and drops forks that left the window.
fn growForks(allocator: std.mem.Allocator, random: std.Random, chain: []const Block, forks: *std.ArrayList(Block)) !void {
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
    var block: Block = .{
        .root = undefined,
        .slot = parent.slot + 1 + random.uintLessThan(u64, head_slot - parent.slot),
        .parent_root = parent.root,
    };
    random.bytes(&block.root);
    try forks.append(allocator, block);
}

/// The projection a chain thread would cut from fork choice: the chain and forks in the window.
fn buildProjection(allocator: std.mem.Allocator, chain: []const Block, forks: []const Block) !Projection {
    const head_slot = chain[chain.len - 1].slot;
    var blocks: std.ArrayList(Block) = .empty;
    defer blocks.deinit(allocator);
    for ([_][]const Block{ chain, forks }) |list| {
        for (list) |block| if (inWindow(block, head_slot)) try blocks.append(allocator, block);
    }
    return Projection.init(allocator, blocks.items);
}

fn createContext(
    allocator: std.mem.Allocator,
    head: *CachedBeaconState,
    chain: []const Block,
    forks: []const Block,
    seen_previous: *SeenCaches,
    seen_current: *SeenCaches,
) !*GossipContext {
    var projection = try buildProjection(allocator, chain, forks);
    errdefer projection.deinit(allocator);
    return GossipContext.create(allocator, head, projection, seen_previous, seen_current);
}

/// A gossip attestation that is not in the block: a real one with its head or target replaced,
/// to reach the unknown head, wrong target, other shuffling and bad signature outcomes. It shares
/// the real attestation's aggregation bits, which outlive every worker.
fn syntheticAttestation(random: std.Random, tree: OracleTree, forks: []const Block, real: []const Attestation) Attestation {
    var att = real[random.uintLessThan(usize, real.len)];
    const data = &att.data;
    const kind = random.uintLessThan(u32, 4);
    if (kind == 3) {
        random.bytes(&data.target.root);
        return att;
    }
    var fork_head: ?Block = null;
    if (kind != 0) {
        var eligible: u32 = 0;
        for (forks) |block| {
            if (!inWindow(block, tree.head_slot) or block.slot > data.slot) continue;
            eligible += 1;
            if (random.uintLessThan(u32, eligible) == 0) fork_head = block;
        }
    }
    const block = fork_head orelse {
        random.bytes(&data.beacon_block_root);
        return att;
    };
    data.beacon_block_root = block.root;
    // Kind 2 votes for the fork's own target, so only the shuffling or the signature can fail.
    if (kind == 2) {
        if (tree.ancestorAt(block.root, state_transition.computeStartSlotAtEpoch(data.target.epoch))) |target| data.target.root = target;
    }
    return att;
}

fn digestIndices(indices: []const u64) u64 {
    if (indices.len == 0) return 0;
    return std.hash.Wyhash.hash(0, std.mem.sliceAsBytes(indices));
}

const AttestationExpected = struct {
    outcome: validation.AttestationOutcome,
    dependent_root: ?[32]u8 = null,
    indices_digest: u64 = 0,

    fn matches(self: AttestationExpected, got: validation.AttestationResult) bool {
        if (self.outcome != got.outcome) return false;
        if ((self.dependent_root == null) != (got.dependent_root == null)) return false;
        if (self.dependent_root) |root| if (!std.mem.eql(u8, &root, &got.dependent_root.?)) return false;
        return self.indices_digest == digestIndices(got.attesting_indices);
    }
};

/// Reference: chain facts from the state's `block_roots`, attesting indices from the epoch
/// cache, per-validator pubkeys and `fastAggregateVerify`.
fn writerAttestation(
    allocator: std.mem.Allocator,
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    tree: OracleTree,
    att: *const Attestation,
) !AttestationExpected {
    const data = &att.data;
    const head = data.beacon_block_root;
    if (tree.find(&head) == null) return .{ .outcome = .unknown_head };
    const target = tree.ancestorAt(head, state_transition.computeStartSlotAtEpoch(data.target.epoch)) orelse return .{ .outcome = .unknown_ancestor };
    if (!std.mem.eql(u8, &target, &data.target.root)) return .{ .outcome = .wrong_target };
    const dependent_root = tree.ancestorAt(head, validation.dependentSlot(data.target.epoch)) orelse return .{ .outcome = .unknown_ancestor };
    var result: AttestationExpected = .{ .outcome = .shuffling_unavailable, .dependent_root = dependent_root };
    const epoch_cache = cached.epoch_cache;
    const decision_root = if (data.target.epoch == epoch_cache.epoch)
        epoch_cache.current_decision_root
    else if (data.target.epoch + 1 == epoch_cache.epoch)
        epoch_cache.previous_decision_root
    else
        return result;
    if (!std.mem.eql(u8, &decision_root, &dependent_root)) return result;

    var indices = try epoch_cache.getAttestingIndices(fork, allocator, att, null);
    defer indices.deinit(allocator);
    result.indices_digest = digestIndices(indices.items);

    const pubkeys = try allocator.alloc(bls.PublicKey, indices.items.len);
    defer allocator.free(pubkeys);
    try epoch_cache.pubkey_cache.getPubkeys(io, indices.items, pubkeys);
    const signing_root = try validation.attestationSigningRoot(beacon_config, epoch_cache.epoch, data);
    result.outcome = .invalid_signature;
    const signature = bls.Signature.uncompress(&att.signature) catch return result;
    if (try state_transition.bls.fastAggregateVerify(&signing_root, pubkeys, &signature, .{ .sig_groupcheck = true })) result.outcome = .valid;
    return result;
}

/// A sync committee signature over `block_root` at `slot`, shaped like a contribution covering
/// the whole committee.
const SyncMessage = struct {
    slot: u64,
    block_root: [32]u8,
    /// Borrowed from the preloaded next block.
    aggregate: *const SyncAggregate,
};

/// Reference: pubkeys straight from the state's current sync committee.
fn writerSync(
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    tree: OracleTree,
    committee_pubkeys: []const bls.PublicKey,
    msg: *const SyncMessage,
) !validation.SyncResult {
    if (tree.find(&msg.block_root) == null) return .{ .outcome = .unknown_root };
    if (validation.syncCommitteePeriod((msg.slot +| 1) / preset.SLOTS_PER_EPOCH) != validation.syncCommitteePeriod(cached.epoch_cache.epoch)) return .{ .outcome = .committee_unavailable };
    var participants: [preset.SYNC_COMMITTEE_SIZE]bls.PublicKey = undefined;
    var len: usize = 0;
    for (committee_pubkeys, 0..) |pubkey, i| {
        if (try msg.aggregate.sync_committee_bits.get(i)) {
            participants[len] = pubkey;
            len += 1;
        }
    }
    var result: validation.SyncResult = .{ .outcome = .no_participants, .participants = @intCast(len) };
    if (len == 0) return result;
    const signing_root = try validation.syncSigningRoot(beacon_config, cached.epoch_cache.epoch, msg.slot, &msg.block_root);
    result.outcome = .invalid_signature;
    const signature = bls.Signature.uncompress(&msg.aggregate.sync_committee_signature) catch return result;
    if (try state_transition.bls.fastAggregateVerify(&signing_root, participants[0..len], &signature, .{ .sig_groupcheck = true })) result.outcome = .valid;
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

/// The signed header fields of a gossip block; the worker gets the block root as if it had
/// hashed the block itself.
const BlockMessage = struct {
    slot: u64,
    proposer_index: u64,
    parent_root: [32]u8,
    block_root: [32]u8,
    signature: [96]u8,
};

/// Reference: branch from the state's `block_roots` and decision roots, proposer from the state's
/// lookahead, pubkey from the state's validators.
fn writerBlock(allocator: std.mem.Allocator, beacon_config: *const config.BeaconConfig, cached: *CachedBeaconState, tree: OracleTree, msg: *const BlockMessage) !validation.BlockOutcome {
    const epoch = msg.slot / preset.SLOTS_PER_EPOCH;
    const epoch_cache = cached.epoch_cache;
    const decision_root = if (epoch == epoch_cache.epoch)
        epoch_cache.current_decision_root
    else if (epoch == epoch_cache.epoch + 1)
        epoch_cache.next_decision_root
    else
        return .outside_lookahead;
    if (tree.find(&msg.parent_root) == null) return .unknown_parent;
    const dependent_root = tree.ancestorAt(msg.parent_root, validation.dependentSlot(epoch)) orelse return .proposer_unavailable;
    if (!std.mem.eql(u8, &dependent_root, &decision_root)) return .proposer_unavailable;
    const proposer = cached.getBeaconProposer(msg.slot, null) catch |err| switch (err) {
        error.SlotOutsideProposerLookahead => return .outside_lookahead,
        else => return err,
    };
    if (proposer != msg.proposer_index) return .wrong_proposer;
    var validators = try cached.state.castToFork(fork).inner.getReadonly("validators");
    var validator: Validator = undefined;
    try validators.getValue(allocator, proposer, &validator);
    const pubkey = try bls.PublicKey.uncompress(&validator.pubkey);
    const signing_root = try validation.blockSigningRoot(beacon_config, cached.epoch_cache.epoch, msg.slot, &msg.block_root);
    const signature = bls.Signature.uncompress(&msg.signature) catch return .invalid_signature;
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return .invalid_signature;
    return .valid;
}

const ExitMessage = struct {
    signed: SignedVoluntaryExit,
    /// Stands for a correctly signed exit for any validator, which the sim cannot make without
    /// keys: it skips the worker's signature check. Real exits from the ERA blocks go through it.
    presigned: bool,
};

const ExitExpected = struct {
    /// The worker's signature check, for exits that are not presigned. Real exits were signed
    /// correctly, as their inclusion on chain proves.
    signature: validation.SignatureOutcome,
    /// The chain thread's answer from the state the context was built from.
    validity: VoluntaryExitValidity,
};

/// Gossip messages for one published context and the chain thread's reference answers.
const Batch = struct {
    attestations: []Attestation,
    attestation_expected: []AttestationExpected,
    sync: [3]SyncMessage,
    sync_expected: [3]validation.SyncResult,
    blocks: [5]BlockMessage,
    block_expected: [5]validation.BlockOutcome,
    exits: [exits_per_context]ExitMessage,
    exit_expected: [exits_per_context]ExitExpected,

    fn destroy(self: *Batch, allocator: std.mem.Allocator) void {
        allocator.free(self.attestations);
        allocator.free(self.attestation_expected);
        allocator.destroy(self);
    }
};

const Counts = struct {
    attestations: std.EnumArray(validation.AttestationOutcome, u32) = .initFill(0),
    sync: std.EnumArray(validation.SyncOutcome, u32) = .initFill(0),
    blocks: std.EnumArray(validation.BlockOutcome, u32) = .initFill(0),
    exit_signatures: std.EnumArray(validation.SignatureOutcome, u32) = .initFill(0),
    exits: std.EnumArray(VoluntaryExitValidity, u32) = .initFill(0),

    fn print(self: *const Counts, out: *std.Io.Writer) !void {
        try printCounts(out, "attestations", validation.AttestationOutcome, &self.attestations);
        try printCounts(out, "sync aggregates", validation.SyncOutcome, &self.sync);
        try printCounts(out, "blocks", validation.BlockOutcome, &self.blocks);
        try printCounts(out, "exit signatures", validation.SignatureOutcome, &self.exit_signatures);
        try printCounts(out, "exit validity (passed the signature check)", VoluntaryExitValidity, &self.exits);
    }
};

fn printCounts(out: *std.Io.Writer, name: []const u8, comptime E: type, counts: *const std.EnumArray(E, u32)) !void {
    try out.print("{s}:", .{name});
    for (std.enums.values(E)) |tag| {
        const count = counts.get(tag);
        if (count > 0) try out.print(" {s}={}", .{ @tagName(tag), count });
    }
    try out.print("\n", .{});
}

fn blockAttestations(block: *const fork_types.AnySignedBeaconBlock) []const Attestation {
    const body = block.beaconBlock().beaconBlockBody();
    return switch (body.attestations().items()) {
        .electra => |items| items,
        else => unreachable,
    };
}

/// Builds the gossip of `cached`, whose head is the last `chain` block. `next_block` supplies the
/// attestations, sync aggregate and block to validate; `other_block` a valid signature by another
/// proposer; `real_exits` correctly signed exits.
fn buildBatch(
    allocator: std.mem.Allocator,
    io: std.Io,
    beacon_config: *const config.BeaconConfig,
    cached: *CachedBeaconState,
    chain: []const Block,
    forks: []const Block,
    next_block: *const fork_types.AnySignedBeaconBlock,
    other_block: *const fork_types.AnySignedBeaconBlock,
    real_exits: []const SignedVoluntaryExit,
    counts: *Counts,
) !*Batch {
    const state = cached.state.castToFork(fork);
    const head = chain[chain.len - 1];
    const canonical = try oracleChain(allocator, state, head);
    defer allocator.free(canonical);
    const tree: OracleTree = .{ .canonical = canonical, .forks = forks, .head_slot = head.slot };
    var rng = std.Random.DefaultPrng.init(head.slot *% 0x2545f4914f6cdd1d);
    const random = rng.random();

    const batch = try allocator.create(Batch);
    errdefer allocator.destroy(batch);

    const real = blockAttestations(next_block);
    const synthetic: usize = if (real.len > 0) synthetic_attestations else 0;
    const attestations = try allocator.alloc(Attestation, real.len + synthetic);
    errdefer allocator.free(attestations);
    @memcpy(attestations[0..real.len], real);
    for (attestations[real.len..]) |*att| att.* = syntheticAttestation(random, tree, forks, real);

    const attestation_expected = try allocator.alloc(AttestationExpected, attestations.len);
    errdefer allocator.free(attestation_expected);
    for (attestations, attestation_expected) |*att, *expected| {
        expected.* = try writerAttestation(allocator, io, beacon_config, cached, tree, att);
        counts.attestations.getPtr(expected.outcome).* += 1;
    }

    batch.attestations = attestations;
    batch.attestation_expected = attestation_expected;

    // The next block's sync aggregate signs this head; the others claim an unknown root and a
    // side fork with the same signature.
    const next = next_block.beaconBlock();
    const sync_aggregate = try next.beaconBlockBody().syncAggregate();
    batch.sync = @splat(.{ .slot = next.slot() - 1, .block_root = head.root, .aggregate = sync_aggregate });
    random.bytes(&batch.sync[1].block_root);
    for (forks) |block_in_fork| {
        if (inWindow(block_in_fork, head.slot)) batch.sync[2].block_root = block_in_fork.root;
    }
    const committee_pubkeys = try committeePubkeys(allocator, cached);
    defer allocator.free(committee_pubkeys);
    for (&batch.sync, &batch.sync_expected) |*msg, *expected| {
        expected.* = try writerSync(beacon_config, cached, tree, committee_pubkeys, msg);
        counts.sync.getPtr(expected.outcome).* += 1;
    }
    switch (batch.sync_expected[0].outcome) {
        .valid, .no_participants, .committee_unavailable => {},
        else => return error.RealSyncAggregateRejected,
    }

    var next_root: [32]u8 = undefined;
    try next.hashTreeRoot(&next_root);
    batch.blocks = @splat(.{
        .slot = next.slot(),
        .proposer_index = next.proposerIndex(),
        .parent_root = next.parentRoot().*,
        .block_root = next_root,
        .signature = next_block.signature().*,
    });
    batch.blocks[1].proposer_index = (next.proposerIndex() + 1) % try state.validatorsCount();
    batch.blocks[2].signature = other_block.signature().*;
    random.bytes(&batch.blocks[3].parent_root);
    // A side fork parent, which may have branched before the proposers' dependent block.
    var eligible: u32 = 0;
    for (forks) |block_in_fork| {
        if (!inWindow(block_in_fork, head.slot) or block_in_fork.slot >= next.slot()) continue;
        eligible += 1;
        if (random.uintLessThan(u32, eligible) == 0) batch.blocks[4].parent_root = block_in_fork.root;
    }
    for (&batch.blocks, &batch.block_expected) |*msg, *expected| {
        expected.* = try writerBlock(allocator, beacon_config, cached, tree, msg);
        counts.blocks.getPtr(expected.*).* += 1;
    }
    if (batch.block_expected[0] != .valid) return error.RealBlockRejected;

    const validator_count = try state.validatorsCount();
    const epoch = cached.epoch_cache.epoch;
    for (&batch.exits, &batch.exit_expected) |*exit, *expected| {
        // 0: unknown validator, 1: random signature bytes, 2: real exit with another valid
        // signature, 3: real exit, 4..7: presigned.
        const kind = random.uintLessThan(u32, 8);
        exit.* = .{
            .signed = .{
                .message = .{
                    .epoch = epoch -| 1 + random.uintLessThan(u64, 3),
                    .validator_index = if (kind == 0) validator_count + 1_000_000 else random.uintLessThan(u64, validator_count),
                },
                .signature = undefined,
            },
            .presigned = kind >= 4,
        };
        random.bytes(&exit.signed.signature);
        if (kind == 2 or kind == 3) exit.signed = real_exits[random.uintLessThan(usize, real_exits.len)];
        if (kind == 2) exit.signed.signature = other_block.signature().*;
        expected.* = .{
            .signature = switch (kind) {
                0 => .unknown_validator,
                1, 2 => .invalid_signature,
                else => .valid,
            },
            .validity = try state_transition.getVoluntaryExitValidity(fork, io, beacon_config, cached.epoch_cache, state, &exit.signed, false, null),
        };
        if (!exit.presigned) counts.exit_signatures.getPtr(expected.signature).* += 1;
        if (expected.signature == .valid) counts.exits.getPtr(expected.validity).* += 1;
    }
    return batch;
}

/// The chain thread's own reference to every epoch's seen caches, kept until the end.
const SeenSets = struct {
    capacity: usize,
    sets: std.ArrayList(*SeenCaches) = .empty,

    fn get(self: *SeenSets, allocator: std.mem.Allocator, epoch: u64) !*SeenCaches {
        for (self.sets.items) |set| if (set.epoch == epoch) return set;
        try self.sets.ensureUnusedCapacity(allocator, 1);
        const set = try SeenCaches.create(allocator, epoch, self.capacity);
        self.sets.appendAssumeCapacity(set);
        return set;
    }

    fn deinit(self: *SeenSets, allocator: std.mem.Allocator) void {
        for (self.sets.items) |set| set.unref();
        self.sets.deinit(allocator);
    }

    /// Each set's bits must be exactly the union of what workers marked, and the workers'
    /// first-seen counts must add up to the bits set. Returns whether a set failed.
    fn check(self: *const SeenSets, workers: []const Worker, first_epoch: u64, out: *std.Io.Writer) !bool {
        var failed = false;
        var total_bits: u64 = 0;
        var total_marks: u64 = 0;
        for (self.sets.items) |set| {
            const e: usize = @intCast(set.epoch - first_epoch);
            var bits: u64 = 0;
            var union_mismatch = false;
            for (set.attesters, 0..) |*word, w| {
                const value = word.load(.monotonic);
                bits += @popCount(value);
                var merged: u64 = 0;
                for (workers) |worker| {
                    if (worker.marked[e]) |marked| merged |= marked[w];
                }
                union_mismatch = union_mismatch or merged != value;
            }
            var marks: u64 = 0;
            for (workers) |worker| marks += worker.first_marks[e];
            total_bits += bits;
            total_marks += marks;
            if (bits != marks or union_mismatch) {
                failed = true;
                try out.print("SEEN MISMATCH epoch {}: bits {} first marks {} union mismatch {}\n", .{ set.epoch, bits, marks, union_mismatch });
            }
        }
        try out.print("seen caches {}: {} attesters marked, {} first-seen marks\n", .{ self.sets.items.len, total_bits, total_marks });
        return failed;
    }
};

const AcceptedAggregate = struct {
    epoch: u64,
    seq: u64,
    key: SeenCaches.AggregateKey,
    /// Borrowed from the preloaded blocks.
    bits: []const u8,

    fn lessThan(_: void, a: AcceptedAggregate, b: AcceptedAggregate) bool {
        if (a.epoch != b.epoch) return a.epoch < b.epoch;
        return a.seq < b.seq;
    }
};

/// Replays every worker's accepted aggregates in acceptance order: an aggregate must never be
/// accepted while an earlier accepted one for the same key covers it, and the caches must count
/// exactly the accepted ones. Returns whether the check failed.
fn checkAggregates(allocator: std.mem.Allocator, workers: []const Worker, sets: []const *SeenCaches, out: *std.Io.Writer) !bool {
    var log: std.ArrayList(AcceptedAggregate) = .empty;
    defer log.deinit(allocator);
    var duplicates: u64 = 0;
    for (workers) |worker| {
        try log.appendSlice(allocator, worker.accepted.items);
        duplicates += worker.aggregate_duplicates;
    }
    std.mem.sort(AcceptedAggregate, log.items, {}, AcceptedAggregate.lessThan);
    var violations: u64 = 0;
    for (log.items, 0..) |later, i| {
        if (i > 0 and log.items[i - 1].epoch == later.epoch and log.items[i - 1].seq == later.seq) violations += 1;
        for (log.items[0..i]) |earlier| {
            if (earlier.epoch == later.epoch and std.meta.eql(earlier.key, later.key) and SeenCaches.covers(earlier.bits, later.bits)) violations += 1;
        }
    }
    var stored: u64 = 0;
    for (sets) |set| stored += set.accepted_aggregates.load(.monotonic);
    try out.print("aggregates: {} accepted, {} ignored as already seen, {} counted by the caches\n", .{ log.items.len, duplicates, stored });
    if (violations == 0 and stored == log.items.len) return false;
    try out.print("AGGREGATE DEDUP MISMATCH: {} violations, {} counted for {} accepted\n", .{ violations, stored, log.items.len });
    return true;
}

const PendingExit = struct {
    context_slot: u64,
    exit: consensus_types.phase0.VoluntaryExit.Type,
    expected: VoluntaryExitValidity,
};

const Mismatch = struct {
    slot: u64,
    what: []const u8,
};

const Worker = struct {
    id: u32,
    publisher: *ContextPublisher,
    published: *const std.atomic.Value(u64),
    batches: []const ?*Batch,
    first_slot: u64,
    stop: *const std.atomic.Value(bool),
    beacon_config: *const config.BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    exit_requests: *state_requests.ExitRequests,
    replies: *state_requests.ExitReplies,
    pending: [max_outstanding]?PendingExit = @splat(null),
    outstanding: u32 = 0,

    attestation_checks: u64 = 0,
    sync_checks: u64 = 0,
    block_checks: u64 = 0,
    exit_gate_checks: u64 = 0,
    exits_submitted: u64 = 0,
    exits_dropped: u64 = 0,
    replies_same_state: u64 = 0,
    replies_later_state: u64 = 0,
    long_holds: u64 = 0,
    rechecks: u64 = 0,
    contexts_seen: u64 = 0,
    last_slot: u64 = 0,
    burst_slot: u64 = std.math.maxInt(u64),
    /// First-seen marks and the indices this worker marked, per epoch since `first_epoch`.
    first_epoch: u64,
    first_marks: [max_epochs]u64 = @splat(0),
    marked: [max_epochs]?[]u64 = @splat(null),
    indices_buf: [validation.max_attesting_indices]u64 = undefined,
    accepted: std.ArrayList(AcceptedAggregate) = .empty,
    aggregate_duplicates: u64 = 0,
    mismatch: ?Mismatch = null,
    failed: std.atomic.Value(bool) = .init(false),

    fn run(self: *Worker) void {
        self.loop() catch |err| self.fail(self.last_slot, @errorName(err));
    }

    fn loop(self: *Worker) !void {
        var rng = std.Random.DefaultPrng.init(0xc0ffee + self.id);
        const random = rng.random();
        while (!self.stop.load(.acquire) and self.mismatch == null) {
            const entry = self.publisher.acquire(self.io) orelse continue;
            defer ContextPublisher.release(entry);
            const ctx = entry.value;
            if (ctx.slot < self.first_slot or ctx.slot - self.first_slot >= self.batches.len) return self.fail(ctx.slot, "context slot out of range");
            const batch = self.batches[@intCast(ctx.slot - self.first_slot)] orelse return self.fail(ctx.slot, "no batch for context");
            if (ctx.slot != self.last_slot) self.contexts_seen += 1;
            self.last_slot = ctx.slot;

            // Every worker polls for new contexts, so they reach a fresh one together. Offer its
            // valid aggregates right away so workers race on the same keys.
            if (ctx.slot != self.burst_slot) {
                self.burst_slot = ctx.slot;
                for (batch.attestations, batch.attestation_expected) |*att, expected| {
                    if (expected.outcome == .valid) try self.acceptAggregate(ctx, att);
                }
            }

            try self.drainReplies();

            // A long hold keeps the context until the chain thread has replaced it several
            // times, so it is read while retired.
            const roll = random.uintLessThan(u32, 256);
            const long_hold = roll == 0;
            const passes: u32 = if (roll < 16) 8 else 1;
            const published_at = self.published.load(.acquire);
            var pass: u32 = 0;
            while (true) : (pass += 1) {
                try self.check(ctx, batch, random);
                if (self.mismatch != null) return;
                if (pass > 0) self.rechecks += 1;
                if (long_hold) {
                    if (self.stop.load(.acquire)) break;
                    if (self.published.load(.acquire) < published_at + long_hold_publishes) continue;
                    self.long_holds += 1;
                    break;
                }
                if (pass + 1 >= passes) break;
            }
        }
    }

    fn check(self: *Worker, ctx: *const GossipContext, batch: *const Batch, random: std.Random) !void {
        if (batch.attestations.len > 0) {
            for (0..attestations_per_pin) |_| {
                const i = random.uintLessThan(usize, batch.attestations.len);
                const att = &batch.attestations[i];
                const got = try validation.validateAttestation(ctx, self.beacon_config, self.pubkey_cache, self.io, att, &self.indices_buf);
                if (!batch.attestation_expected[i].matches(got)) return self.fail(ctx.slot, "attestation result");
                self.attestation_checks += 1;
                if (got.outcome == .valid) {
                    try self.markSeen(ctx.seen(att.data.target.epoch).?, got.attesting_indices);
                    try self.acceptAggregate(ctx, att);
                }
            }
        }

        const s = random.uintLessThan(usize, batch.sync.len);
        const sync = &batch.sync[s];
        const sync_got = try validation.validateSyncAggregate(ctx, self.beacon_config, self.pubkey_cache, self.io, sync.slot, &sync.block_root, sync.aggregate);
        if (!std.meta.eql(sync_got, batch.sync_expected[s])) return self.fail(ctx.slot, "sync aggregate result");
        self.sync_checks += 1;

        const b = random.uintLessThan(usize, batch.blocks.len);
        const block = &batch.blocks[b];
        const block_got = try validation.validateBlockProposer(ctx, self.beacon_config, self.pubkey_cache, self.io, block.slot, block.proposer_index, &block.parent_root, &block.block_root, &block.signature);
        if (block_got != batch.block_expected[b]) return self.fail(ctx.slot, "block proposer result");
        self.block_checks += 1;

        const e = random.uintLessThan(usize, batch.exits.len);
        const exit = &batch.exits[e];
        if (!exit.presigned) {
            const got = try validation.verifyVoluntaryExitSignature(ctx, self.beacon_config, self.pubkey_cache, self.io, &exit.signed);
            if (got != batch.exit_expected[e].signature) return self.fail(ctx.slot, "exit signature result");
            self.exit_gate_checks += 1;
            if (got != .valid) return;
        }
        try self.submitExit(ctx.slot, exit, batch.exit_expected[e].validity);
    }

    fn submitExit(self: *Worker, context_slot: u64, exit: *const ExitMessage, expected: VoluntaryExitValidity) !void {
        const id: u32 = for (self.pending, 0..) |pending, i| {
            if (pending == null) break @intCast(i);
        } else {
            self.exits_dropped += 1;
            return;
        };
        if (!try state_requests.submitExit(self.exit_requests, self.io, .{ .reply_to = self.id, .id = id, .exit = exit.signed.message })) {
            self.exits_dropped += 1;
            return;
        }
        self.pending[id] = .{ .context_slot = context_slot, .exit = exit.signed.message, .expected = expected };
        self.outstanding += 1;
        self.exits_submitted += 1;
    }

    fn drainReplies(self: *Worker) !void {
        var buf: [max_outstanding]state_requests.ExitReply = undefined;
        while (true) {
            const n = try self.replies.getUncancelable(self.io, &buf, 0);
            if (n == 0) return;
            for (buf[0..n]) |reply| {
                const pending = self.pending[reply.id] orelse return self.fail(reply.head_slot, "reply without a request");
                if (!std.meta.eql(pending.exit, reply.exit)) return self.fail(reply.head_slot, "reply for another exit");
                if (reply.head_slot < pending.context_slot) return self.fail(reply.head_slot, "reply from a state older than the request");
                if (reply.head_slot == pending.context_slot) {
                    if (reply.validity != pending.expected) return self.fail(reply.head_slot, "exit validity");
                    self.replies_same_state += 1;
                } else {
                    self.replies_later_state += 1;
                }
                self.pending[reply.id] = null;
                self.outstanding -= 1;
            }
        }
    }

    fn markSeen(self: *Worker, seen: *SeenCaches, indices: []const u64) !void {
        const e: usize = @intCast(seen.epoch - self.first_epoch);
        if (e >= max_epochs) return error.TooManyEpochs;
        const marked = self.marked[e] orelse blk: {
            const words = try std.heap.c_allocator.alloc(u64, seen.attesters.len);
            @memset(words, 0);
            self.marked[e] = words;
            break :blk words;
        };
        for (indices) |index| {
            if (try seen.markAttester(index)) self.first_marks[e] += 1;
            marked[@intCast(index / 64)] |= @as(u64, 1) << @intCast(index % 64);
        }
    }

    fn acceptAggregate(self: *Worker, ctx: *const GossipContext, att: *const Attestation) !void {
        const seen = ctx.seen(att.data.target.epoch) orelse return error.NoSeenCaches;
        var key: SeenCaches.AggregateKey = .{ .data_root = undefined, .committees = 0 };
        try consensus_types.phase0.AttestationData.hashTreeRoot(&att.data, &key.data_root);
        var committee_indices: [preset.MAX_COMMITTEES_PER_SLOT]usize = undefined;
        const committee_count = try att.committee_bits.getTrueBitIndexes(&committee_indices);
        for (committee_indices[0..committee_count]) |i| key.committees |= @as(u64, 1) << @intCast(i);
        const bits = att.aggregation_bits.data.items[0 .. (att.aggregation_bits.bit_len + 7) / 8];
        const seq = try seen.acceptAggregate(self.io, key, bits) orelse {
            self.aggregate_duplicates += 1;
            return;
        };
        try self.accepted.append(std.heap.c_allocator, .{ .epoch = seen.epoch, .seq = seq, .key = key, .bits = bits });
    }

    fn deinit(self: *Worker) void {
        self.accepted.deinit(std.heap.c_allocator);
        for (self.marked) |marked| if (marked) |words| std.heap.c_allocator.free(words);
    }

    fn fail(self: *Worker, slot: u64, what: []const u8) void {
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

    const worker_count = try envInt(init.environ_map, "SIM_WORKERS", 4);
    const block_limit = try envInt(init.environ_map, "SIM_BLOCKS", 200);
    if (worker_count == 0) return error.InvalidWorkerCount;

    const allocator = std.heap.c_allocator;
    var pool = try pmt.Node.Pool.init(.{ .page_allocator = std.heap.c_allocator, .allocator = allocator, .pool_size = 32_000_000 });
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
    var pubkey_cache = try PubkeyCache.initCapacity(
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

    // The gossip of the state after block i comes from block i + 1, so load them all first.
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

    // Correctly signed exits for the worker's signature check, from anywhere in the ERA.
    var real_exits: std.ArrayList(SignedVoluntaryExit) = .empty;
    defer real_exits.deinit(allocator);
    {
        var block_slot = try anchor.state.slot() + 1;
        while (real_exits.items.len < 16 and block_slot - (try anchor.state.slot()) < max_slots) : (block_slot += 1) {
            const block_bytes = try blocks_reader.readSerializedBlock(allocator, block_slot) orelse continue;
            defer allocator.free(block_bytes);
            var block = try fork_types.AnySignedBeaconBlock.deserialize(allocator, .full, fork, block_bytes);
            defer block.deinit(allocator);
            try real_exits.appendSlice(allocator, block.beaconBlock().beaconBlockBody().voluntaryExits());
        }
    }
    if (real_exits.items.len == 0) return error.NoRealVoluntaryExits;

    // The canonical chain the projection is cut from, seeded from the anchor's block roots.
    var chain: std.ArrayList(Block) = .empty;
    defer chain.deinit(allocator);
    {
        const anchor_head: Block = .{
            .root = blocks.items[0].beaconBlock().parentRoot().*,
            .slot = try (try anchor.state.castToFork(fork).latestBlockHeader()).get("slot"),
            .parent_root = @splat(0),
        };
        const seed = try oracleChain(allocator, anchor.state.castToFork(fork), anchor_head);
        defer allocator.free(seed);
        var i = seed.len;
        while (i > 0) {
            i -= 1;
            try chain.append(allocator, seed[i]);
        }
    }
    var counts: Counts = .{};
    var forks: std.ArrayList(Block) = .empty;
    defer forks.deinit(allocator);
    var fork_rng = std.Random.DefaultPrng.init(0x5eed);

    const first_slot = try anchor.state.slot();
    const batches = try allocator.alloc(?*Batch, max_slots);
    defer allocator.free(batches);
    @memset(batches, null);
    defer for (batches) |batch| if (batch) |b| b.destroy(allocator);

    var seen_sets: SeenSets = .{ .capacity = try anchor.state.validatorsCount() + seen_index_headroom };
    defer seen_sets.deinit(allocator);
    const first_epoch = (first_slot / preset.SLOTS_PER_EPOCH) -| 1;

    var publisher: ContextPublisher = .init(allocator);
    defer publisher.deinit();
    var published: std.atomic.Value(u64) = .init(0);
    {
        const epoch = anchor.epoch_cache.epoch;
        batches[0] = try buildBatch(allocator, io, &beacon_config, anchor, chain.items, forks.items, &blocks.items[0], &blocks.items[1], real_exits.items, &counts);
        const ctx = try createContext(allocator, anchor, chain.items, forks.items, try seen_sets.get(allocator, epoch -| 1), try seen_sets.get(allocator, epoch));
        errdefer ctx.deinit();
        try publisher.publish(io, ctx);
    }

    var exit_request_buf: [exit_queue_capacity]state_requests.ExitRequest = undefined;
    var exit_requests: state_requests.ExitRequests = .init(&exit_request_buf);
    const reply_bufs = try allocator.alloc([max_outstanding]state_requests.ExitReply, worker_count);
    defer allocator.free(reply_bufs);
    const replies = try allocator.alloc(state_requests.ExitReplies, worker_count);
    defer allocator.free(replies);
    for (replies, reply_bufs) |*queue, *buf| queue.* = .init(buf);

    var stop: std.atomic.Value(bool) = .init(false);
    const workers = try allocator.alloc(Worker, worker_count);
    defer allocator.free(workers);
    const threads = try allocator.alloc(std.Thread, worker_count);
    defer allocator.free(threads);
    // Workers read the contexts, the batches and the blocks, so every exit stops them first.
    var spawned: usize = 0;
    defer {
        stop.store(true, .release);
        for (threads[0..spawned]) |thread| thread.join();
    }
    for (workers, threads, replies, 0..) |*worker, *thread, *reply_queue, i| {
        worker.* = .{
            .id = @intCast(i),
            .publisher = &publisher,
            .published = &published,
            .batches = batches,
            .first_slot = first_slot,
            .stop = &stop,
            .beacon_config = &beacon_config,
            .pubkey_cache = &pubkey_cache,
            .io = io,
            .exit_requests = &exit_requests,
            .replies = reply_queue,
            .first_epoch = first_epoch,
        };
        thread.* = try std.Thread.spawn(.{}, Worker.run, .{worker});
        spawned += 1;
    }

    var served: u64 = 0;
    var max_retired: usize = 0;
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
        // `pre` is still the published head; the oldest kept state is not.
        if (kept[next]) |old| {
            old.deinit();
            allocator.destroy(old);
        }
        kept[next] = post;
        next = (next + 1) % kept.len;
        const slot = try post.state.slot();
        var block_root: [32]u8 = undefined;
        try block.beaconBlock().hashTreeRoot(&block_root);
        try chain.append(allocator, .{ .root = block_root, .slot = slot, .parent_root = chain.items[chain.items.len - 1].root });
        try growForks(allocator, fork_rng.random(), chain.items, &forks);

        // Workers find the batch through the context, so it is written before the publish
        // whose mutex orders it before any worker's acquire.
        batches[@intCast(slot - first_slot)] = try buildBatch(allocator, io, &beacon_config, post, chain.items, forks.items, gossip_block, block, real_exits.items, &counts);
        const epoch = post.epoch_cache.epoch;
        const ctx = try createContext(allocator, post, chain.items, forks.items, try seen_sets.get(allocator, epoch - 1), try seen_sets.get(allocator, epoch));
        errdefer ctx.deinit();

        // State requests are answered by the head the workers see until the publish below.
        served += try state_requests.serveExits(&exit_requests, io, &beacon_config, pre, replies, served_per_block);
        try publisher.publish(io, ctx);
        _ = published.fetchAdd(1, .release);
        max_retired = @max(max_retired, publisher.retired.items.len);
        pre = post;
        imported += 1;

        var failed = false;
        for (workers) |*worker| failed = failed or worker.failed.load(.acquire);
        if (failed) break;
    }

    stop.store(true, .release);
    for (threads) |thread| thread.join();
    spawned = 0;
    defer for (workers) |*worker| worker.deinit();

    // Answer what is still queued and hand the replies to their (joined) workers.
    while (true) {
        const n = try state_requests.serveExits(&exit_requests, io, &beacon_config, pre, replies, exit_queue_capacity);
        if (n == 0) break;
        served += n;
        for (workers) |*worker| try worker.drainReplies();
    }
    for (workers) |*worker| try worker.drainReplies();

    var failed = false;
    try stdout.print("blocks {} workers {} | max retired contexts {}\n", .{ imported, worker_count, max_retired });
    try counts.print(stdout);
    if (try seen_sets.check(workers, first_epoch, stdout)) failed = true;
    if (try checkAggregates(allocator, workers, seen_sets.sets.items, stdout)) failed = true;
    var submitted: u64 = 0;
    for (workers) |*worker| {
        submitted += worker.exits_submitted;
        try stdout.print("worker {}: contexts {} rechecks {} long holds {} | attestations {} sync {} blocks {} exit gate {} | exits submitted {} dropped {} answered by same state {} later state {}", .{
            worker.id,
            worker.contexts_seen,
            worker.rechecks,
            worker.long_holds,
            worker.attestation_checks,
            worker.sync_checks,
            worker.block_checks,
            worker.exit_gate_checks,
            worker.exits_submitted,
            worker.exits_dropped,
            worker.replies_same_state,
            worker.replies_later_state,
        });
        if (worker.mismatch) |m| {
            failed = true;
            try stdout.print(" MISMATCH at slot {}: {s}", .{ m.slot, m.what });
        }
        if (worker.outstanding != 0) {
            failed = true;
            try stdout.print(" UNANSWERED {}", .{worker.outstanding});
        }
        try stdout.print("\n", .{});
    }
    try stdout.print("exit requests: {} submitted, {} served | real exits {}\n", .{ submitted, served, real_exits.items.len });
    if (submitted != served) failed = true;
    // Each outcome a check must be able to tell apart has to occur, or a check that always
    // returns one answer would pass.
    var same_state: u64 = 0;
    for (workers) |worker| same_state += worker.replies_same_state;
    const coverage = [_]struct { []const u8, u64 }{
        .{ "valid attestations", counts.attestations.get(.valid) },
        .{ "invalid attestation signatures", counts.attestations.get(.invalid_signature) },
        .{ "valid sync aggregates", counts.sync.get(.valid) },
        .{ "valid blocks", counts.blocks.get(.valid) },
        .{ "wrong proposers", counts.blocks.get(.wrong_proposer) },
        .{ "invalid block signatures", counts.blocks.get(.invalid_signature) },
        .{ "unknown parents", counts.blocks.get(.unknown_parent) },
        .{ "valid exit signatures", counts.exit_signatures.get(.valid) },
        .{ "invalid exit signatures", counts.exit_signatures.get(.invalid_signature) },
        .{ "exit replies from the request's state", same_state },
    };
    for (coverage) |entry| if (entry[1] == 0) {
        failed = true;
        try stdout.print("NOT COVERED: {s}\n", .{entry[0]});
    };
    try stdout.print("{s}\n", .{if (failed) "FAIL" else "PASS"});
    try stdout.flush();
    if (failed) return error.SimulationMismatch;
}
