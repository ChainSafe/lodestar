//! `fork_choice.Store` for JavaScript.
//!
//! The store owns the block tree and every decision. JavaScript addresses blocks by
//! block index and fork choice nodes by node id, `block index * 3 + payload status`
//! with the spec's status values (`empty = 0`, `full = 1`, `pending = 2`). Both are
//! stable until `prune`, which returns how the block indices moved.
//!
//! Beacon states stay in JavaScript: the `provider` callbacks answer from them and run
//! synchronously inside whichever call needs them, so they must not throw for a
//! checkpoint or block the store was just told about. The store holds them weakly so a
//! provider that captures its owner does not keep the owner alive; `fork-choice.js`
//! keeps them reachable for the life of the instance.

const std = @import("std");
const napi = @import("zapi:zapi").napi;
const js = @import("zapi:zapi").js;
const ct = @import("consensus_types");
const preset = @import("preset").preset;
const constants = @import("constants");
const fork_choice = @import("fork_choice");
const Store = fork_choice.Store;
const ForkChoiceNode = fork_choice.ForkChoiceNode;
const BlockIndex = fork_choice.BlockIndex;
const NO_BLOCK = fork_choice.store.NO_BLOCK;
const Root = fork_choice.store.Root;
const Slot = fork_choice.store.Slot;
const ValidatorIndex = fork_choice.store.ValidatorIndex;
const Checkpoint = fork_choice.Checkpoint;
const AttestationData = fork_choice.store.AttestationData;
const BlockSummary = fork_choice.store.BlockSummary;
const ExecutionStatus = fork_choice.ExecutionStatus;
const FastConfirmation = fork_choice.FastConfirmation;
const BeaconConfig = @import("./BeaconConfig.zig");
const OwnedConfigRc = BeaconConfig.OwnedConfigRc;
const js_types = @import("./js_types.zig");
const sszValueToNapiValue = @import("./to_napi_value.zig").sszValueToNapiValue;

pub const js_meta = js.class(.{ .properties = .{
    .timeMs = js.prop(.{ .get = true, .set = false }),
    .currentSlot = js.prop(.{ .get = true, .set = false }),
    .blockCount = js.prop(.{ .get = true, .set = false }),
    .voteCount = js.prop(.{ .get = true, .set = false }),
    .queuedVoteCount = js.prop(.{ .get = true, .set = false }),
    .equivocatingCount = js.prop(.{ .get = true, .set = false }),
    .voteChangesTotal = js.prop(.{ .get = true, .set = false }),
    .proposerBoostRoot = js.prop(.{ .get = true, .set = false }),
    .justifiedTotalBalance = js.prop(.{ .get = true, .set = false }),
    .confirmedRoot = js.prop(.{ .get = true, .set = false }),
} });

const allocator = std.heap.c_allocator;
const NO_INDEX: u32 = std.math.maxInt(u32);
/// An indexed attestation covers at most every committee of one slot.
const max_attesting_indices = preset.MAX_VALIDATORS_PER_COMMITTEE * preset.MAX_COMMITTEES_PER_SLOT;

/// Shares the store, config, and JS provider callbacks with regen independently of
/// the binding shell. Heap allocation keeps the provider context and store pointers stable.
const NativeStore = struct {
    store: Store,
    config_rc: *OwnedConfigRc,
    justified_balances: napi.Ref,
    slot_committee_members: napi.Ref,
    state_balance_increments: ?napi.Ref,
    checkpoint_balance_source: ?napi.Ref,
    pulled_up_balance_source: ?napi.Ref,
    fast_confirmation: ?FastConfirmation = null,
    indices: std.ArrayList(ValidatorIndex) = .empty,
    indices_2: std.ArrayList(ValidatorIndex) = .empty,
    /// The largest `validatorCount` among the anchor and the imported blocks.
    validator_count: u64,
    /// Set while a provider runs or its result is read, getters included: the store is mid-call.
    in_provider: bool = false,

    pub fn deinit(self: *NativeStore) void {
        self.store.deinit();
        self.indices.deinit(allocator);
        self.indices_2.deinit(allocator);
        self.justified_balances.delete() catch {};
        self.slot_committee_members.delete() catch {};
        if (self.state_balance_increments) |ref| ref.delete() catch {};
        if (self.checkpoint_balance_source) |ref| ref.delete() catch {};
        if (self.pulled_up_balance_source) |ref| ref.delete() catch {};
        self.config_rc.unref();
    }
};
pub const NativeStoreRc = @import("state_transition").RefCount(NativeStore);

native_store_rc: *NativeStoreRc,
const ForkChoice = @This();

/// `anchor` is a block summary (see `onBlock`) whose `slot` is the anchor block's slot
/// and whose checkpoints are its state's. Its optional `stateSlot` is the state's slot,
/// which sets the store's time and the finalized anchor's checkpoint epoch (see
/// `Store.initFromSummary`). The anchor takes its block's fork: a pre-Gloas block whose
/// state is past the Gloas fork carries its own payload, and the first Gloas child extends
/// it. `provider.justifiedBalances(epoch, root)` returns the effective balance increments
/// of the checkpoint state with inactive and slashed validators zeroed;
/// `provider.slotCommitteeMembers(root, slot)` returns the members of every beacon
/// committee of `slot` in the state of block `root`; the optional
/// `provider.stateBalanceIncrements(root)` returns that state's effective balance
/// increments, which `is_head_weak` reads for an equivocator zeroed in the justified ones.
/// A provider that also has `checkpointBalanceSource(epoch, root)` and
/// `pulledUpBalanceSource(root, epoch)` turns on the fast confirmation rule; both return
/// `{effectiveBalanceIncrements, zeroInactiveIncrements, activeIndices}` of the state
/// at the checkpoint, or of block `root`'s state advanced to the start of `epoch`.
/// With `unfinalized_ancestors` the anchor is not finalized: the store starts at the
/// anchor's checkpoints, see `Store.initFromUnfinalizedSummary`.
pub fn init(config: *const BeaconConfig, genesis_time: js.Number, anchor: js.Value, provider: js.Value, unfinalized_ancestors: ?js.Array) !ForkChoice {
    const env = js.env();
    const provider_value = provider.toValue();
    const justified_balances = try functionRef(env, provider_value, "justifiedBalances");
    errdefer justified_balances.delete() catch {};
    const slot_committee_members = try functionRef(env, provider_value, "slotCommitteeMembers");
    errdefer slot_committee_members.delete() catch {};
    const state_balance_increments = if (try isPresent(try provider_value.getNamedProperty("stateBalanceIncrements"))) try functionRef(env, provider_value, "stateBalanceIncrements") else null;
    errdefer if (state_balance_increments) |ref| ref.delete() catch {};
    const fast_confirmation = try isPresent(try provider_value.getNamedProperty("checkpointBalanceSource"));
    const checkpoint_balance_source = if (fast_confirmation) try functionRef(env, provider_value, "checkpointBalanceSource") else null;
    errdefer if (checkpoint_balance_source) |ref| ref.delete() catch {};
    const pulled_up_balance_source = if (fast_confirmation) try functionRef(env, provider_value, "pulledUpBalanceSource") else null;
    errdefer if (pulled_up_balance_source) |ref| ref.delete() catch {};

    const config_rc = config.config_rc.ref();
    errdefer config_rc.unref();
    const beacon_config = &config_rc.instance.config;
    const summary = try blockSummary(beacon_config, anchor.toValue());
    const state_slot_value = try anchor.toValue().getNamedProperty("stateSlot");
    const state_slot = if (try isPresent(state_slot_value)) try toU64(state_slot_value) else summary.slot;
    const validator_count = try summaryValidatorCount(anchor.toValue());
    const genesis = try genesis_time.toSafeInteger();
    var ancestors_buffer: [fork_choice.MAX_ANCHOR_ANCESTORS]fork_choice.AnchorAncestor = undefined;
    const ancestors = if (unfinalized_ancestors) |array| try anchorAncestors(array, &ancestors_buffer) else null;

    const native_store_rc = try NativeStoreRc.create(allocator, .{
        .store = undefined,
        .config_rc = config_rc,
        .justified_balances = justified_balances,
        .slot_committee_members = slot_committee_members,
        .state_balance_increments = state_balance_increments,
        .checkpoint_balance_source = checkpoint_balance_source,
        .pulled_up_balance_source = pulled_up_balance_source,
        .validator_count = validator_count,
    });
    errdefer allocator.destroy(native_store_rc);
    const inner = &native_store_rc.instance;
    const state_provider: fork_choice.StateProvider = .{ .ctx = inner, .vtable = &provider_vtable };
    inner.store = if (ancestors) |list|
        try Store.initFromUnfinalizedSummary(allocator, beacon_config, genesis, summary, state_slot, list, state_provider)
    else
        try Store.initFromSummary(allocator, beacon_config, genesis, summary, state_slot, state_provider);
    if (fast_confirmation) inner.fast_confirmation = .init(&inner.store);
    return .{ .native_store_rc = native_store_rc };
}

pub fn deinit(self: *ForkChoice) void {
    self.native_store_rc.unref();
}

fn functionRef(env: napi.Env, object: napi.Value, comptime name: [:0]const u8) !napi.Ref {
    const function = try object.getNamedProperty(name);
    if (try function.typeof() != .function) return error.InvalidProvider;
    return env.createReference(function, 0);
}

fn callProvider(env: napi.Env, ref: napi.Ref, args: anytype) !napi.Value {
    const value = try ref.getValue();
    if (value.value == null) return error.ProviderCollected;
    return env.callFunction(value, try env.getUndefined(), args);
}

fn enter(self: *ForkChoice) !void {
    if (self.native_store_rc.instance.in_provider) return error.ReentrantCall;
}

const provider_vtable: fork_choice.StateProvider.VTable = .{
    .justifiedBalances = providerJustifiedBalances,
    .slotCommitteeMembers = providerSlotCommitteeMembers,
    .stateBalanceIncrements = providerStateBalanceIncrements,
    .checkpointBalanceSource = providerCheckpointBalanceSource,
    .pulledUpBalanceSource = providerPulledUpBalanceSource,
};

fn providerJustifiedBalances(ctx: *anyopaque, gpa: std.mem.Allocator, checkpoint: Checkpoint) anyerror!fork_choice.JustifiedBalances {
    const inner: *NativeStore = @ptrCast(@alignCast(ctx));
    inner.in_provider = true;
    defer inner.in_provider = false;
    const env = js.env();
    const result = try callProvider(env, inner.justified_balances, .{
        try env.createDouble(@floatFromInt(checkpoint.epoch)),
        js.Uint8Array.from(&checkpoint.root).toValue(),
    });
    try js.Uint16Array.validateArg(result);
    const increments = try js_types.wrap(js.Uint16Array, result).toSlice();
    const owned = try gpa.dupe(u16, increments);
    errdefer gpa.free(owned);
    // The increments arrive with inactive and slashed validators zeroed, so every
    // validator can count as active here.
    var active = try std.bit_set.Dynamic.initFull(gpa, owned.len);
    errdefer active.deinit(gpa);
    return .{ .effective_balance_increments = owned, .active_unslashed = active };
}

fn providerSlotCommitteeMembers(ctx: *anyopaque, gpa: std.mem.Allocator, root: Root, slot: Slot, out: *std.ArrayList(ValidatorIndex)) anyerror!void {
    const inner: *NativeStore = @ptrCast(@alignCast(ctx));
    inner.in_provider = true;
    defer inner.in_provider = false;
    const env = js.env();
    const result = try callProvider(env, inner.slot_committee_members, .{
        js.Uint8Array.from(&root).toValue(),
        try env.createDouble(@floatFromInt(slot)),
    });
    try js.Uint32Array.validateArg(result);
    const members = try js_types.wrap(js.Uint32Array, result).toSlice();
    if (members.len > max_attesting_indices) return error.TooManyCommitteeMembers;
    try out.ensureUnusedCapacity(gpa, members.len);
    for (members) |member| out.appendAssumeCapacity(member);
}

fn providerStateBalanceIncrements(ctx: *anyopaque, _: std.mem.Allocator, root: Root, validators: []const ValidatorIndex, out: []u16) anyerror!void {
    const inner: *NativeStore = @ptrCast(@alignCast(ctx));
    const ref = inner.state_balance_increments orelse {
        @memset(out, 0);
        return;
    };
    inner.in_provider = true;
    defer inner.in_provider = false;
    const env = js.env();
    const result = try callProvider(env, ref, .{js.Uint8Array.from(&root).toValue()});
    try js.Uint16Array.validateArg(result);
    const increments = try js_types.wrap(js.Uint16Array, result).toSlice();
    for (validators, out) |validator, *increment| {
        increment.* = if (validator < increments.len) increments[validator] else 0;
    }
}

fn providerCheckpointBalanceSource(ctx: *anyopaque, gpa: std.mem.Allocator, checkpoint: Checkpoint) anyerror!fork_choice.BalanceSource {
    const inner: *NativeStore = @ptrCast(@alignCast(ctx));
    const ref = inner.checkpoint_balance_source orelse return error.FastConfirmationUnsupported;
    inner.in_provider = true;
    defer inner.in_provider = false;
    const env = js.env();
    const result = try callProvider(env, ref, .{
        try env.createDouble(@floatFromInt(checkpoint.epoch)),
        js.Uint8Array.from(&checkpoint.root).toValue(),
    });
    return balanceSource(gpa, result);
}

fn providerPulledUpBalanceSource(ctx: *anyopaque, gpa: std.mem.Allocator, root: Root, epoch: fork_choice.store.Epoch) anyerror!fork_choice.BalanceSource {
    const inner: *NativeStore = @ptrCast(@alignCast(ctx));
    const ref = inner.pulled_up_balance_source orelse return error.FastConfirmationUnsupported;
    inner.in_provider = true;
    defer inner.in_provider = false;
    const env = js.env();
    const result = try callProvider(env, ref, .{
        js.Uint8Array.from(&root).toValue(),
        try env.createDouble(@floatFromInt(epoch)),
    });
    return balanceSource(gpa, result);
}

/// A state's validators as the fast confirmation rule reads them. `zeroInactiveIncrements`
/// has one entry per validator with inactive and slashed validators zeroed, so an active
/// validator it zeroes despite a nonzero balance is slashed.
fn balanceSource(gpa: std.mem.Allocator, object: napi.Value) !fork_choice.BalanceSource {
    // Every getter runs before any slice is taken, so none can detach a buffer already read.
    const increments_value = try object.getNamedProperty("effectiveBalanceIncrements");
    const zero_inactive_value = try object.getNamedProperty("zeroInactiveIncrements");
    const active_indices_value = try object.getNamedProperty("activeIndices");
    const increments = try typedArraySlice(js.Uint16Array, u16, increments_value);
    const zero_inactive = try typedArraySlice(js.Uint16Array, u16, zero_inactive_value);
    const active_indices = try typedArraySlice(js.Uint32Array, u32, active_indices_value);
    const validator_count = zero_inactive.len;
    if (increments.len < validator_count or active_indices.len > validator_count) return error.InvalidBalanceSource;
    const owned = try gpa.dupe(u16, increments[0..validator_count]);
    errdefer gpa.free(owned);
    var active = try std.bit_set.Dynamic.initEmpty(gpa, validator_count);
    errdefer active.deinit(gpa);
    var slashed = try std.bit_set.Dynamic.initEmpty(gpa, validator_count);
    errdefer slashed.deinit(gpa);
    for (active_indices) |index| {
        if (index >= validator_count) return error.InvalidActiveIndex;
        active.set(index);
        if (zero_inactive[index] == 0 and owned[index] > 0) slashed.set(index);
    }
    return .{ .effective_balance_increments = owned, .active = active, .slashed = slashed };
}

fn typedArraySlice(comptime T: type, comptime Element: type, value: napi.Value) ![]Element {
    try T.validateArg(value);
    return js_types.wrap(T, value).toSlice();
}

// --- argument conversion ----------------------------------------------------------

fn toU64(value: napi.Value) !u64 {
    return js_types.wrap(js.Number, value).toSafeInteger();
}

fn toRoot(value: napi.Value) !Root {
    const info = try value.getTypedarrayInfo();
    if (info.array_type != .uint8 or info.data.len != 32) return error.InvalidRootLength;
    return info.data[0..32].*;
}

fn rootArg(value: js.Uint8Array) !Root {
    const slice = try value.toSlice();
    if (slice.len != 32) return error.InvalidRootLength;
    return slice[0..32].*;
}

fn isPresent(value: napi.Value) !bool {
    const value_type = try value.typeof();
    return value_type != .undefined and value_type != .null;
}

fn toCheckpoint(value: napi.Value) !Checkpoint {
    return .{
        .epoch = try toU64(try value.getNamedProperty("epoch")),
        .root = try toRoot(try value.getNamedProperty("root")),
    };
}

fn toExecutionStatus(value: u32) !ExecutionStatus {
    return std.enums.fromInt(ExecutionStatus, value) orelse error.InvalidExecutionStatus;
}

/// The facts of spec `on_block` as a JavaScript object. `payloadBlockHash` and
/// `bidParentBlockHash` default to zero, `arrivalMsIntoSlot` to the store's time.
fn blockSummary(config: *const @import("config").BeaconConfig, object: napi.Value) !BlockSummary {
    const slot = try toU64(try object.getNamedProperty("slot"));
    var summary: BlockSummary = .{
        .root = try toRoot(try object.getNamedProperty("root")),
        .parent_root = try toRoot(try object.getNamedProperty("parentRoot")),
        .slot = slot,
        .proposer_index = try toU64(try object.getNamedProperty("proposerIndex")),
        .state_root = try toRoot(try object.getNamedProperty("stateRoot")),
        .fork = config.forkSeq(slot),
        .justified_checkpoint = try toCheckpoint(try object.getNamedProperty("justifiedCheckpoint")),
        .finalized_checkpoint = try toCheckpoint(try object.getNamedProperty("finalizedCheckpoint")),
        .unrealized_justified_checkpoint = try toCheckpoint(try object.getNamedProperty("unrealizedJustifiedCheckpoint")),
        .unrealized_finalized_checkpoint = try toCheckpoint(try object.getNamedProperty("unrealizedFinalizedCheckpoint")),
        .execution_status = try toExecutionStatus(try (try object.getNamedProperty("executionStatus")).getValueUint32()),
    };
    const payload_block_hash = try object.getNamedProperty("payloadBlockHash");
    if (try isPresent(payload_block_hash)) summary.payload_block_hash = try toRoot(payload_block_hash);
    const bid_parent_block_hash = try object.getNamedProperty("bidParentBlockHash");
    if (try isPresent(bid_parent_block_hash)) summary.bid_parent_block_hash = try toRoot(bid_parent_block_hash);
    const arrival = try object.getNamedProperty("arrivalMsIntoSlot");
    if (try isPresent(arrival)) summary.arrival_ms_into_slot = try toU64(arrival);
    return summary;
}

fn summaryValidatorCount(object: napi.Value) !u64 {
    return toU64(try object.getNamedProperty("validatorCount"));
}

fn anchorAncestors(array: js.Array, buffer: *[fork_choice.MAX_ANCHOR_ANCESTORS]fork_choice.AnchorAncestor) ![]const fork_choice.AnchorAncestor {
    const len = try array.length();
    if (len > buffer.len) return error.TooManyAnchorAncestors;
    for (buffer[0..len], 0..) |*ancestor, i| {
        const object = (try array.get(@intCast(i))).toValue();
        ancestor.* = .{
            .root = try toRoot(try object.getNamedProperty("root")),
            .slot = try toU64(try object.getNamedProperty("slot")),
        };
    }
    return buffer[0..len];
}

fn toAttestationData(object: napi.Value) !AttestationData {
    return .{
        .slot = try toU64(try object.getNamedProperty("slot")),
        .index = try toU64(try object.getNamedProperty("index")),
        .beacon_block_root = try toRoot(try object.getNamedProperty("beaconBlockRoot")),
        .source = try toCheckpoint(try object.getNamedProperty("source")),
        .target = try toCheckpoint(try object.getNamedProperty("target")),
    };
}

/// Each epoch transition since finality, one ahead of the clock, adds at most `MAX_PENDING_DEPOSITS_PER_EPOCH` validators.
fn validatorLimit(inner: *const NativeStore) u64 {
    const store = &inner.store;
    const epochs = @max(1, (store.currentSlot() / preset.SLOTS_PER_EPOCH + 1) -| store.finalized_checkpoint.epoch);
    return inner.validator_count +| preset.MAX_PENDING_DEPOSITS_PER_EPOCH *| epochs;
}

/// The store keeps per-validator slots up to the largest index, so indices are bounded.
fn widenIndices(list: *std.ArrayList(ValidatorIndex), indices: []const u32, limit: u64) ![]const ValidatorIndex {
    if (indices.len > max_attesting_indices) return error.TooManyAttestingIndices;
    list.clearRetainingCapacity();
    try list.ensureTotalCapacity(allocator, indices.len);
    for (indices) |index| {
        if (index >= limit) return error.ValidatorIndexOutOfRange;
        list.appendAssumeCapacity(index);
    }
    return list.items;
}

fn blockArg(self: *const ForkChoice, value: js.Number) !BlockIndex {
    const index = try value.toU32Exact();
    if (index >= self.native_store_rc.instance.store.blockCount()) return error.InvalidBlockIndex;
    return index;
}

fn nodeArg(self: *const ForkChoice, value: js.Number) !ForkChoiceNode {
    const node = fork_choice.store.nodeAt(try value.toU32Exact());
    if (node.block >= self.native_store_rc.instance.store.blockCount()) return error.InvalidNodeId;
    return node;
}

fn nodeNumber(node: ForkChoiceNode) js.Number {
    return js.Number.from(fork_choice.store.nodeId(node));
}

// --- time -------------------------------------------------------------------------

pub fn timeMs(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.time_ms);
}

pub fn currentSlot(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.currentSlot());
}

/// Spec `compute_time_at_slot_ms`.
pub fn timeAtSlotMs(self: *ForkChoice, slot: js.Number) !js.Number {
    try self.enter();
    return js.Number.from(self.native_store_rc.instance.store.slotStartMs(try slot.toSafeInteger()));
}

/// Spec `on_tick`. Time does not run backwards: an earlier `time_ms` is ignored.
pub fn onTick(self: *ForkChoice, time_ms: js.Number) !void {
    try self.enter();
    const time = try time_ms.toSafeInteger();
    if (time <= self.native_store_rc.instance.store.time_ms) return;
    try self.native_store_rc.instance.store.onTick(time);
}

// --- handlers ---------------------------------------------------------------------

/// Spec `on_block` from the block's facts. Returns the block's index.
pub fn onBlock(self: *ForkChoice, block: js.Value) !js.Number {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const summary = try blockSummary(store.config, block.toValue());
    const validator_count = try summaryValidatorCount(block.toValue());
    try store.onBlockSummary(summary);
    self.native_store_rc.instance.validator_count = @max(self.native_store_rc.instance.validator_count, validator_count);
    return js.Number.from(store.blockIndex(summary.root).?);
}

/// Spec `on_attestation` for an attestation verified against its target state.
pub fn onAttestation(
    self: *ForkChoice,
    slot: js.Number,
    index: js.Number,
    beacon_block_root: js.Uint8Array,
    target_epoch: js.Number,
    target_root: js.Uint8Array,
    attesting_indices: js.Uint32Array,
    is_from_block: js.Boolean,
) !void {
    try self.enter();
    const data: AttestationData = .{
        .slot = try slot.toSafeInteger(),
        .index = try index.toSafeInteger(),
        .beacon_block_root = try rootArg(beacon_block_root),
        .source = .{ .epoch = 0, .root = constants.ZERO_HASH },
        .target = .{ .epoch = try target_epoch.toSafeInteger(), .root = try rootArg(target_root) },
    };
    const indices = try widenIndices(&self.native_store_rc.instance.indices, try attesting_indices.toSlice(), validatorLimit(&self.native_store_rc.instance));
    try self.native_store_rc.instance.store.onAttestationData(&data, indices, try is_from_block.toBool());
}

/// Spec `on_attester_slashing` for two attestations verified against the justified
/// state, each `{slot, index, beaconBlockRoot, source, target}` with its sorted indices.
pub fn onAttesterSlashing(
    self: *ForkChoice,
    data_1: js.Value,
    indices_1: js.Uint32Array,
    data_2: js.Value,
    indices_2: js.Uint32Array,
) !void {
    try self.enter();
    const limit = validatorLimit(&self.native_store_rc.instance);
    const attestation_1 = try toAttestationData(data_1.toValue());
    const attestation_2 = try toAttestationData(data_2.toValue());
    const wide_1 = try widenIndices(&self.native_store_rc.instance.indices, try indices_1.toSlice(), limit);
    const wide_2 = try widenIndices(&self.native_store_rc.instance.indices_2, try indices_2.toSlice(), limit);
    try self.native_store_rc.instance.store.onAttesterSlashingData(&attestation_1, wide_1, &attestation_2, wide_2);
}

/// Spec `notify_ptc_messages` for one indexed payload attestation: `positions` are the
/// PTC positions that voted.
pub fn onPtcVotes(
    self: *ForkChoice,
    beacon_block_root: js.Uint8Array,
    slot: js.Number,
    positions: js.Uint16Array,
    payload_present: js.Boolean,
    blob_data_available: js.Boolean,
) !void {
    try self.enter();
    try self.native_store_rc.instance.store.onPtcVotes(
        try rootArg(beacon_block_root),
        try slot.toSafeInteger(),
        try positions.toSlice(),
        try payload_present.toBool(),
        try blob_data_available.toBool(),
    );
}

/// Spec `on_execution_payload_envelope` for a verified envelope. `inclusion_list_satisfied`
/// is the Heze engine verdict, omitted when there is none.
pub fn onExecutionPayload(
    self: *ForkChoice,
    beacon_block_root: js.Uint8Array,
    execution_status: js.Number,
    inclusion_list_satisfied: ?js.Boolean,
) !void {
    try self.enter();
    const satisfied: ?bool = if (inclusion_list_satisfied) |value| try value.toBool() else null;
    try self.native_store_rc.instance.store.onExecutionPayloadEnvelope(
        try rootArg(beacon_block_root),
        try toExecutionStatus(try execution_status.toU32Exact()),
        satisfied,
    );
}

/// Returns whether the verdict changed.
pub fn recordInclusionListSatisfaction(self: *ForkChoice, block: js.Number, satisfied: js.Boolean) !js.Boolean {
    try self.enter();
    return js.Boolean.from(self.native_store_rc.instance.store.recordInclusionListSatisfaction(try self.blockArg(block), try satisfied.toBool()));
}

/// The recorded verdict, `undefined` when the engine reported none.
pub fn inclusionListSatisfaction(self: *ForkChoice, block: js.Number) !?js.Boolean {
    try self.enter();
    return switch (self.native_store_rc.instance.store.blocks.items(.inclusion_list_satisfaction)[try self.blockArg(block)]) {
        .unknown => null,
        .unsatisfied => js.Boolean.from(false),
        .satisfied => js.Boolean.from(true),
    };
}

pub fn isPayloadInclusionListSatisfied(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    return js.Boolean.from(self.native_store_rc.instance.store.isPayloadInclusionListSatisfied(try self.blockArg(block)));
}

/// Optimistic sync: the payload with `block_hash` and those below it are valid. Returns
/// the `Store.VerdictResult` tag.
pub fn onPayloadValid(self: *ForkChoice, block_hash: js.Uint8Array) !js.String {
    try self.enter();
    return js.String.from(@tagName(self.native_store_rc.instance.store.onPayloadValid(try rootArg(block_hash))));
}

/// Optimistic sync: the engine judged a payload INVALID, starting from block `from_root`
/// whose payload chain holds `from_block_hash`. `judged` is a `Store.InvalidJudged` tag.
/// Returns the `Store.VerdictResult` tag. See `Store.onPayloadInvalid`.
pub fn onPayloadInvalid(
    self: *ForkChoice,
    from_root: js.Uint8Array,
    from_block_hash: js.Uint8Array,
    latest_valid_hash: ?js.Uint8Array,
    judged: js.String,
) !js.String {
    try self.enter();
    const lvh: ?Root = if (latest_valid_hash) |hash| try rootArg(hash) else null;
    var buf: [16]u8 = undefined;
    const judged_tag = std.meta.stringToEnum(fork_choice.store.InvalidJudged, try judged.toSlice(&buf)) orelse return error.InvalidJudged;
    const result = try self.native_store_rc.instance.store.onPayloadInvalid(try rootArg(from_root), try rootArg(from_block_hash), lvh, judged_tag);
    return js.String.from(@tagName(result));
}

/// Drops every block that does not descend from the finalized block. Returns the new
/// index of each old block index, `0xffffffff` for a dropped block, or `undefined` when
/// nothing was dropped.
pub fn prune(self: *ForkChoice) !?js.Uint32Array {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const old_count = store.blockCount();
    const old_roots = try allocator.dupe(Root, store.blocks.items(.root));
    defer allocator.free(old_roots);
    if (try store.prune() == 0) return null;
    const remap = try js.Uint32Array.alloc(old_count);
    for (old_roots, try remap.toSlice()) |root, *target| target.* = store.blockIndex(root) orelse NO_INDEX;
    return remap;
}

// --- head -------------------------------------------------------------------------

/// Spec `get_head` as a node id.
pub fn getHead(self: *ForkChoice) !js.Number {
    try self.enter();
    return nodeNumber(try self.native_store_rc.instance.store.getHead());
}

/// Spec `get_proposer_head` for the head node `head` and proposal `slot`, proposing
/// `ms_into_slot` into the current slot: the node id to build on when the head is reorged
/// out, otherwise the reason it is kept.
pub fn getProposerHead(self: *ForkChoice, head: js.Number, slot: js.Number, ms_into_slot: js.Number) !js.Value {
    try self.enter();
    const env = js.env();
    const decision = try fork_choice.proposer_head.decide(&self.native_store_rc.instance.store, try self.nodeArg(head), try slot.toSafeInteger(), try toU64(ms_into_slot.toValue()));
    return switch (decision) {
        .reorg => |node| js_types.wrap(js.Value, nodeNumber(node).toValue()),
        .keep => |reason| js_types.wrap(js.Value, try env.createStringUtf8(@tagName(reason))),
    };
}

/// Spec `is_head_weak`.
pub fn isHeadWeak(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const index = try self.blockArg(block);
    try fork_choice.head.ensureComputed(store);
    return js.Boolean.from(try fork_choice.head.isHeadWeak(store, index));
}

/// Spec `is_parent_strong` for the parent of `block`.
pub fn isParentStrong(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const index = try self.blockArg(block);
    if (store.blocks.items(.parent)[index] == NO_BLOCK) return error.UnknownParent;
    try fork_choice.head.ensureComputed(store);
    return js.Boolean.from(fork_choice.head.isParentStrong(store, index));
}

/// Spec `is_proposer_equivocation`.
pub fn isProposerEquivocation(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    return js.Boolean.from(fork_choice.proposer_head.isProposerEquivocation(&self.native_store_rc.instance.store, try self.blockArg(block)));
}

/// Spec `get_weight` per node id, in Gwei.
pub fn weights(self: *ForkChoice) !js.BigUint64Array {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    try fork_choice.head.ensureComputed(store);
    const out = try js.BigUint64Array.alloc(store.blockCount() * fork_choice.store.NODES_PER_BLOCK);
    for (try out.toSlice(), 0..) |*weight, id| {
        weight.* = fork_choice.head.weight(store, fork_choice.store.nodeAt(@intCast(id)));
    }
    return out;
}

/// Spec `get_attestation_score` per node id, in Gwei.
pub fn attestationScores(self: *ForkChoice) !js.BigUint64Array {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    try fork_choice.head.ensureComputed(store);
    return js.BigUint64Array.from(store.head_cache.weight.items);
}

/// The best child of each node id, `0xffffffff` for a node without a viable child.
pub fn bestChildren(self: *ForkChoice) !js.Uint32Array {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    try fork_choice.head.ensureComputed(store);
    return js.Uint32Array.from(store.head_cache.best_child.items);
}

/// The worst engine verdict on the payloads each node id stands on. Still returned when the
/// justified block stands on an invalidated payload and there is no head.
pub fn executionStatuses(self: *ForkChoice) !js.Uint8Array {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    fork_choice.head.ensureComputed(store) catch |err| if (err != error.InvalidJustifiedPayload) return err;
    return js.Uint8Array.from(@ptrCast(store.head_cache.execution.items));
}

/// Leaves of the filtered block tree as `{root, payloadStatus, weight}`.
pub fn viableHeads(self: *ForkChoice) !js.Array {
    try self.enter();
    const env = js.env();
    const heads = try self.native_store_rc.instance.store.viableHeads(allocator);
    defer allocator.free(heads);
    const out = try env.createArrayWithLength(heads.len);
    for (heads, 0..) |head, i| {
        const object = try env.createObject();
        try object.setNamedProperty("root", js.Uint8Array.from(&head.root).toValue());
        try object.setNamedProperty("payloadStatus", try env.createUint32(@backingInt(head.payload_status)));
        try object.setNamedProperty("weight", try env.createBigintUint64(head.weight));
        try out.setElement(@intCast(i), object);
    }
    return js_types.wrap(js.Array, out);
}

// --- store state ------------------------------------------------------------------

pub fn blockCount(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.blockCount());
}

/// Validators the store has a latest message slot for.
pub fn voteCount(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.latest_votes.items.len);
}

pub fn queuedVoteCount(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.queuedVoteCount());
}

pub fn voteChangesTotal(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.head_cache.vote_changes_total);
}

pub fn equivocatingCount(self: *ForkChoice) js.Number {
    return js.Number.from(self.native_store_rc.instance.store.equivocating_indices.count());
}

pub fn proposerBoostRoot(self: *ForkChoice) js.Uint8Array {
    return js.Uint8Array.from(&self.native_store_rc.instance.store.proposer_boost_root);
}

/// Total active unslashed balance of the justified state in Gwei.
pub fn justifiedTotalBalance(self: *ForkChoice) js.BigInt {
    return js.BigInt.from(self.native_store_rc.instance.store.justified_total_balance);
}

// --- fast confirmation --------------------------------------------------------------

fn fastConfirmation(self: *ForkChoice) !*FastConfirmation {
    if (self.native_store_rc.instance.fast_confirmation) |*fcr| return fcr;
    return error.FastConfirmationDisabled;
}

/// Spec `on_fast_confirmation`: once per slot, after the tick that applies the past
/// slots' votes.
pub fn onFastConfirmation(self: *ForkChoice) !void {
    try self.enter();
    try (try self.fastConfirmation()).onFastConfirmation(&self.native_store_rc.instance.store);
}

/// Spec `fcr_store.confirmed_root`.
pub fn confirmedRoot(self: *ForkChoice) !js.Uint8Array {
    try self.enter();
    return js.Uint8Array.from(&(try self.fastConfirmation()).confirmed_root);
}

/// The spec `FastConfirmationStore` fields, checkpoints as `{epoch, root}`.
pub fn fastConfirmationStore(self: *ForkChoice) !js.Value {
    try self.enter();
    const env = js.env();
    const fcr = try self.fastConfirmation();
    const object = try env.createObject();
    try object.setNamedProperty("confirmedRoot", js.Uint8Array.from(&fcr.confirmed_root).toValue());
    try object.setNamedProperty("previousEpochObservedJustifiedCheckpoint", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &fcr.previous_epoch_observed_justified_checkpoint));
    try object.setNamedProperty("currentEpochObservedJustifiedCheckpoint", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &fcr.current_epoch_observed_justified_checkpoint));
    try object.setNamedProperty("previousEpochGreatestUnrealizedCheckpoint", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &fcr.previous_epoch_greatest_unrealized_checkpoint));
    try object.setNamedProperty("previousSlotHead", js.Uint8Array.from(&fcr.previous_slot_head).toValue());
    try object.setNamedProperty("currentSlotHead", js.Uint8Array.from(&fcr.current_slot_head).toValue());
    return js_types.wrap(js.Value, object);
}

/// The store's four checkpoints as `{epoch, root}`.
pub fn checkpoints(self: *ForkChoice) !js.Value {
    try self.enter();
    const env = js.env();
    const store = &self.native_store_rc.instance.store;
    const object = try env.createObject();
    try object.setNamedProperty("justified", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &store.justified_checkpoint));
    try object.setNamedProperty("finalized", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &store.finalized_checkpoint));
    try object.setNamedProperty("unrealizedJustified", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &store.unrealized_justified_checkpoint));
    try object.setNamedProperty("unrealizedFinalized", try sszValueToNapiValue(env, ct.phase0.Checkpoint, &store.unrealized_finalized_checkpoint));
    return js_types.wrap(js.Value, object);
}

/// The index of the block with `root`, `undefined` when the store does not have it.
pub fn blockIndex(self: *ForkChoice, root: js.Uint8Array) !?js.Number {
    try self.enter();
    const index = self.native_store_rc.instance.store.blockIndex(try rootArg(root)) orelse return null;
    return js.Number.from(index);
}

/// The node id the block's `pending` node hangs from, `undefined` for the root block.
pub fn parentNode(self: *ForkChoice, block: js.Number) !?js.Number {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const index = try self.blockArg(block);
    const parent = store.blocks.items(.parent)[index];
    if (parent == NO_BLOCK) return null;
    return nodeNumber(.{ .block = parent, .payload_status = store.blocks.items(.parent_payload_status)[index] });
}

/// Spec `get_ancestor` on node ids, null when the ancestor is older than the store.
pub fn getAncestor(self: *ForkChoice, node: js.Number, slot: js.Number) !?js.Number {
    try self.enter();
    const ancestor = self.native_store_rc.instance.store.getAncestor(try self.nodeArg(node), try slot.toSafeInteger()) orelse return null;
    return nodeNumber(ancestor);
}

/// Whether the block descends from, or is, the store's finalized block.
pub fn isFinalizedDescendant(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    const store = &self.native_store_rc.instance.store;
    const ancestor = store.getCheckpointBlock(try self.blockArg(block), store.finalized_checkpoint.epoch) orelse return js.Boolean.from(false);
    return js.Boolean.from(std.mem.eql(u8, &store.blockRoot(ancestor), &store.finalized_checkpoint.root));
}

/// Spec `[proposer-timely, PTC-timely]` of `store.block_timeliness[root]`.
pub fn blockTimeliness(self: *ForkChoice, block: js.Number) !js.Array {
    try self.enter();
    const env = js.env();
    const timely = self.native_store_rc.instance.store.blocks.items(.timely)[try self.blockArg(block)];
    const out = try env.createArrayWithLength(timely.len);
    for (timely, 0..) |value, i| try out.setElement(@intCast(i), try env.getBoolean(value));
    return js_types.wrap(js.Array, out);
}

/// One byte per PTC position: bit 0 voted, bit 1 payload present, bit 2 blob data available.
pub fn ptcVotes(self: *ForkChoice, block: js.Number) !js.Uint8Array {
    try self.enter();
    const votes = &self.native_store_rc.instance.store.ptc_votes.items[try self.blockArg(block)];
    return js.Uint8Array.from(@ptrCast(votes));
}

/// Spec `should_extend_payload`. The block must be from the slot before the store's.
pub fn shouldExtendPayload(self: *ForkChoice, block: js.Number) !js.Boolean {
    try self.enter();
    return js.Boolean.from(try self.native_store_rc.instance.store.shouldExtendPayload(try self.blockArg(block)));
}

/// Spec `should_build_on_full` for an `empty` or `full` head node.
pub fn shouldBuildOnFull(self: *ForkChoice, head: js.Number, slot: js.Number) !js.Boolean {
    try self.enter();
    const node = try self.nodeArg(head);
    if (node.payload_status == .pending) return error.PendingHeadNode;
    return js.Boolean.from(self.native_store_rc.instance.store.shouldBuildOnFull(node, try slot.toSafeInteger()));
}

/// Every validator's latest message: its slot (`NaN` for none) and the node id it
/// counts on (`0xffffffff` for none or a pruned block).
pub fn latestMessages(self: *ForkChoice) !js.Value {
    try self.enter();
    const env = js.env();
    const store = &self.native_store_rc.instance.store;
    const votes = store.latest_votes.items;
    const slots = try js.Float64Array.alloc(votes.len);
    const nodes = try js.Uint32Array.alloc(votes.len);
    const messages = store.distinct_votes.messages.items;
    const vote_nodes = store.distinct_votes.nodes.items;
    for (votes, try slots.toSlice(), try nodes.toSlice()) |id, *slot, *node| {
        const voted = id != fork_choice.distinct_votes.NO_VOTE;
        slot.* = if (voted) @floatFromInt(messages[id].slot) else std.math.nan(f64);
        node.* = vote_nodes[id];
    }
    const object = try env.createObject();
    try object.setNamedProperty("slots", slots.toValue());
    try object.setNamedProperty("nodes", nodes.toValue());
    return js_types.wrap(js.Value, object);
}
