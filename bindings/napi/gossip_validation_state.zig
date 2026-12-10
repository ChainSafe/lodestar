//! Process state behind native gossip attestation validation, shared by the `gossipValidation`
//! and `gossipQueues` modules and kept out of the JavaScript module surface.
//!
//! The environment that owns fork choice attaches the native fork choice store and feeds it the
//! shufflings of the states it processes. On that environment, `refresh` publishes a snapshot of
//! the block tree and the kept shufflings whenever either changed, and moves the seen attester
//! window with the clock. Worker threads validate against the latest snapshot and check and mark
//! seen attesters concurrently.

const std = @import("std");
const js = @import("zapi:zapi").js;
const napi = @import("zapi:zapi").napi;
const gossip_validation = @import("gossip_validation");
const st = @import("state_transition");
const BeaconStateView = @import("./BeaconStateView.zig");
const ForkChoice = @import("./ForkChoice.zig");
const Store = @import("fork_choice").Store;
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
/// Validator indices the seen attester window covers; a larger index is undecidable.
const seen_capacity = 1 << 22;
/// Subnets at or above this were not known on ingress.
const subnet_count = 64;

const Snapshot = struct {
    projection: Projection,
    shufflings: [ShufflingCache.capacity]attestation.Shuffling = undefined,
    shuffling_rcs: [ShufflingCache.capacity]*st.EpochShufflingRc = undefined,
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
        std.debug.assert(self.shuffling_count < ShufflingCache.capacity);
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

const Attached = struct {
    fork_choice: *ForkChoice,
    /// Keeps the fork choice object, and so its store, alive while attached.
    ref: napi.Ref,
    max_skip_slots: ?u64,
};

var publisher: gossip_validation.Publisher(Snapshot) = .{ .allocator = alloc };
// Owner only.
var attached: ?Attached = null;
var shufflings: ShufflingCache = .{};
/// The store's `tree_version` the published snapshot was built from, or a build last failed at;
/// null to build on the next refresh.
var published_tree: ?u64 = null;
/// Read by `refresh` from whichever environment drains a queue.
var owner: std.atomic.Value(napi.c.napi_env) = .init(null);
var cleanup_token: u8 = 0;
/// Created by the owner on first use and kept for the life of the process, because worker
/// threads of any queue may still read it while environments shut down.
var seen: std.atomic.Value(?*SeenAttesters) = .init(null);

pub fn requireOwner() !void {
    const env = js.env().env;
    const current = owner.load(.acquire);
    if (current == null) {
        try js.env().addEnvCleanupHook(u8, &cleanup_token, cleanup);
        owner.store(env, .release);
    } else if (current != env) return error.GossipValidationOwnerOnly;
}

/// Validations hold a snapshot only while running, and finish before environment cleanup.
fn cleanup(_: *u8) void {
    publisher.clear(js.io()) catch {};
    if (attached) |a| a.ref.delete() catch {};
    attached = null;
    published_tree = null;
    shufflings.deinit();
    shufflings = .{};
    owner.store(null, .release);
}

/// Owner only. Validates against `fork_choice` from the next refresh on.
pub fn attach(fork_choice: *ForkChoice, value: napi.Value, max_skip_slots: ?u64) !void {
    const ref = try js.env().createReference(value, 1);
    errdefer ref.delete() catch {};

    try detach();
    attached = .{ .fork_choice = fork_choice, .ref = ref, .max_skip_slots = max_skip_slots };
}

/// Owner only. Drops the fork choice and the snapshot; the host validates until the next attach.
pub fn detach() !void {
    try publisher.clear(js.io());
    published_tree = null;
    if (attached) |a| try a.ref.delete();
    attached = null;
}

/// Publishes a snapshot when the block tree or the kept shufflings changed since the last one.
/// Does nothing off the owner environment, or while the store is inside a provider call. A
/// failed build drops the snapshot until the tree or the kept shufflings change, and the host
/// validates meanwhile. Building reads only native memory: it calls into no JavaScript.
pub fn refresh() void {
    if (owner.load(.acquire) != js.env().env) return;
    const a = attached orelse return;
    const inner = a.fork_choice.inner;
    if (inner.in_provider) return;
    const store = &inner.store;
    if (published_tree == store.tree_version) return;
    published_tree = store.tree_version;
    publishSnapshot(store, inner.config_rc, a.max_skip_slots) catch {
        publisher.clear(js.io()) catch {
            published_tree = null;
        };
    };
}

fn publishSnapshot(store: *const Store, config_rc: *OwnedConfigRc, max_skip_slots: ?u64) !void {
    var projection = try Projection.fromStore(alloc, store);
    errdefer projection.deinit();

    const snapshot = try alloc.create(Snapshot);
    errdefer alloc.destroy(snapshot);

    snapshot.* = .{ .projection = projection, .config_rc = config_rc.ref(), .max_skip_slots = max_skip_slots };
    // Gossip votes target the previous epoch at the earliest.
    shufflings.prune(store.currentEpoch() -| 1);
    for (shufflings.items()) |entry| snapshot.add(entry.epoch, entry.decision_root, entry.rc);

    publisher.publish(js.io(), snapshot) catch |err| {
        for (snapshot.shuffling_rcs[0..snapshot.shuffling_count]) |rc| rc.unref();
        snapshot.config_rc.unref();
        return err;
    };
}

/// Owner only. Keeps references to the three shufflings of `view` for later snapshots.
pub fn cacheShufflings(view: *BeaconStateView) !void {
    if (view.release_requested) return error.InvalidState;
    const cached = view.cached_state orelse return error.InvalidState;
    const epoch_cache = cached.epoch_cache;
    var added = shufflings.add(epoch_cache.epoch, epoch_cache.current_decision_root, epoch_cache.current_shuffling);
    if (shufflings.add(epoch_cache.epoch + 1, epoch_cache.next_decision_root, epoch_cache.next_shuffling)) added = true;
    if (epoch_cache.epoch > 0 and shufflings.add(epoch_cache.epoch - 1, epoch_cache.previous_decision_root, epoch_cache.previous_shuffling)) added = true;
    if (added) published_tree = null;
}

/// Owner only.
pub fn hasShuffling(epoch: u64, decision_root: *const [32]u8) bool {
    return shufflings.contains(epoch, decision_root);
}

/// The attached store, on the owner environment outside a provider call.
pub fn ownerStore() ?*const Store {
    if (owner.load(.acquire) != js.env().env) return null;
    const a = attached orelse return null;
    if (a.fork_choice.inner.in_provider) return null;
    return &a.fork_choice.inner.store;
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

/// Validates one batch against the latest snapshot. Without a snapshot, pubkeys, the BLS pool or,
/// for `check_seen`, seen attesters, the whole batch is undecidable. `check_seen` runs the seen
/// attester check here instead of the host.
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
    const undecidable = attestation.MessageResult{ .code = .undecidable };
    const pool = blst.state.thread_pool orelse return @memset(results, undecidable);
    if (!pubkeys.state.initialized) return @memset(results, undecidable);
    const attesters: ?*SeenAttesters = if (check_seen) seen.load(.acquire) orelse return @memset(results, undecidable) else null;
    const entry = publisher.acquire(js.io()) orelse return @memset(results, undecidable);
    defer gossip_validation.Publisher(Snapshot).release(entry);

    const ctx = entry.value.context();
    attestation.validateBatch(&ctx, pool, &pubkeys.state.cache, js.io(), subnets, forks, skip_signature, attesters, window, messages, results, batch) catch
        return @memset(results, undecidable);
}

/// Before handing verdicts to the host: revokes acceptances the store moved past since the
/// snapshot a worker read, see `attestation.revokeStale`. The owner rechecks against the store
/// itself; another environment against the last published snapshot.
pub fn recheck(first_message: []const u8, results: []attestation.MessageResult) void {
    refresh();
    const entry = publisher.acquire(js.io()) orelse {
        for (results) |*result| {
            if (result.code == .valid) result.* = .{ .code = .undecidable };
        }
        return;
    };
    defer gossip_validation.Publisher(Snapshot).release(entry);
    attestation.revokeStale(&entry.value.projection, first_message, results);
}

/// Worker thread: validates a batch claimed from a gossip queue, seen attesters included.
pub fn validateQueued(slot: *WorkerPool.Slot) void {
    const n = slot.count;
    slot.batch = .{};
    // The host marks messages of forks before electra, which native validation does not serve,
    // with no subnet. None of the batch is validated, so no attester of it is marked seen here.
    for (slot.subnets[0..n]) |subnet| {
        if (subnet >= subnet_count) return @memset(slot.results[0..n], .{ .code = .undecidable });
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
