//! Gossip validation of `SingleAttestation`s from electra on that share one `AttestationData`,
//! for threads other than the one that owns fork choice. Reads a published fork choice
//! `Projection`, the shufflings published with it and the shared `PubkeyCache`.
//!
//! Mirrors `validateAttestationNoSignatureCheck` and `validateGossipAttestationsSameAttData`:
//! the same checks in the same order with the same outcomes. Every message gets a verdict: one
//! whose outcome needs a block or shuffling the snapshot does not hold is ignored, where
//! TypeScript would regenerate the state for a shuffling. The seen attester check, which
//! TypeScript runs between the structural checks and the signature, stays with the caller: a
//! `valid` code means the message passed every check before it.

const std = @import("std");
const bls = @import("bls");
const constants = @import("constants");
const consensus_types = @import("consensus_types");
const preset = @import("preset").preset;
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const state_transition = @import("state_transition");
const PubkeyCache = state_transition.PubkeyCache;
const EpochShufflingRc = state_transition.EpochShufflingRc;
const Projection = @import("Projection.zig");
const SeenAttesters = @import("SeenAttesters.zig");

pub const EpochShuffling = @typeInfo(@FieldType(EpochShufflingRc, "instance")).pointer.child;
const AttestationData = consensus_types.phase0.AttestationData;

pub const single_attestation_len = consensus_types.electra.SingleAttestation.fixed_size;
const data_start = 16;
const data_end = data_start + AttestationData.fixed_size;
const signature_start = data_end;
/// Offset of `beacon_block_root` in serialized `AttestationData`.
const data_block_root_start = 16;
comptime {
    std.debug.assert(single_attestation_len == signature_start + 96);
}

pub const Code = enum(u8) {
    valid = 0,
    /// IGNORE: something validation relies on failed, such as a pubkey missing for a committee
    /// member or an attester index beyond the seen attester capacity.
    undecidable = 1,
    // REJECT
    non_zero_attestation_data_index = 2,
    bad_target_epoch = 3,
    invalid_target_root = 4,
    committee_index_out_of_range = 5,
    attester_not_in_committee = 6,
    invalid_subnet_id = 7,
    // IGNORE
    future_slot = 8,
    future_epoch = 9,
    past_epoch = 10,
    too_many_skipped_slots = 11,
    /// Only with a `SeenAttesters`: the attester was seen before this message, or another
    /// thread marked it first.
    attestation_already_known = 12,
    // From gloas, for the payload status in `attestation.data.index`.
    /// REJECT
    invalid_payload_status_value = 13,
    /// REJECT
    prematurely_indicated_payload_present = 14,
    /// IGNORE
    execution_payload_not_seen = 15,
    /// IGNORE
    execution_payload_optimistic = 16,
    /// REJECT
    execution_payload_invalid = 17,
    /// IGNORE: the voted block is unknown, or not a descendant of the finalized block.
    unknown_block = 18,
    /// IGNORE: the target or shuffling dependent root of the voted block lies below the snapshot,
    /// or no kept shuffling matches its chain for the attestation's epoch.
    missing_shuffling = 19,
};

pub const Shuffling = struct {
    epoch: u64,
    decision_root: [32]u8,
    shuffling: *const EpochShuffling,
};

pub const Context = struct {
    projection: *const Projection,
    shufflings: []const Shuffling,
    config: *const BeaconConfig,
    /// `chain.opts.maxSkipSlots`; null disables the check.
    max_skip_slots: ?u64,

    fn shufflingFor(self: *const Context, epoch: u64, decision_root: *const [32]u8) ?*const EpochShuffling {
        for (self.shufflings) |entry| {
            if (entry.epoch == epoch and std.mem.eql(u8, &entry.decision_root, decision_root)) return entry.shuffling;
        }
        return null;
    }
};

/// Clock bounds of `verifyPropagationSlotRange` after deneb, computed by the caller.
pub const Window = struct {
    /// `clock.slotWithFutureTolerance(MAXIMUM_GOSSIP_CLOCK_DISPARITY)`.
    latest_slot: u64,
    /// `max(epoch(clock.slotWithPastTolerance(MAXIMUM_GOSSIP_CLOCK_DISPARITY)) - 1, 0)`.
    earliest_epoch: u64,
};

pub const MessageResult = struct {
    code: Code = .undecidable,
    /// Meaningful when `code` is `valid`.
    signature_valid: bool = false,
    validator_index: u64 = 0,
    committee_index: u64 = 0,
    committee_position: u32 = 0,
    committee_size: u32 = 0,
    /// The subnet the attestation belongs on; also set for `invalid_subnet_id`.
    subnet: u8 = 0,
};

/// The shuffling a `missing_shuffling` batch needs when the snapshot only lacks a kept one: that
/// of `epoch` for votes for `block_root`.
pub const ShufflingMiss = struct {
    epoch: u64,
    block_root: [32]u8,
};

pub const BatchResult = struct {
    /// Set when the shared data passed its checks.
    data_root: [32]u8 = @splat(0),
    signing_root: [32]u8 = @splat(0),
    shuffling_miss: ?ShufflingMiss = null,
};

const DataCheck = struct {
    code: Code,
    shuffling: ?*const EpochShuffling = null,
    miss: ?ShufflingMiss = null,
};

/// `fork` is the fork of the topic the attestation arrived on.
fn checkData(ctx: *const Context, window: Window, fork: ForkSeq, data: *const AttestationData.Type) DataCheck {
    const projection = ctx.projection;
    const voted = projection.find(&data.beacon_block_root);
    if (fork.gte(.gloas) and ctx.config.forkSeq(data.slot).gte(.gloas)) {
        // [REJECT] attestation.data.index < 2: it is the payload status of the vote.
        if (data.index >= 2) return .{ .code = .invalid_payload_status_value };
        // [REJECT] attestation.data.index == 0 if block.slot == attestation.data.slot.
        if (voted) |v| {
            if (projection.slots[v] == data.slot and data.index != 0) return .{ .code = .prematurely_indicated_payload_present };
        }
    } else if (data.index != 0) {
        // [REJECT] attestation.data.index == 0
        return .{ .code = .non_zero_attestation_data_index };
    }
    // A vote for the payload depends on the FULL variant of the voted block, checked before the
    // epoch checks. A block fork choice holds below finality has no FULL variant to read; an
    // unknown one is left to the head check.
    if (fork.gte(.gloas) and data.index == 1) {
        if (voted) |v| switch (projection.full_payloads[v]) {
            .absent => return .{ .code = .execution_payload_not_seen },
            .syncing => return .{ .code = .execution_payload_optimistic },
            .invalid => return .{ .code = .execution_payload_invalid },
            .valid => {},
        } else if (projection.index.contains(data.beacon_block_root)) return .{ .code = .execution_payload_not_seen };
    }
    const slot = data.slot;
    const epoch = slot / preset.SLOTS_PER_EPOCH;
    // [REJECT] attestation.data.target.epoch == compute_epoch_at_slot(attestation.data.slot)
    if (data.target.epoch != epoch) return .{ .code = .bad_target_epoch };
    // [IGNORE] propagation range, as `verifyPropagationSlotRange` checks it after deneb.
    if (slot > window.latest_slot) return .{ .code = .future_slot };
    if (epoch > window.latest_slot / preset.SLOTS_PER_EPOCH) return .{ .code = .future_epoch };
    if (epoch < window.earliest_epoch) return .{ .code = .past_epoch };

    const head = voted orelse return .{ .code = .unknown_block };
    const head_slot = projection.slots[head];
    if (ctx.max_skip_slots) |max| {
        if (slot > head_slot and slot - head_slot > max) return .{ .code = .too_many_skipped_slots };
    }
    // [REJECT] the target is an ancestor of the LMD vote block, as `verifyAttestationTargetRoot`.
    const head_epoch = head_slot / preset.SLOTS_PER_EPOCH;
    if (head_epoch > epoch) return .{ .code = .invalid_target_root };
    const expected_target = if (head_epoch < epoch) projection.roots[head] else projection.targetRoot(head) orelse return .{ .code = .missing_shuffling };
    if (!std.mem.eql(u8, &expected_target, &data.target.root)) return .{ .code = .invalid_target_root };

    const dependent_root = projection.shufflingDependentRoot(head, epoch) orelse return .{ .code = .missing_shuffling };
    const shuffling = ctx.shufflingFor(epoch, &dependent_root) orelse
        return .{ .code = .missing_shuffling, .miss = .{ .epoch = epoch, .block_root = projection.roots[head] } };
    return .{ .code = .valid, .shuffling = shuffling };
}

/// Validates `messages`, which gossip groups by their attestation data bytes, into `results`.
/// `subnets` and `forks` hold the subnet and topic fork each message arrived on: one data can be
/// voted for on several subnets, and on two forks around a fork boundary. As TypeScript does,
/// the whole batch is validated with the first message's topic fork.
/// Signatures are not checked where `skip_signature` is set: the caller ignores those messages
/// as already seen. With `seen`, the seen attester check runs here instead, where TypeScript
/// runs it: before the signature, and as a mark after it, so of two valid messages from one
/// attester only the first marker keeps `valid`. A message whose data differs from the first
/// one's is `undecidable`: the grouping rules it out.
pub fn validateBatch(
    ctx: *const Context,
    pool: *bls.ThreadPool,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    subnets: []const u8,
    forks: []const ForkSeq,
    skip_signature: []const bool,
    seen: ?*SeenAttesters,
    window: Window,
    messages: []const []const u8,
    results: []MessageResult,
    batch: *BatchResult,
) !void {
    std.debug.assert(messages.len == results.len);
    std.debug.assert(messages.len == subnets.len);
    std.debug.assert(messages.len == forks.len);
    std.debug.assert(messages.len == skip_signature.len);
    @memset(results, .{});
    batch.* = .{};
    if (messages.len == 0 or messages[0].len != single_attestation_len) return;
    const data_bytes = messages[0][data_start..data_end];

    var data: AttestationData.Type = undefined;
    try AttestationData.deserializeFromBytes(data_bytes, &data);
    const check = checkData(ctx, window, forks[0], &data);
    batch.shuffling_miss = check.miss;

    if (check.code == .valid) {
        try AttestationData.hashTreeRoot(&data, &batch.data_root);
        const target_start = state_transition.computeStartSlotAtEpoch(data.target.epoch);
        const domain = try ctx.config.getDomain(data.target.epoch, constants.DOMAIN_BEACON_ATTESTER, target_start);
        try state_transition.computeSigningRoot(AttestationData, &data, domain, &batch.signing_root);
    }

    for (messages, subnets, results) |message, subnet, *result| {
        if (message.len != single_attestation_len or !std.mem.eql(u8, message[data_start..data_end], data_bytes)) {
            result.code = .undecidable;
            continue;
        }
        result.code = check.code;
        if (check.code != .valid) continue;
        result.* = checkMessage(check.shuffling.?, data.slot, subnet, message);
    }

    if (seen) |attesters| for (results) |*result| {
        if (result.code != .valid) continue;
        const known = attesters.isKnown(data.target.epoch, result.validator_index) orelse {
            result.code = .undecidable;
            continue;
        };
        if (known) result.code = .attestation_already_known;
    };

    try verifySignatures(pool, pubkey_cache, io, &batch.signing_root, messages, skip_signature, results);

    if (seen) |attesters| for (results) |*result| {
        if (result.code != .valid or !result.signature_valid) continue;
        const first = attesters.markFirst(data.target.epoch, result.validator_index) orelse {
            result.code = .undecidable;
            continue;
        };
        if (!first) result.code = .attestation_already_known;
    };
}

/// Revokes the `valid` verdicts of a batch whose first message is `message` when `projection`,
/// newer than the snapshot they were drawn from, no longer holds the voted block above finality.
/// Nothing else can turn a verdict into a wrong accept or reject, because ancestry is fixed and
/// fork choice never flips a payload verdict the engine resolved, such as the valid FULL payload
/// an accepted gloas payload vote needed. A revoked attester stays marked seen, which only
/// affects a second vote from it for the same target epoch.
pub fn revokeStale(projection: *const Projection, message: []const u8, results: []MessageResult) void {
    for (results) |result| {
        if (result.code == .valid) break;
    } else return;
    // A message passes only with the batch's data, so `message` is a whole SingleAttestation.
    std.debug.assert(message.len == single_attestation_len);
    const data = message[data_start..data_end];
    if (projection.find(data[data_block_root_start..][0..32]) != null) return;
    for (results) |*result| {
        if (result.code == .valid) result.* = .{ .code = .unknown_block };
    }
}

fn checkMessage(shuffling: *const EpochShuffling, slot: u64, subnet: u8, message: []const u8) MessageResult {
    const committee_index = std.mem.readInt(u64, message[0..8], .little);
    const validator_index = std.mem.readInt(u64, message[8..16], .little);
    const slot_committees = shuffling.committees[@intCast(slot % preset.SLOTS_PER_EPOCH)];
    // [REJECT] The committee index is within the expected range.
    if (committee_index >= slot_committees.len) return .{ .code = .committee_index_out_of_range };
    const committee = slot_committees[@intCast(committee_index)];
    // [REJECT] The attester is a member of the committee.
    const position = for (committee, 0..) |member, i| {
        if (member == validator_index) break i;
    } else return .{ .code = .attester_not_in_committee };
    // [REJECT] The attestation is for the correct subnet.
    const committees_before = shuffling.committees_per_slot * (slot % preset.SLOTS_PER_EPOCH);
    const expected_subnet: u8 = @intCast((committees_before + committee_index) % constants.ATTESTATION_SUBNET_COUNT);
    if (expected_subnet != subnet) return .{ .code = .invalid_subnet_id, .subnet = expected_subnet };
    return .{
        .code = .valid,
        .validator_index = validator_index,
        .committee_index = committee_index,
        .committee_position = @intCast(position),
        .committee_size = @intCast(committee.len),
        .subnet = expected_subnet,
    };
}

const SameMessageBatch = state_transition.signature_set_verifier.SameMessageSignatureSetBatch(bls.MAX_AGGREGATE_PER_JOB);

/// Verifies the signatures of the `valid` messages not in `skip_signature` over their shared
/// signing root, as `verifySignatureSetsSameMessage`: a randomized aggregate check per chunk, so
/// that invalid signatures cannot cancel out, and per message only when it fails.
fn verifySignatures(
    pool: *bls.ThreadPool,
    pubkey_cache: *const PubkeyCache,
    io: std.Io,
    signing_root: *const [32]u8,
    messages: []const []const u8,
    skip_signature: []const bool,
    results: []MessageResult,
) !void {
    var batch: SameMessageBatch = .{};
    var members: [bls.MAX_AGGREGATE_PER_JOB]u32 = undefined;
    for (messages, skip_signature, results, 0..) |message, skip, *result, i| {
        if (result.code != .valid or skip) continue;
        const pubkey = pubkey_cache.getPubkey(io, result.validator_index) orelse {
            result.code = .undecidable;
            continue;
        };
        members[batch.count] = @intCast(i);
        batch.append(&pubkey, message[signature_start..][0..96]);
        if (batch.count == members.len) try flush(&batch, pool, io, signing_root, &members, results);
    }
    if (batch.count > 0) try flush(&batch, pool, io, signing_root, &members, results);
}

fn flush(
    batch: *SameMessageBatch,
    pool: *bls.ThreadPool,
    io: std.Io,
    signing_root: *const [32]u8,
    members: []const u32,
    results: []MessageResult,
) !void {
    var verdicts: [bls.MAX_AGGREGATE_PER_JOB]bool = undefined;
    try batch.verify(io, pool, signing_root, verdicts[0..batch.count]);
    for (members[0..batch.count], verdicts[0..batch.count]) |member, verdict| results[member].signature_valid = verdict;
    batch.* = .{};
}

test {
    _ = @import("attestation_test.zig");
}
