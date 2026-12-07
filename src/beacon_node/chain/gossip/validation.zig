//! Gossip validation that runs on worker threads from a published `GossipContext`, the shared
//! `PubkeyCache` and the message alone. Each check returns the outcome of its BLS-gated core;
//! topic rules that need no shared state, such as slot windows, stay with the caller.

const std = @import("std");
const bls = @import("bls");
const constants = @import("constants");
const consensus_types = @import("consensus_types");
const preset = @import("preset").preset;
const BeaconConfig = @import("config").BeaconConfig;
const state_transition = @import("state_transition");
const PubkeyCache = state_transition.PubkeyCache;
const GossipContext = @import("GossipContext.zig");

const Attestation = consensus_types.electra.Attestation.Type;
const AttestationData = consensus_types.phase0.AttestationData.Type;
const SyncAggregate = consensus_types.altair.SyncAggregate.Type;
const SignedVoluntaryExit = consensus_types.phase0.SignedVoluntaryExit.Type;

pub const max_attesting_indices = preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT;

pub const AttestationOutcome = enum {
    valid,
    unknown_head,
    /// The target checkpoint is not the head's ancestor at the target epoch start.
    wrong_target,
    /// The head's chain leaves the projection before the target or the shuffling dependent slot.
    unknown_ancestor,
    /// The context has no shuffling for the target epoch with the dependent root the head
    /// implies, so the chain thread must compute it.
    shuffling_unavailable,
    invalid_signature,
};

pub const AttestationResult = struct {
    outcome: AttestationOutcome,
    /// Set once the head's shuffling dependent root is known.
    dependent_root: ?[32]u8 = null,
    /// Attesting indices, in committee order, written to the caller's buffer.
    attesting_indices: []const u64 = &.{},
};

/// Shuffling dependent root of `epoch`: the block at the last slot of the epoch before the
/// previous one.
pub fn dependentSlot(epoch: u64) u64 {
    return state_transition.computeStartSlotAtEpoch(epoch -| 1) -| 1;
}

pub fn attestationSigningRoot(beacon_config: *const BeaconConfig, state_epoch: u64, data: *const AttestationData) ![32]u8 {
    const domain = try beacon_config.getDomain(state_epoch, constants.DOMAIN_BEACON_ATTESTER, state_transition.computeStartSlotAtEpoch(data.target.epoch));
    var root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.phase0.AttestationData, data, domain, &root);
    return root;
}

pub fn validateAttestation(
    ctx: *const GossipContext,
    beacon_config: *const BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    attestation: *const Attestation,
    indices_buf: *[max_attesting_indices]u64,
) !AttestationResult {
    const data = &attestation.data;
    if (data.target.epoch != data.slot / preset.SLOTS_PER_EPOCH) return error.TargetEpochMismatch;
    const head = ctx.projection.find(&data.beacon_block_root) orelse return .{ .outcome = .unknown_head };
    const target_slot = state_transition.computeStartSlotAtEpoch(data.target.epoch);
    const target = ctx.projection.ancestorAt(head, target_slot) orelse return .{ .outcome = .unknown_ancestor };
    if (!std.mem.eql(u8, &target, &data.target.root)) return .{ .outcome = .wrong_target };
    const dependent_root = ctx.projection.ancestorAt(head, dependentSlot(data.target.epoch)) orelse return .{ .outcome = .unknown_ancestor };
    var result: AttestationResult = .{ .outcome = .shuffling_unavailable, .dependent_root = dependent_root };
    const decision_root = ctx.decisionRoot(data.target.epoch) orelse return result;
    if (!std.mem.eql(u8, &decision_root, &dependent_root)) return result;
    const shuffling = ctx.shuffling(data.target.epoch).?;

    const slot_committees = shuffling.committees[@intCast(data.slot % preset.SLOTS_PER_EPOCH)];
    var committee_indices: [preset.MAX_COMMITTEES_PER_SLOT]usize = undefined;
    const committee_count = try attestation.committee_bits.getTrueBitIndexes(&committee_indices);
    var len: usize = 0;
    var offset: usize = 0;
    for (committee_indices[0..committee_count]) |committee_index| {
        if (committee_index >= slot_committees.len) return error.CommitteeIndexOutOfRange;
        const committee = slot_committees[committee_index];
        for (committee, 0..) |validator_index, i| {
            if (try attestation.aggregation_bits.get(offset + i)) {
                indices_buf[len] = validator_index;
                len += 1;
            }
        }
        offset += committee.len;
    }
    if (offset != attestation.aggregation_bits.bit_len) return error.AggregationBitsLength;
    if (len == 0) return error.NoAttestingIndices;
    result.attesting_indices = indices_buf[0..len];

    const pubkey = try pubkey_cache.aggregateIndices(io, u64, result.attesting_indices);
    const signing_root = try attestationSigningRoot(beacon_config, ctx.epoch, data);
    result.outcome = .invalid_signature;
    const signature = bls.Signature.uncompress(&attestation.signature) catch return result;
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return result;
    result.outcome = .valid;
    return result;
}

pub const SyncOutcome = enum {
    valid,
    unknown_root,
    /// The message belongs to the next sync committee period, whose committee the context
    /// does not carry.
    committee_unavailable,
    no_participants,
    invalid_signature,
};

pub const SyncResult = struct {
    outcome: SyncOutcome,
    participants: u32 = 0,
};

/// Signature domains take the fork of the state advanced to the message's epoch, which can be
/// past the context's head at a fork boundary.
pub fn messageStateEpoch(ctx_epoch: u64, slot: u64) u64 {
    return @max(ctx_epoch, slot / preset.SLOTS_PER_EPOCH);
}

pub fn syncCommitteePeriod(epoch: u64) u64 {
    return epoch / preset.EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
}

pub fn syncSigningRoot(beacon_config: *const BeaconConfig, state_epoch: u64, slot: u64, block_root: *const [32]u8) ![32]u8 {
    const domain = try beacon_config.getDomain(messageStateEpoch(state_epoch, slot), constants.DOMAIN_SYNC_COMMITTEE, slot);
    var root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.primitive.Root, block_root, domain, &root);
    return root;
}

/// A sync committee signature over `block_root` at `slot` by the participants in `aggregate`,
/// as a contribution covering the whole current committee.
pub fn validateSyncAggregate(
    ctx: *const GossipContext,
    beacon_config: *const BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    slot: u64,
    block_root: *const [32]u8,
    aggregate: *const SyncAggregate,
) !SyncResult {
    if (ctx.projection.find(block_root) == null) return .{ .outcome = .unknown_root };
    // The committee signing at `slot` is the one of the period of `slot + 1`.
    if (syncCommitteePeriod((slot +| 1) / preset.SLOTS_PER_EPOCH) != syncCommitteePeriod(ctx.epoch)) return .{ .outcome = .committee_unavailable };
    const members = try ctx.sync_committee.get().getValidatorIndices();
    var participants: [preset.SYNC_COMMITTEE_SIZE]u64 = undefined;
    var len: usize = 0;
    for (members, 0..) |validator_index, i| {
        if (try aggregate.sync_committee_bits.get(i)) {
            participants[len] = validator_index;
            len += 1;
        }
    }
    var result: SyncResult = .{ .outcome = .no_participants, .participants = @intCast(len) };
    if (len == 0) return result;

    const pubkey = try pubkey_cache.aggregateIndices(io, u64, participants[0..len]);
    const signing_root = try syncSigningRoot(beacon_config, ctx.epoch, slot, block_root);
    result.outcome = .invalid_signature;
    const signature = bls.Signature.uncompress(&aggregate.sync_committee_signature) catch return result;
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return result;
    result.outcome = .valid;
    return result;
}

pub const BlockOutcome = enum {
    valid,
    /// The slot is outside the context's proposer lookahead.
    outside_lookahead,
    unknown_parent,
    /// The block's branch shuffles proposers differently from the head's, so the context's
    /// lookahead does not apply and the chain thread must decide.
    proposer_unavailable,
    wrong_proposer,
    unknown_proposer,
    invalid_signature,
};

pub fn blockSigningRoot(beacon_config: *const BeaconConfig, state_epoch: u64, slot: u64, block_root: *const [32]u8) ![32]u8 {
    const domain = try beacon_config.getDomain(messageStateEpoch(state_epoch, slot), constants.DOMAIN_BEACON_PROPOSER, slot);
    var root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.primitive.Root, block_root, domain, &root);
    return root;
}

/// The proposer and signature checks of a gossip block, which reject a forged block before it
/// reaches the chain thread. `block_root` is the hash tree root of the unsigned block.
pub fn validateBlockProposer(
    ctx: *const GossipContext,
    beacon_config: *const BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    slot: u64,
    proposer_index: u64,
    parent_root: *const [32]u8,
    block_root: *const [32]u8,
    signature_bytes: *const [96]u8,
) !BlockOutcome {
    const epoch = slot / preset.SLOTS_PER_EPOCH;
    const decision_root = ctx.proposerDecisionRoot(epoch) orelse return .outside_lookahead;
    const parent = ctx.projection.find(parent_root) orelse return .unknown_parent;
    // Proposers of an epoch depend on the same block as its attester shuffling.
    const dependent_root = ctx.projection.ancestorAt(parent, dependentSlot(epoch)) orelse return .proposer_unavailable;
    if (!std.mem.eql(u8, &dependent_root, &decision_root)) return .proposer_unavailable;
    const expected = ctx.proposerAt(slot).?;
    if (expected != proposer_index) return .wrong_proposer;
    const pubkey = pubkey_cache.getPubkey(io, proposer_index) orelse return .unknown_proposer;
    const signing_root = try blockSigningRoot(beacon_config, ctx.epoch, slot, block_root);
    const signature = bls.Signature.uncompress(signature_bytes) catch return .invalid_signature;
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return .invalid_signature;
    return .valid;
}

pub const SignatureOutcome = enum {
    valid,
    unknown_validator,
    invalid_signature,
};

/// The signature check of a voluntary exit, done on the worker so that only correctly signed
/// exits reach the chain thread for the state checks.
pub fn verifyVoluntaryExitSignature(
    ctx: *const GossipContext,
    beacon_config: *const BeaconConfig,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    signed_exit: *const SignedVoluntaryExit,
) !SignatureOutcome {
    const pubkey = pubkey_cache.getPubkey(io, signed_exit.message.validator_index) orelse return .unknown_validator;
    const domain = try beacon_config.getDomainForVoluntaryExit(ctx.epoch, signed_exit.message.epoch);
    var signing_root: [32]u8 = undefined;
    try state_transition.computeSigningRoot(consensus_types.phase0.VoluntaryExit, &signed_exit.message, domain, &signing_root);
    const signature = bls.Signature.uncompress(&signed_exit.signature) catch return .invalid_signature;
    state_transition.bls.verify(&signing_root, &pubkey, &signature, .{ .sig_groupcheck = true }) catch return .invalid_signature;
    return .valid;
}
