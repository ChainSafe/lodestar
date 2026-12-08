//! Native gossip attestation validation. The environment that owns fork choice publishes a
//! snapshot of fork choice and the shufflings it caches after each head change;
//! `validateAttestations` checks one batch on the libuv pool against the latest snapshot.
//! Only that environment may publish or clear; any environment may validate.

const std = @import("std");
const js = @import("zapi:zapi").js;
const napi = @import("zapi:zapi").napi;
const gossip_validation = @import("gossip_validation");
const AddonIdentity = @import("zapi_addon_identity");
const BeaconStateView = @import("./BeaconStateView.zig");
const state = @import("./gossip_validation_state.zig");
const ForkSeq = @import("config").ForkSeq;

const attestation = gossip_validation.attestation;
const Projection = gossip_validation.Projection;
const alloc = std.heap.c_allocator;
const message_len = attestation.single_attestation_len;
/// Gossip queues group at most 64 messages per job; a larger batch is a caller bug.
const max_batch = 1024;

/// Publishes the fork choice blocks (32-byte roots, parent roots and target roots, slots, and
/// the `Projection.FullPayload` of each) with the shufflings of `head_state` and the ones
/// `cacheShufflings` kept, dropping kept ones before the head's previous epoch. `max_skip_slots`
/// below zero disables that check.
pub fn publish(
    head_state: js.Value,
    roots_arg: js.Uint8Array,
    parent_roots_arg: js.Uint8Array,
    target_roots_arg: js.Uint8Array,
    slots_arg: js.Uint32Array,
    full_payloads_arg: js.Uint8Array,
    finalized_slot_arg: js.Number,
    max_skip_slots_arg: js.Number,
) !void {
    try state.requireOwner();
    const raw = head_state.toValue();
    const view = try js.convertArg(*BeaconStateView, AddonIdentity, raw.value, raw.env);

    const slots = try slots_arg.toSlice();
    const roots = try roots_arg.toSlice();
    const parent_roots = try parent_roots_arg.toSlice();
    const target_roots = try target_roots_arg.toSlice();
    const n = slots.len;
    const full_payloads = try full_payloads_arg.toSlice();
    if (roots.len != n * 32 or parent_roots.len != n * 32 or target_roots.len != n * 32 or full_payloads.len != n) return error.InvalidProjectionLength;
    const finalized_slot = try finalized_slot_arg.toU32Exact();
    const max_skip_slots = try max_skip_slots_arg.toI64();

    const blocks = try alloc.alloc(Projection.Block, n);
    defer alloc.free(blocks);
    for (blocks, 0..) |*block, i| block.* = .{
        .root = roots[i * 32 ..][0..32].*,
        .parent_root = parent_roots[i * 32 ..][0..32].*,
        .target_root = target_roots[i * 32 ..][0..32].*,
        .slot = slots[i],
        .full_payload = std.enums.fromInt(Projection.FullPayload, full_payloads[i]) orelse return error.InvalidFullPayload,
    };
    try state.publishSnapshot(view, blocks, finalized_slot, if (max_skip_slots < 0) null else @intCast(max_skip_slots));
}

/// Keeps the shufflings of `state`, so later snapshots validate votes for blocks on its chain.
/// Returns whether any was new.
pub fn cacheShufflings(state_arg: js.Value) !js.Boolean {
    try state.requireOwner();
    const raw = state_arg.toValue();
    const view = try js.convertArg(*BeaconStateView, AddonIdentity, raw.value, raw.env);
    return js.Boolean.from(try state.cacheShufflings(view));
}

/// Drops the snapshot; validation falls back until the next publish.
pub fn clear() !void {
    try state.requireOwner();
    try state.clearSnapshot();
}

/// Moves the window of epochs whose seen attesters native validation tracks to `current_epoch`
/// of the clock. Only the publishing environment may call it.
pub fn advanceSeen(current_epoch_arg: js.Number) !void {
    try state.requireOwner();
    try state.advanceSeen(try current_epoch_arg.toU32Exact());
}

/// Records an attester accepted by the JavaScript path for `target_epoch`.
pub fn markSeen(target_epoch_arg: js.Number, validator_index_arg: js.Number) !void {
    state.markSeen(try target_epoch_arg.toU32Exact(), try validator_index_arg.toU32Exact());
}

/// Whether an attester is recorded for `target_epoch`, by native validation or `markSeen`.
pub fn isSeen(target_epoch_arg: js.Number, validator_index_arg: js.Number) !js.Boolean {
    return js.Boolean.from(state.isSeen(try target_epoch_arg.toU32Exact(), try validator_index_arg.toU32Exact()));
}

const ValidateTask = struct {
    messages: []u8,
    count: usize,
    subnets: []u8,
    fork: ForkSeq,
    skip_signature: []bool,
    window: attestation.Window,
    results: []attestation.MessageResult,
    batch: attestation.BatchResult = .{},

    pub fn compute(self: *ValidateTask) !void {
        var slices: [max_batch][]const u8 = undefined;
        for (slices[0..self.count], 0..) |*slice, i| slice.* = self.messages[i * message_len ..][0..message_len];
        const forks: [max_batch]ForkSeq = @splat(self.fork);
        state.validate(self.subnets, forks[0..self.count], self.skip_signature, false, self.window, slices[0..self.count], self.results, &self.batch);
    }

    pub fn resolve(self: *ValidateTask, env: napi.Env) !napi.Value {
        return state.resultsValue(env, self.results, &self.batch);
    }

    pub fn deinit(self: *ValidateTask) void {
        alloc.free(self.messages);
        alloc.free(self.subnets);
        alloc.free(self.skip_signature);
        alloc.free(self.results);
    }
};

/// Validates SingleAttestations of `message_len` bytes each, concatenated in `messages` and
/// sharing one attestation data, each received on the subnet at the same position in `subnets`
/// and on a topic of `fork`. A nonzero `known` entry marks an attester already seen, whose
/// signature is not checked.
/// `latest_slot` and `earliest_epoch` are the clock bounds of the propagation range. Resolves with
/// per-message results.
pub fn validateAttestations(
    messages_arg: js.Uint8Array,
    subnets_arg: js.Uint8Array,
    known_arg: js.Uint8Array,
    fork_arg: js.Number,
    latest_slot_arg: js.Number,
    earliest_epoch_arg: js.Number,
) !js.Value {
    const bytes = try messages_arg.toSlice();
    if (bytes.len == 0 or bytes.len % message_len != 0) return error.InvalidAttestationBatch;
    const count = bytes.len / message_len;
    if (count > max_batch) return error.InvalidAttestationBatch;
    const subnet_slice = try subnets_arg.toSlice();
    if (subnet_slice.len != count) return error.InvalidAttestationBatch;
    for (subnet_slice) |subnet| if (subnet >= 64) return error.InvalidSubnet;
    const fork = std.enums.fromInt(ForkSeq, try fork_arg.toU32Exact()) orelse return error.InvalidFork;

    const messages = try alloc.dupe(u8, bytes);
    errdefer alloc.free(messages);

    const known = try known_arg.toSlice();
    if (known.len != count) return error.InvalidAttestationBatch;

    const subnets = try alloc.dupe(u8, subnet_slice);
    errdefer alloc.free(subnets);

    const skip_signature = try alloc.alloc(bool, count);
    errdefer alloc.free(skip_signature);
    for (skip_signature, known) |*skip, k| skip.* = k != 0;

    const results = try alloc.alloc(attestation.MessageResult, count);
    errdefer alloc.free(results);

    return js.spawn(ValidateTask, .{
        .messages = messages,
        .count = count,
        .subnets = subnets,
        .fork = fork,
        .skip_signature = skip_signature,
        .window = .{
            .latest_slot = try latest_slot_arg.toU32Exact(),
            .earliest_epoch = try earliest_epoch_arg.toU32Exact(),
        },
        .results = results,
    }, "validateAttestations");
}
