//! Process state behind native gossip attestation validation, shared by the `gossipValidation`
//! and `gossipQueues` modules and kept out of the JavaScript module surface.
//!
//! The environment that owns fork choice publishes a snapshot of fork choice and of the shufflings
//! of the head state and of the other states it caches, and moves the seen attester window with
//! the clock. Worker threads validate against the latest snapshot and check and mark seen
//! attesters concurrently.

const std = @import("std");
const js = @import("zapi:zapi").js;
const napi = @import("zapi:zapi").napi;
const gossip_validation = @import("gossip_validation");
const st = @import("state_transition");
const BeaconStateView = @import("./BeaconStateView.zig");
const OwnedConfigRc = @import("./BeaconConfig.zig").OwnedConfigRc;
const pubkeys = @import("./pubkeys.zig");
const blst = @import("./blst.zig");

const attestation = gossip_validation.attestation;
const Projection = gossip_validation.Projection;
const SeenAttesters = gossip_validation.SeenAttesters;
const ShufflingCache = gossip_validation.ShufflingCache;
const WorkerPool = gossip_validation.WorkerPool;
const ForkSeq = @import("config").ForkSeq;
const alloc = std.heap.c_allocator;

pub const Window = attestation.Window;
/// Validator indices the seen attester window covers; a larger index falls back.
const seen_capacity = 1 << 22;
/// Subnets at or above this were not known on ingress.
const subnet_count = 64;

/// The head state's three shufflings and every cached one.
const max_snapshot_shufflings = 3 + ShufflingCache.capacity;

const Snapshot = struct {
    projection: Projection,
    shufflings: [max_snapshot_shufflings]attestation.Shuffling = undefined,
    shuffling_rcs: [max_snapshot_shufflings]*st.EpochShufflingRc = undefined,
    shuffling_count: usize = 0,
    config_rc: *OwnedConfigRc,
    max_skip_slots: ?u64,

    pub fn deinit(self: *Snapshot) void {
        for (self.shuffling_rcs[0..self.shuffling_count]) |rc| rc.unref();
        self.config_rc.unref();
        self.projection.deinit();
        alloc.destroy(self);
    }

    fn add(self: *Snapshot, epoch: u64, decision_root: [32]u8, rc: *st.EpochShufflingRc) void {
        // An empty shuffling has no committees and would reject every vote.
        if (rc.get().active_indices.len == 0) return;
        for (self.shufflings[0..self.shuffling_count]) |entry| {
            if (entry.epoch == epoch and std.mem.eql(u8, &entry.decision_root, &decision_root)) return;
        }
        std.debug.assert(self.shuffling_count < max_snapshot_shufflings);
        self.shufflings[self.shuffling_count] = .{ .epoch = epoch, .decision_root = decision_root, .shuffling = rc.get() };
        self.shuffling_rcs[self.shuffling_count] = rc.ref();
        self.shuffling_count += 1;
    }

    fn context(self: *const Snapshot) attestation.Context {
        return .{
            .projection = &self.projection,
            .shufflings = self.shufflings[0..self.shuffling_count],
            .config = &self.config_rc.instance.config,
            .max_skip_slots = self.max_skip_slots,
        };
    }
};

var publisher: gossip_validation.Publisher(Snapshot) = .{ .allocator = alloc };
/// Owner only.
var shufflings: ShufflingCache = .{};
var owner: ?napi.c.napi_env = null;
var cleanup_token: u8 = 0;
/// Created by the owner on first use and kept for the life of the process, because worker
/// threads of any queue may still read it while environments shut down.
var seen: std.atomic.Value(?*SeenAttesters) = .init(null);

pub fn requireOwner() !void {
    const env = js.env().env;
    if (owner == null) {
        try js.env().addEnvCleanupHook(u8, &cleanup_token, cleanup);
        owner = env;
    } else if (owner != env) return error.GossipValidationOwnerOnly;
}

/// Validations hold a snapshot only while running, and finish before environment cleanup.
fn cleanup(_: *u8) void {
    publisher.clear(js.io()) catch {};
    shufflings.deinit();
    shufflings = .{};
    owner = null;
}

pub fn publishSnapshot(
    view: *BeaconStateView,
    blocks: []const Projection.Block,
    finalized_slot: u64,
    max_skip_slots: ?u64,
) !void {
    if (view.release_requested) return error.InvalidState;
    const cached = view.cached_state orelse return error.InvalidState;
    const config_rc = view.config_rc orelse return error.InvalidState;

    var projection = try Projection.init(alloc, blocks, finalized_slot);
    errdefer projection.deinit();

    const snapshot = try alloc.create(Snapshot);
    errdefer alloc.destroy(snapshot);

    snapshot.* = .{ .projection = projection, .config_rc = config_rc.ref(), .max_skip_slots = max_skip_slots };
    const epoch_cache = cached.epoch_cache;
    snapshot.add(epoch_cache.epoch, epoch_cache.current_decision_root, epoch_cache.current_shuffling);
    snapshot.add(epoch_cache.epoch + 1, epoch_cache.next_decision_root, epoch_cache.next_shuffling);
    if (epoch_cache.epoch > 0) snapshot.add(epoch_cache.epoch - 1, epoch_cache.previous_decision_root, epoch_cache.previous_shuffling);
    // Gossip votes target the previous epoch at the earliest.
    shufflings.prune(epoch_cache.epoch -| 1);
    for (shufflings.items()) |entry| snapshot.add(entry.epoch, entry.decision_root, entry.rc);

    publisher.publish(js.io(), snapshot) catch |err| {
        for (snapshot.shuffling_rcs[0..snapshot.shuffling_count]) |rc| rc.unref();
        snapshot.config_rc.unref();
        return err;
    };
}

/// Owner only. Keeps references to the three shufflings of `view` for later snapshots. Returns
/// whether any was new.
pub fn cacheShufflings(view: *BeaconStateView) !bool {
    if (view.release_requested) return error.InvalidState;
    const cached = view.cached_state orelse return error.InvalidState;
    const epoch_cache = cached.epoch_cache;
    var added = shufflings.add(epoch_cache.epoch, epoch_cache.current_decision_root, epoch_cache.current_shuffling);
    if (shufflings.add(epoch_cache.epoch + 1, epoch_cache.next_decision_root, epoch_cache.next_shuffling)) added = true;
    if (epoch_cache.epoch > 0 and shufflings.add(epoch_cache.epoch - 1, epoch_cache.previous_decision_root, epoch_cache.previous_shuffling)) added = true;
    return added;
}

pub fn clearSnapshot() !void {
    try publisher.clear(js.io());
}

/// Whether a snapshot is published, so native validation can decide anything.
pub fn ready() bool {
    const entry = publisher.acquire(js.io()) orelse return false;
    gossip_validation.Publisher(Snapshot).release(entry);
    return true;
}

/// Owner only. Moves the seen attester window to the clock's epoch.
pub fn advanceSeen(current_epoch: u64) !void {
    if (seen.load(.acquire)) |attesters| return attesters.advance(current_epoch);

    const created = try alloc.create(SeenAttesters);
    errdefer alloc.destroy(created);

    created.* = try SeenAttesters.init(alloc, seen_capacity);
    created.advance(current_epoch);
    seen.store(created, .release);
}

/// Records an attester the host accepted, so native validation ignores later duplicates.
pub fn markSeen(epoch: u64, index: u64) void {
    const attesters = seen.load(.acquire) orelse return;
    _ = attesters.markFirst(epoch, index);
}

/// Whether native validation or `markSeen` recorded the attester for `epoch`.
pub fn isSeen(epoch: u64, index: u64) bool {
    const attesters = seen.load(.acquire) orelse return false;
    return attesters.isKnown(epoch, index) orelse false;
}

/// Validates one batch against the latest snapshot, or leaves it all to the fallback when the
/// state it needs is missing. `check_seen` runs the seen attester check here instead of the host.
pub fn validate(
    subnets: []const u8,
    forks: []const ForkSeq,
    skip_signature: []const bool,
    check_seen: bool,
    window: Window,
    messages: []const []const u8,
    results: []attestation.MessageResult,
    batch: *attestation.BatchResult,
) void {
    const fallback = attestation.MessageResult{ .code = .fallback };
    const pool = blst.state.thread_pool orelse return @memset(results, fallback);
    if (!pubkeys.state.initialized) return @memset(results, fallback);
    const attesters: ?*SeenAttesters = if (check_seen) seen.load(.acquire) orelse return @memset(results, fallback) else null;
    const entry = publisher.acquire(js.io()) orelse return @memset(results, fallback);
    defer gossip_validation.Publisher(Snapshot).release(entry);

    const ctx = entry.value.context();
    attestation.validateBatch(&ctx, pool, &pubkeys.state.cache, js.io(), subnets, forks, skip_signature, attesters, window, messages, results, batch) catch
        return @memset(results, fallback);
}

/// Worker thread: validates a batch claimed from a gossip queue, seen attesters included.
pub fn validateQueued(slot: *WorkerPool.Slot) void {
    const n = slot.count;
    // The host marks messages of forks native validation does not serve with no subnet. The
    // whole batch goes to the host so no attester of it is marked seen here.
    for (slot.subnets[0..n]) |subnet| {
        if (subnet >= subnet_count) return @memset(slot.results[0..n], .{ .code = .fallback });
    }
    const skip: [WorkerPool.batch_max]bool = @splat(false);
    validate(slot.subnets[0..n], slot.forks[0..n], skip[0..n], true, slot.window, slot.messages[0..n], slot.results[0..n], &slot.batch);
}

/// The `NativeAttestationResults` object for `results`.
pub fn resultsValue(env: napi.Env, results: []const attestation.MessageResult, batch: *const attestation.BatchResult) !napi.Value {
    const count = results.len;
    const out = try env.createObject();
    const codes = try js.Uint8Array.alloc(count);
    const signature_valid = try js.Uint8Array.alloc(count);
    const validator_indices = try js.Float64Array.alloc(count);
    const committee_indices = try js.Uint32Array.alloc(count);
    const positions = try js.Uint32Array.alloc(count);
    const committee_sizes = try js.Uint32Array.alloc(count);
    const subnets = try js.Uint8Array.alloc(count);
    for (
        results,
        try codes.toSlice(),
        try signature_valid.toSlice(),
        try validator_indices.toSlice(),
        try committee_indices.toSlice(),
        try positions.toSlice(),
        try committee_sizes.toSlice(),
        try subnets.toSlice(),
    ) |r, *code, *sig, *validator, *committee, *position, *size, *subnet| {
        code.* = @backingInt(r.code);
        sig.* = @intFromBool(r.signature_valid);
        validator.* = @floatFromInt(r.validator_index);
        committee.* = @intCast(r.committee_index);
        position.* = r.committee_position;
        size.* = r.committee_size;
        subnet.* = r.subnet;
    }
    const data_root = try js.Uint8Array.alloc(32);
    @memcpy(try data_root.toSlice(), &batch.data_root);
    const signing_root = try js.Uint8Array.alloc(32);
    @memcpy(try signing_root.toSlice(), &batch.signing_root);
    try out.setNamedProperty("codes", codes.val);
    try out.setNamedProperty("signatureValid", signature_valid.val);
    try out.setNamedProperty("validatorIndices", validator_indices.val);
    try out.setNamedProperty("committeeIndices", committee_indices.val);
    try out.setNamedProperty("committeePositions", positions.val);
    try out.setNamedProperty("committeeSizes", committee_sizes.val);
    try out.setNamedProperty("expectedSubnets", subnets.val);
    try out.setNamedProperty("dataRoot", data_root.val);
    try out.setNamedProperty("signingRoot", signing_root.val);
    return out;
}
