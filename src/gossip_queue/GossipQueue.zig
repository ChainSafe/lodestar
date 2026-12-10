//! Each cell holds one gossip receipt. Admission moves a free cell to queued, or to
//! needs_check if it has a dependency. The chain claims it as checking, then queues it
//! for validation or parks it in waiting. A root notification sends it back to needs_check.
//! Delivery claims a queued cell as copying while the binding takes its buffers. The
//! delivered cell holds its execution reservation until completion. Reuse increments
//! its generation so an old token cannot settle a later receipt.

const std = @import("std");
pub const ForkSeq = @import("config").ForkSeq;

pub const Peer = [128]u8;
pub const policy = @import("limits.zig");
const lists = @import("index_list.zig");
const SourceUsage = struct {
    items: [policy.kind_count]usize = @splat(0),
    bytes: [policy.kind_count]usize = @splat(0),
    waiting: [policy.kind_count]u16 = @splat(0),
    total: usize = 0,
    drop_before: u64 = 0,
    fatal: bool = false,
};
const Groups = @import("groups.zig").Groups;
const Dependencies = @import("dependencies.zig").Dependencies;
const none = lists.none;
const StateList = lists.LinkedList(MessageCell, .state_link);
const state_count = @typeInfo(State).@"enum".field_names.len;
const metadata_mod = @import("metadata.zig");
pub const AttestationDataBytes = metadata_mod.AttestationDataBytes;
pub const Kind = policy.Kind;
const assert = std.debug.assert;
pub const batch_max = 64;
pub const dependency_search_slots = policy.dependency_search_slots;
pub const batch_bytes = 16 * 1024 * 1024;
pub const payload_max = 16 * 1024 * 1024;
comptime {
    assert(payload_max <= batch_bytes);
}

cells: []MessageCell,
allocator: std.mem.Allocator,
occupied: usize = 0,
ages: [policy.kind_count]lists.LinkedList(MessageCell, .age_link) = @splat(.{}),
order: u64 = 0,
queues: [policy.kind_count][state_count]StateList = @splat(@splat(.{})),
ready: [policy.kind_count]lists.LinkedList(MessageCell, .ready_link) = @splat(.{}),
expiry: lists.LinkedList(MessageCell, .expiry_link) = .{},
groups: Groups,
dependencies: Dependencies,

limits: policy.Limits,
execution: policy.Limits,
slot: u64 = 0,
last_now: u64 = 0,
prune_cursor: u32 = none,
prune_until: u64 = 0,
drop_before: u64 = 0,
closed: bool = false,
drops: [policy.kind_count]std.EnumArray(DropReason, u64) = @splat(.initFill(0)),
wait_stats: [policy.kind_count]std.EnumArray(WaitFor, WaitStats) = @splat(.initFill(.{})),
used_bytes: [policy.kind_count]usize = @splat(0),
waiting_items: [policy.kind_count]usize = @splat(0),
executing_items: [policy.kind_count]usize = @splat(0),
executing_bytes: [policy.kind_count]usize = @splat(0),

sources: std.AutoHashMapUnmanaged(Peer, SourceUsage) = .empty,
/// The victims `enqueue` selects and retires within one call. Fields rather than locals so
/// ReleaseSafe does not fill them for every admission.
victims: [batch_max]u32 = undefined,

pub const DropReason = enum { capacity, expired, past_slot, future_slot, wait_limit, dependency_window, fatal_peer, cleared, oversized };
pub const WaitFor = enum { block, payload };
pub const WaitStats = struct {
    current: usize = 0,
    entered: u64 = 0,
    resolved: u64 = 0,
    limited: u64 = 0,
    expired: u64 = 0,
    resolve_ms: u64 = 0,
    expire_ms: u64 = 0,
};
pub const Decision = enum(u8) { ready, await_block, await_payload, fatal_peer };
pub const Token = struct { index: u16, generation: u64 };
pub const State = enum { free, needs_check, checking, waiting, queued, copying, delivered };
pub const MessageCell = struct {
    state: State = .free,
    generation: u64 = 0,
    /// Original admission order survives dependency promotion.
    order: u64 = 0,
    peer: Peer = undefined,
    /// Opaque to the queue. Returned to the caller on delivery.
    receipt: []const u8 = &.{},

    fork_digest: [4]u8 = @splat(0),
    /// Fork of the topic the message arrived on.
    fork: ForkSeq = .phase0,
    deadline: u64 = 0,
    admitted_ms: u64 = 0,
    queued_ms: u64 = 0,
    wait_for: ?WaitFor = null,
    /// Snappy-decompressed SSZ encoding of the gossip message.
    ssz_bytes: []const u8 = &.{},
    /// Attestation subnet of the topic the message arrived on.
    subnet: ?u8 = null,
    kind: Kind = .beacon_block,
    metadata: metadata_mod.Metadata = .{},
    check_notification: u64 = 0,
    state_link: lists.Link = .{},
    ready_link: lists.Link = .{},
    expiry_link: lists.Link = .{},
    group_link: lists.Link = .{},
    root_link: lists.Link = .{},
    group_index: u32 = none,
    root_index: u32 = none,
    deneb: bool = false,
    executing: bool = false,
    execution_bytes: usize = 0,
    source_charge: usize = 0,
    retired: bool = false,
    age_link: lists.Link = .{},

    pub fn replaceable(self: *const MessageCell) bool {
        if (self.executing or self.retired) return false;
        return switch (self.state) {
            .queued, .needs_check, .checking, .waiting => true,
            else => false,
        };
    }
};
pub const Job = struct { start: usize, len: usize };
pub const Batch = struct {
    tokens: [batch_max]Token = undefined,
    len: usize = 0,
    jobs: [batch_max]Job = undefined,
    job_count: usize = 0,
};
const GossipQueue = @This();

pub fn init(allocator: std.mem.Allocator, limits: policy.Limits, seed: u64) !GossipQueue {
    try policy.validate(&limits);
    const capacity = policy.items(&limits);
    const cells = try allocator.alloc(MessageCell, capacity);
    errdefer allocator.free(cells);
    @memset(cells, .{});
    var groups = try Groups.init(allocator, limits[@backingInt(Kind.beacon_attestation)].items);
    errdefer groups.deinit(allocator);
    var dependencies = try Dependencies.init(allocator, capacity);
    errdefer dependencies.deinit(allocator);
    var execution = limits;
    for (&execution) |*limit| limit.items = @max(1, limit.items / 2);
    var self: GossipQueue = .{
        .cells = cells,
        .allocator = allocator,
        .groups = groups,
        .dependencies = dependencies,
        .limits = limits,
        .execution = execution,
    };
    self.groups.index.seed = seed ^ 3;
    self.dependencies.index.seed = seed ^ 4;
    var k: usize = 0;
    var end: usize = limits[0].items;
    for (cells, 0..) |*cell, i| {
        if (i == end) {
            k += 1;
            end += limits[k].items;
        }
        cell.kind = @fromBackingInt(@intCast(k));
        self.queues[k][@backingInt(State.free)].append(cells, @intCast(i));
    }
    return self;
}
/// The owner must exclude concurrent admissions and claims during teardown.
pub fn deinit(self: *GossipQueue) void {
    self.close();
    for (self.cells, 0..) |cell, i| if (cell.state == .copying) {
        self.transition(@intCast(i), .delivered);
        self.retire(self.token(@intCast(i)));
    };
    assert(self.occupied == 0);
    self.allocator.free(self.cells);
    self.groups.deinit(self.allocator);
    self.dependencies.deinit(self.allocator);
    self.sources.deinit(self.allocator);
}
fn queue(self: *GossipQueue, kind: Kind, state: State) *StateList {
    return &self.queues[@backingInt(kind)][@backingInt(state)];
}
fn queueValue(self: *const GossipQueue, kind: Kind, state: State) StateList {
    return self.queues[@backingInt(kind)][@backingInt(state)];
}
fn token(self: *const GossipQueue, index: u32) Token {
    return .{ .index = @intCast(index), .generation = self.cells[index].generation };
}
pub fn get(self: *GossipQueue, handle: Token) ?*MessageCell {
    if (handle.index >= self.cells.len) return null;
    const cell = &self.cells[handle.index];
    return if (cell.state != .free and cell.generation == handle.generation) cell else null;
}
fn indexOf(self: *const GossipQueue, cell: *const MessageCell) u32 {
    return @intCast((@intFromPtr(cell) - @intFromPtr(self.cells.ptr)) / @sizeOf(MessageCell));
}
pub const GossipMessage = struct {
    /// libp2p peer id of the propagation source, zero-padded.
    peer: Peer,
    kind: Kind,
    fork: ForkSeq,
    fork_digest: [4]u8,
    /// Opaque to the queue. Returned to the caller on delivery.
    receipt: []const u8,
    /// Snappy-decompressed SSZ encoding of the gossip message.
    ssz_bytes: []const u8,
    /// A verdict at or after this time is dropped. Never earlier than a prior message's deadline.
    deadline_ms: u64,
    /// Attestation subnet of the topic, for native validation of `beacon_attestation`.
    subnet: ?u8 = null,
};
pub const ClockSnapshot = struct {
    now_ms: u64,
    current_slot: u64,
    current_slot_with_gossip_disparity: u64,
};

fn reject(self: *GossipQueue, kind: Kind, reason: DropReason) bool {
    self.drops[@backingInt(kind)].getPtr(reason).* +|= 1;
    return false;
}

fn slotRejection(metadata: *const metadata_mod.Metadata, kind: Kind, deneb: bool, slot: u64) ?DropReason {
    if (metadata_mod.eligible(metadata, kind, deneb, slot)) return null;
    return if (metadata.slot.? > slot) .future_slot else .past_slot;
}

/// The adapter supplies serialized ingress time and a common validation timeout.
pub fn enqueue(self: *GossipQueue, message: GossipMessage, clock: ClockSnapshot) !bool {
    const kind = message.kind;
    const k = @backingInt(kind);
    if (self.closed) return false;
    if (clock.now_ms >= message.deadline_ms) return self.reject(kind, .expired);
    if (message.ssz_bytes.len > payload_max or message.receipt.len > policy.receipt_max) return self.reject(kind, .oversized);
    const cost = message.ssz_bytes.len + message.receipt.len;
    if (self.expiry.tail_index != none and self.cells[self.expiry.tail_index].deadline > message.deadline_ms) return error.UnorderedDeadline;
    const limit = self.limits[k];
    if (self.sources.getPtr(message.peer)) |source| {
        if (source.fatal) return self.reject(kind, .fatal_peer);
        if (source.items[k] >= policy.sourceItems(kind, limit) or cost > @max(limit.bytes / 2, payload_max + policy.receipt_max) -| source.bytes[k])
            return self.reject(kind, .capacity);
    } else if (self.sources.count() >= 2 * self.cells.len) {
        // At most one additional table of source records can survive their last receipt during a ban.
        return self.reject(kind, .capacity);
    }
    const metadata = metadata_mod.extract(kind, message.fork, message.ssz_bytes);
    const deneb = message.fork.gte(.deneb);
    if (metadata.slot) |slot| {
        if (slot > clock.current_slot_with_gossip_disparity +| @intFromBool(kind == .execution_payload_bid)) return self.reject(kind, .future_slot);
    }
    if (slotRejection(&metadata, kind, deneb, clock.current_slot)) |reason| return self.reject(kind, reason);
    const order = try std.math.add(u64, self.order, 1);
    var free = self.queueValue(kind, .free).len;
    var used = self.used_bytes[k];
    var victims: usize = 0;
    var index = self.ages[k].head_index;
    var visited: usize = 0;
    while (free == 0 or cost > limit.bytes -| used) {
        if (!policy.newestFirst(kind) or index == none or visited == batch_max) {
            return self.reject(kind, .capacity);
        }
        visited += 1;
        const cell = &self.cells[index];
        if (cell.replaceable()) {
            self.victims[victims] = index;
            victims += 1;
            free += @intFromBool(cell.generation < std.math.maxInt(u48));
            used -= cell.ssz_bytes.len + cell.receipt.len;
        }
        index = cell.age_link.next_index;
    }
    const ssz_bytes = try self.allocator.dupe(u8, message.ssz_bytes);
    errdefer self.allocator.free(ssz_bytes);
    const receipt = try self.allocator.dupe(u8, message.receipt);
    errdefer self.allocator.free(receipt);
    try self.sources.ensureUnusedCapacity(self.allocator, 1);
    for (self.victims[0..victims]) |victim| self.retire(self.token(victim));
    self.drops[k].getPtr(.capacity).* +|= victims;
    index = self.queueValue(kind, .free).head_index;
    const cell = &self.cells[index];
    cell.* = .{
        .generation = cell.generation + 1,
        .state_link = cell.state_link,
        .order = order,
        .kind = kind,
        .ssz_bytes = ssz_bytes,
        .receipt = receipt,
        .metadata = metadata,
        .fork_digest = message.fork_digest,
        .fork = message.fork,
        .deneb = deneb,
        .peer = message.peer,
        .deadline = message.deadline_ms,
        .admitted_ms = clock.now_ms,
        .source_charge = cost,
        .subnet = message.subnet,
    };
    const row = self.sources.getOrPutAssumeCapacity(message.peer);
    if (!row.found_existing) row.value_ptr.* = .{};
    row.value_ptr.items[k] += 1;
    row.value_ptr.bytes[k] += cost;
    row.value_ptr.total += 1;
    self.ages[k].append(self.cells, index);
    self.used_bytes[k] += cost;
    self.occupied += 1;
    self.order = order;
    self.expiry.append(self.cells, index);
    self.transition(index, if (metadata.root != null) .needs_check else .queued);
    return true;
}
fn transition(self: *GossipQueue, index: u32, state: State) void {
    const cell = &self.cells[index];
    const previous = cell.state;
    const k = @backingInt(cell.kind);
    if (previous == .queued) {
        if (cell.group_index != none) self.groups.leave(self.cells, index, self.last_now) else self.ready[k].remove(self.cells, index);
    }
    if (previous == .waiting) {
        self.dependencies.leave(self.cells, index);
        self.wait_stats[k].getPtr(cell.wait_for.?).current -= 1;
        self.waiting_items[k] -= 1;
        self.sources.getPtr(cell.peer).?.waiting[k] -= 1;
    }
    self.queue(cell.kind, previous).remove(self.cells, index);
    cell.state = state;
    self.queue(cell.kind, state).append(self.cells, index);
    if (state == .queued) {
        cell.queued_ms = @max(self.last_now, cell.admitted_ms);
        if (cell.kind == .beacon_attestation and cell.metadata.group != null) self.groups.join(self.cells, index, self.last_now) else self.ready[k].append(self.cells, index);
    }
    if (state == .waiting) {
        self.dependencies.join(self.cells, index);
        self.wait_stats[k].getPtr(cell.wait_for.?).current += 1;
        self.waiting_items[k] += 1;
        self.sources.getPtr(cell.peer).?.waiting[k] += 1;
    }
}
fn releasePayload(self: *GossipQueue, cell: *MessageCell) void {
    self.used_bytes[@backingInt(cell.kind)] -= cell.ssz_bytes.len;
    self.allocator.free(cell.ssz_bytes);
    cell.ssz_bytes = &.{};
}
fn releaseExecution(self: *GossipQueue, cell: *MessageCell) void {
    if (!cell.executing) return;
    const k = @backingInt(cell.kind);
    self.executing_items[k] -= 1;
    self.executing_bytes[k] -= cell.execution_bytes;
    cell.executing = false;
}
pub fn retire(self: *GossipQueue, handle: Token) void {
    const cell = self.get(handle).?;
    assert(cell.state != .copying);
    if (cell.expiry_link.linked) self.unlinkExpiry(handle.index);
    self.releasePayload(cell);
    self.releaseExecution(cell);
    self.transition(handle.index, .free);
    self.ages[@backingInt(cell.kind)].remove(self.cells, handle.index);
    const k = @backingInt(cell.kind);
    self.used_bytes[k] -= cell.receipt.len;
    self.allocator.free(cell.receipt);
    const usage = self.sources.getPtr(cell.peer).?;
    usage.items[k] -= 1;
    usage.bytes[k] -= cell.source_charge;
    usage.total -= 1;
    if (usage.total == 0 and !usage.fatal) {
        const removed = self.sources.remove(cell.peer);
        assert(removed);
    }
    const state = cell.state;
    const generation = cell.generation;
    const kind = cell.kind;
    const link = cell.state_link;
    cell.* = .{ .state = state, .generation = generation, .kind = kind, .state_link = link };
    self.freed(handle.index);
    self.occupied -= 1;
}
/// A cell whose last generation is spent leaves the free list for good.
fn freed(self: *GossipQueue, index: u32) void {
    const cell = &self.cells[index];
    if (cell.generation == std.math.maxInt(u48)) self.queue(cell.kind, .free).remove(self.cells, index);
}
/// Work an exchange can take now: dependency checks, and executable urgent and ordinary jobs.
/// With native attestation validation, `attestations` reports those apart from `ordinary`.
pub const Work = struct { checks: bool = false, urgent: bool = false, ordinary: bool = false, attestations: bool = false };
/// O(kinds).
pub fn readiness(self: *const GossipQueue, lane: Lane) Work {
    var result: Work = .{};
    if (self.closed) return result;
    for (policy.priority) |kind| {
        if (self.queueValue(kind, .needs_check).len > 0) result.checks = true;
        const index = self.nextKind(kind);
        if (index == none or !self.executable(&self.cells[index])) continue;
        if (lane == .except_attestations and kind == .beacon_attestation) {
            result.attestations = true;
        } else if (policy.urgent(kind)) result.urgent = true else result.ordinary = true;
    }
    return result;
}
fn unlinkExpiry(self: *GossipQueue, index: u32) void {
    if (self.prune_cursor == index) self.prune_cursor = self.cells[index].expiry_link.next_index;
    self.expiry.remove(self.cells, index);
}
fn schedulePrune(self: *GossipQueue) void {
    self.prune_cursor = self.expiry.head_index;
    self.prune_until = self.order;
}
pub fn expire(self: *GossipQueue, now: u64) void {
    self.last_now = @max(self.last_now, now);
    var bytes: usize = 0;
    for (0..batch_max) |_| {
        const index = self.expiry.head_index;
        if (index == none or self.cells[index].deadline > now) break;
        const cell = &self.cells[index];
        const cost = if (cell.state == .copying or cell.state == .delivered) 0 else cell.ssz_bytes.len;
        if (bytes > 0 and cost > batch_bytes -| bytes) break;
        bytes += cost;
        self.unlinkExpiry(index);
        self.recordDrop(cell, .expired);
        cell.retired = true;
        if (cell.state != .copying and cell.state != .delivered) self.retire(self.token(index));
    }
}
pub fn maintain(self: *GossipQueue, now: u64, slot: u64) void {
    if (self.closed) return;
    self.expire(now);
    self.groups.advance(now, batch_max);
    if (self.slot != slot) {
        self.slot = slot;
        self.schedulePrune();
    }
    for (0..batch_max) |_| {
        const index = self.dependencies.next() orelse break;
        self.transition(index, .needs_check);
    }
    for (0..batch_max) |_| {
        const index = self.prune_cursor;
        if (index == none) break;
        const cell = &self.cells[index];
        if (cell.order > self.prune_until) {
            self.prune_cursor = none;
            break;
        }
        self.prune_cursor = cell.expiry_link.next_index;
        if (cell.replaceable()) _ = self.discardIfStale(cell, now);
    }
}
fn searchable(self: *const GossipQueue, cell: *const MessageCell) bool {
    const slot = cell.metadata.slot.?;
    return slot >= self.slot -| dependency_search_slots.past and slot <= self.slot +| dependency_search_slots.future;
}
fn staleReason(self: *const GossipQueue, cell: *const MessageCell, now: u64) ?DropReason {
    if (now >= cell.deadline) return .expired;
    if (cell.order <= self.drop_before) return .cleared;
    if (self.peerDropped(cell)) return .fatal_peer;
    if (cell.state == .waiting and !self.searchable(cell)) return .dependency_window;
    return slotRejection(&cell.metadata, cell.kind, cell.deneb, self.slot);
}
fn discardIfStale(self: *GossipQueue, cell: *MessageCell, now: u64) bool {
    const reason = self.staleReason(cell, now) orelse return false;
    self.discard(cell, reason);
    return true;
}
fn discard(self: *GossipQueue, cell: *MessageCell, reason: DropReason) void {
    self.recordDrop(cell, reason);
    self.cancel(cell);
}
fn recordDrop(self: *GossipQueue, cell: *const MessageCell, reason: DropReason) void {
    _ = self.reject(cell.kind, reason);
    if (cell.wait_for) |target| {
        const stats = self.wait_stats[@backingInt(cell.kind)].getPtr(target);
        switch (reason) {
            .wait_limit => stats.limited +|= 1,
            .expired, .past_slot, .future_slot, .dependency_window => {
                stats.expired +|= 1;
                stats.expire_ms = self.last_now -| cell.admitted_ms;
            },
            else => {},
        }
    }
}

pub fn close(self: *GossipQueue) void {
    self.closed = true;
    for (self.cells, 0..) |*cell, i| {
        if (cell.state == .free) continue;
        cell.retired = true;
        if (cell.state != .copying) self.retire(self.token(@intCast(i)));
    }
}
/// Which kinds a claim may take. Native attestation validation claims `attestations` while the
/// host claims everything else.
pub const Lane = enum { all, except_attestations, attestations };
/// One claim's bounds; `ordinary` admits ordinary kinds besides the urgent ones.
pub const Claim = struct {
    items: usize = batch_max,
    bytes: usize = batch_bytes,
    ordinary: bool = true,
    lane: Lane = .all,
    jobs: usize = batch_max,
};
/// Whether the kind's execution limits admit `cell`.
fn executable(self: *const GossipQueue, cell: *const MessageCell) bool {
    const execution = &self.execution;
    const k = @backingInt(cell.kind);
    // A single item may exceed its lane share. It then runs alone, within the per-message limit.
    return self.executing_items[k] < execution[k].items and (self.executing_items[k] == 0 or cell.ssz_bytes.len <= execution[k].bytes -| self.executing_bytes[k]);
}
fn nextKind(self: *const GossipQueue, kind: Kind) u32 {
    const ready = self.ready[@backingInt(kind)];
    const index = if (policy.newestFirst(kind)) ready.tail_index else ready.head_index;
    if (kind != .beacon_attestation or self.groups.ready.tail_index == none) return index;
    const group = self.groups.rows[self.groups.ready.tail_index].members.tail_index;
    return if (index == none or self.cells[group].order > self.cells[index].order) group else index;
}
pub fn claim(self: *GossipQueue, now: u64) Batch {
    return self.claimDemand(now, .{});
}
pub fn claimDemand(self: *GossipQueue, now: u64, demand: Claim) Batch {
    var batch: Batch = .{};
    if (self.closed) return batch;
    var size: usize = 0;
    var work: usize = 0;
    for (policy.priority) |kind| {
        if (!demand.ordinary and !policy.urgent(kind)) continue;
        switch (demand.lane) {
            .all => {},
            .except_attestations => if (kind == .beacon_attestation) continue,
            .attestations => if (kind != .beacon_attestation) continue,
        }
        for (0..batch_max) |_| {
            if (batch.len >= @min(batch_max, demand.items) or work == batch_max or batch.job_count == demand.jobs) return batch;
            const index = self.nextKind(kind);
            if (index == none) break;
            const cell = &self.cells[index];
            if (self.discardIfStale(cell, now)) {
                work += 1;
                continue;
            }
            if (!self.executable(cell)) break;
            const group = cell.group_index;
            const start = batch.len;
            const group_count = if (group == none) 1 else self.groups.rows[group].members.len;
            for (0..@min(batch_max - work, group_count)) |_| {
                if (batch.len >= @min(batch_max, demand.items)) break;
                const member = if (group == none) index else self.groups.rows[group].members.tail_index;
                if (self.discardIfStale(&self.cells[member], now)) {
                    work += 1;
                    continue;
                }
                if (!self.executable(&self.cells[member])) break;
                if (!self.append(&batch, member, &size, demand.bytes)) break;
                work += 1;
            }
            if (batch.len == start) break;
            batch.jobs[batch.job_count] = .{ .start = start, .len = batch.len - start };
            batch.job_count += 1;
        }
    }
    return batch;
}
fn append(self: *GossipQueue, batch: *Batch, index: u32, size: *usize, limit: usize) bool {
    const cell = &self.cells[index];
    assert(cell.ssz_bytes.len <= batch_bytes);
    // An empty batch takes its first item whatever the host's byte cap, so no item blocks its lane.
    if (batch.len > 0 and cell.ssz_bytes.len > @min(batch_bytes, limit) -| size.*) return false;
    size.* += cell.ssz_bytes.len;
    self.transition(index, .copying);
    cell.executing = true;
    cell.execution_bytes = cell.ssz_bytes.len;
    self.executing_items[@backingInt(cell.kind)] += 1;
    self.executing_bytes[@backingInt(cell.kind)] += cell.ssz_bytes.len;
    batch.tokens[batch.len] = self.token(index);
    batch.len += 1;
    return true;
}
pub fn claimChecks(self: *GossipQueue, now: u64, limit: usize) Batch {
    var batch: Batch = .{};
    if (self.closed) return batch;
    var work: usize = 0;
    for (policy.priority) |kind| {
        for (0..batch_max) |_| {
            if (work == @min(batch_max, limit)) return batch;
            const index = self.queueValue(kind, .needs_check).head_index;
            if (index == none) break;
            work += 1;
            const cell = &self.cells[index];
            if (self.discardIfStale(cell, now)) continue;
            self.transition(index, .checking);
            cell.check_notification = self.dependencies.notification;
            batch.tokens[batch.len] = self.token(index);
            batch.len += 1;
        }
    }
    return batch;
}
pub fn classify(self: *GossipQueue, handle: Token, decision: Decision) bool {
    const cell = self.get(handle) orelse return false;
    if (cell.state != .checking or cell.retired) return false;
    if (self.discardIfStale(cell, self.last_now)) return true;
    if (decision == .fatal_peer) {
        self.discard(cell, .fatal_peer);
        return true;
    }
    if (decision != .ready and (cell.check_notification != self.dependencies.notification or self.dependencies.notification == std.math.maxInt(u64))) {
        self.transition(handle.index, .needs_check);
        return true;
    }
    const k = @backingInt(cell.kind);
    const target: ?WaitFor = switch (decision) {
        .ready => null,
        .await_block => .block,
        .await_payload => .payload,
        .fatal_peer => unreachable,
    };
    const changed = cell.wait_for != target;
    if (changed) {
        if (cell.wait_for) |previous| {
            const stats = self.wait_stats[k].getPtr(previous);
            stats.resolved +|= 1;
            stats.resolve_ms = self.last_now -| cell.admitted_ms;
        }
        cell.wait_for = target;
    }
    if (target) |wait_for| {
        const peer_full = self.sources.getPtr(cell.peer).?.waiting[k] >= @max(1, self.limits[k].items / 4);
        if (!self.searchable(cell)) {
            self.discard(cell, .dependency_window);
        } else if (peer_full or self.waiting_items[k] >= self.limits[k].items / 2) {
            self.discard(cell, .wait_limit);
        } else {
            if (changed) self.wait_stats[k].getPtr(wait_for).entered +|= 1;
            self.transition(handle.index, .waiting);
        }
    } else self.transition(handle.index, .queued);
    return true;
}
pub fn notifyBlock(self: *GossipQueue, root: [32]u8) void {
    self.dependencies.notify(&root);
}
pub fn cancel(self: *GossipQueue, cell: *MessageCell) void {
    assert(!cell.executing);
    self.retire(self.token(self.indexOf(cell)));
}
pub fn queuedForDelivery(self: *const GossipQueue, cell: *const MessageCell) bool {
    return cell.state == .queued and self.staleReason(cell, self.last_now) == null;
}
pub fn dropQueued(self: *GossipQueue) void {
    self.drop_before = self.order;
    self.schedulePrune();
}
/// The owner marks a peer while its validation claim is outstanding and lifts the ban on slot expiry.
pub fn setPeerFatal(self: *GossipQueue, peer: Peer, fatal: bool) void {
    const source = self.sources.getPtr(peer) orelse return;
    if (source.fatal == fatal) return;
    source.fatal = fatal;
    if (fatal) {
        source.drop_before = self.order;
        self.schedulePrune();
    } else if (source.total == 0) {
        const removed = self.sources.remove(peer);
        assert(removed);
    }
}
fn peerDropped(self: *const GossipQueue, cell: *const MessageCell) bool {
    return cell.order <= self.sources.getPtr(cell.peer).?.drop_before;
}
/// Transfers the claimed buffers to the caller while execution remains charged until completion.
pub fn take(self: *GossipQueue, handle: Token) struct { ssz_bytes: []const u8, receipt: []const u8 } {
    const cell = self.get(handle).?;
    assert(cell.state == .copying);
    const ssz_bytes = cell.ssz_bytes;
    const receipt = cell.receipt;
    self.used_bytes[@backingInt(cell.kind)] -= ssz_bytes.len + receipt.len;
    cell.ssz_bytes = &.{};
    cell.receipt = &.{};
    return .{ .ssz_bytes = ssz_bytes, .receipt = receipt };
}
pub fn finish(self: *GossipQueue, batch: *const Batch) void {
    for (batch.tokens[0..batch.len]) |handle| {
        const cell = self.get(handle).?;
        assert(cell.state == .copying);
        self.transition(handle.index, .delivered);
        self.releasePayload(cell);
        if (self.closed) self.retire(handle);
    }
}
/// Release the execution reservation once. Only a live claim may send its libp2p verdict.
pub fn complete(self: *GossipQueue, handle: Token, now: u64, skipped: bool) bool {
    const cell = self.get(handle) orelse return false;
    if (cell.state != .delivered) return false;
    const reason: ?DropReason = if (now >= cell.deadline) .expired else if (skipped and self.peerDropped(cell)) .fatal_peer else null;
    if (!cell.retired) if (reason) |r| {
        _ = self.reject(cell.kind, r);
    };
    const live = !cell.retired and reason == null and !skipped;
    self.retire(handle);
    return live;
}
/// Work carried over to the next bounded maintenance turn.
pub fn pending(self: *const GossipQueue) bool {
    return !self.closed and (self.prune_cursor != none or self.dependencies.promoting.len > 0);
}
/// Earliest attestation group or expiry deadline. O(1).
pub fn deadline(self: *const GossipQueue) ?u64 {
    var result = self.groups.deadline();
    if (self.expiry.head_index != none) {
        const expiry = self.cells[self.expiry.head_index].deadline;
        result = @min(result orelse expiry, expiry);
    }
    return result;
}

test {
    _ = metadata_mod;
    _ = @import("gossip_queue_test.zig");
}
