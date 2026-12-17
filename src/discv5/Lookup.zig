//! A Lookup is one iterative FINDNODE walk toward a target. It holds only candidates and call
//! handles, while deadlines and response accumulation stay in `ActiveCalls`.

const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const Engine = @import("Engine.zig");
const enr = @import("identity/enr.zig");
const RoutingTable = @import("RoutingTable.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");

pub const result_max: usize = RoutingTable.bucket_size;
pub const parallelism: usize = 3;
const request_distance_count: usize = 3;
pub const candidate_capacity: usize = RoutingTable.table_capacity;
pub const discovered_port_min: u16 = 1_025;

local_id: types.NodeId,
target: types.NodeId,
candidates: *Candidates,
candidate_count: u16,
waiting_count: u8,
queries_started: u16,
capacity_drops: u32,
finish_reason: ?FinishReason,
filter: ?Filter = null,
ip_mode: types.Mode,
query_limit: u16 = candidate_capacity,

pub const FinishReason = enum {
    converged,
    exhausted,
    budget_exhausted,
    cancelled,
};

pub const Statistics = struct {
    queries_started: u16,
    /// Saturating count of admissible records dropped at capacity, including repeated drops.
    capacity_drops: u32,
};

pub const Result = struct {
    target: types.NodeId,
    reason: FinishReason,
    queries_started: u16,
    candidate_count: u16,
    succeeded_count: u16,
    capacity_drops: u32,
};

const State = union(enum) {
    unqueried,
    waiting: ActiveCalls.Handle,
    succeeded,
    failed,
};

pub const Candidate = struct {
    peer: types.Endpoint,
    record: enr.Record,
    state: State,
};

/// The caller keeps context at a stable address until the lookup is cancelled or finished.
pub const Filter = struct {
    context: *const anyopaque,
    matches: *const fn (*const anyopaque, *const enr.Record) bool,
};

pub const Candidates = [candidate_capacity]Candidate;

const Lookup = @This();

/// Inits a `Lookup`.
///
/// Assumptions:
/// 1. Each node in `seeds` have a unique node ID,
/// 2. This node is not included as one of the `seeds`,
/// 3. Each seed's node ID must equal its ENR's node ID.
pub fn init(
    self: *Lookup,
    candidates: *Candidates,
    local_id: types.NodeId,
    target: types.NodeId,
    seeds: []const RoutingTable.Node,
    ip_mode: types.Mode,
) void {
    std.debug.assert(seeds.len <= result_max);
    self.* = .{
        .local_id = local_id,
        .ip_mode = ip_mode,
        .target = target,
        .candidates = candidates,
        .candidate_count = 0,
        .waiting_count = 0,
        .queries_started = 0,
        .capacity_drops = 0,
        .finish_reason = null,
    };
    for (seeds) |*seed| self.addSeed(seed);
}

pub fn candidateCount(self: *const Lookup) usize {
    return self.candidate_count;
}

pub fn waitingCount(self: *const Lookup) usize {
    std.debug.assert(self.waiting_count <= parallelism);
    return self.waiting_count;
}

pub fn isFinished(self: *const Lookup) bool {
    return self.finish_reason != null;
}

pub fn finishReason(self: *const Lookup) ?FinishReason {
    return self.finish_reason;
}

pub fn statistics(self: *const Lookup) Statistics {
    return .{ .queries_started = self.queries_started, .capacity_drops = self.capacity_drops };
}

pub fn result(self: *const Lookup) Result {
    var succeeded: u16 = 0;
    for (self.activeCandidates()) |*candidate| {
        succeeded += @intFromBool(candidate.state == .succeeded);
    }
    return .{
        .target = self.target,
        .reason = self.finish_reason.?,
        .queries_started = self.queries_started,
        .candidate_count = self.candidate_count,
        .succeeded_count = succeeded,
        .capacity_drops = self.capacity_drops,
    };
}

pub fn needsPoll(self: *const Lookup, calls: *const ActiveCalls) bool {
    if (self.isFinished() or self.waiting_count == parallelism) return false;
    if (self.queries_started >= self.query_limit) return self.waiting_count == 0;
    if (self.nextCandidateIndex(calls) != null) return !calls.isFull();
    return self.waiting_count == 0 and self.nextCandidateIndex(null) == null;
}

/// Starts at most one call to the closest eligible unqueried candidate, preferring one the
/// filter matches. Busy peers remain candidates for a later call, so a temporarily blocked
/// lookup does not finish.
pub fn startNext(
    self: *Lookup,
    core: *Engine,
    out: *[constants.packet_size_max]u8,
    request_id: message.RequestId,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    if (self.isFinished() or self.waiting_count == parallelism) return null;
    std.debug.assert(self.query_limit > 0 and self.query_limit <= candidate_capacity);
    if (self.queries_started >= self.query_limit) {
        if (self.waiting_count == 0) self.finish_reason = .budget_exhausted;
        return null;
    }
    const index = self.nextCandidateIndex(&core.calls) orelse {
        if (self.waiting_count == 0 and self.nextCandidateIndex(null) == null) {
            self.finish_reason = if (self.capacity_drops > 0)
                .budget_exhausted
            else if (self.successBoundary() != null)
                .converged
            else
                .exhausted;
        }
        return null;
    };
    const candidate = &self.candidates[index];
    std.debug.assert(self.ip_mode.supports(candidate.peer.address));
    const distances = requestDistances(&self.target, &candidate.peer.node_id);
    const request = message.Message{ .find_node = .{
        .request_id = request_id,
        .distances = &distances,
    } };
    const started = core.startCallFrom(
        .lookup,
        candidate.peer,
        &candidate.record,
        &request,
        now_ms,
        out,
    ) catch |err| switch (err) {
        error.TableFull => return null,
        else => return err,
    };
    candidate.state = .{ .waiting = started.handle };
    self.waiting_count += 1;
    self.queries_started += 1;
    return .{
        .handle = started.handle,
        .peer = candidate.peer,
        .source = .lookup,
        .packet_length = started.packet_length,
    };
}

/// Adds discovered records as candidates and marks the candidate succeeded on the terminal fragment.
pub fn onResponse(
    self: *Lookup,
    handle: ActiveCalls.Handle,
    source: types.Address,
    node_records: []const enr.Record,
    terminal: bool,
) void {
    const index = self.waitingIndex(handle).?;
    for (node_records) |*record| self.addDiscovered(record, source);
    if (!terminal) return;

    self.candidates[index].state = .succeeded;
    self.waiting_count -= 1;
}

pub fn onFailure(
    self: *Lookup,
    handle: ActiveCalls.Handle,
) bool {
    const index = self.waitingIndex(handle) orelse return false;
    self.candidates[index].state = .failed;
    self.waiting_count -= 1;
    return true;
}

pub fn cancel(self: *Lookup, calls: *ActiveCalls) void {
    if (self.isFinished()) return;
    for (self.candidates[0..self.candidate_count]) |*candidate| switch (candidate.state) {
        .waiting => |handle| {
            const cancelled = calls.cancel(handle);
            std.debug.assert(cancelled);
            candidate.state = .failed;
        },
        else => {},
    };
    self.waiting_count = 0;
    self.finish_reason = .cancelled;
}

fn addSeed(self: *Lookup, seed: *const RoutingTable.Node) void {
    std.debug.assert(std.mem.eql(u8, &seed.peer.node_id, &seed.record.node_id));
    std.debug.assert(!std.mem.eql(u8, &seed.peer.node_id, &self.local_id));
    std.debug.assert(self.findCandidate(&seed.peer.node_id) == null);
    var peer = seed.peer;
    if (!self.ip_mode.supports(peer.address)) peer.address = seed.record.endpointFor(self.ip_mode) orelse return;
    self.appendCandidate(peer, &seed.record);
}

fn addDiscovered(
    self: *Lookup,
    record: *const enr.Record,
    source: types.Address,
) void {
    if (std.mem.eql(u8, &record.node_id, &self.local_id)) return;
    const address = for (record.endpoints()) |endpoint| {
        const address = endpoint orelse continue;
        if (self.ip_mode.supports(address) and address.port() >= discovered_port_min and source.relayAllowed(address)) break address;
    } else return;
    if (self.findCandidate(&record.node_id)) |index| {
        const candidate = &self.candidates[index];
        if (candidate.state == .unqueried and record.sequence > candidate.record.sequence) {
            candidate.peer.address = address;
            candidate.record = record.*;
        }
        return;
    }
    if (self.candidate_count == candidate_capacity) {
        self.capacity_drops +|= 1;
        return;
    }
    self.appendCandidate(.{ .node_id = record.node_id, .address = address }, record);
}

fn appendCandidate(
    self: *Lookup,
    peer: types.Endpoint,
    record: *const enr.Record,
) void {
    std.debug.assert(self.candidate_count < candidate_capacity);
    self.candidates[self.candidate_count] = .{
        .peer = peer,
        .record = record.*,
        .state = .unqueried,
    };
    self.candidate_count += 1;
}

fn nextCandidateIndex(self: *const Lookup, calls: ?*const ActiveCalls) ?usize {
    const boundary = self.successBoundary();
    var selected: ?usize = null;
    var selected_preferred = false;
    for (self.activeCandidates(), 0..) |*candidate, index| {
        if (candidate.state != .unqueried) continue;
        if (boundary) |node_id| {
            if (!types.xorCloser(&candidate.peer.node_id, &node_id, &self.target))
                continue;
        }
        if (calls) |active| {
            if (active.isPeerBusy(&candidate.peer.node_id)) continue;
        }
        const preferred = self.matches(&candidate.record);
        if (selected) |previous| {
            if (!preferred and selected_preferred) continue;
            if (preferred == selected_preferred and !types.xorCloser(
                &candidate.peer.node_id,
                &self.candidates[previous].peer.node_id,
                &self.target,
            )) continue;
        }
        selected = index;
        selected_preferred = preferred;
    }
    return selected;
}

// Only matching successes count toward convergence for a filtered lookup.
fn successBoundary(self: *const Lookup) ?types.NodeId {
    var closest: [result_max]*const Candidate = undefined;
    var length: usize = 0;
    for (self.activeCandidates()) |*candidate| {
        if (candidate.state != .succeeded or !self.matches(&candidate.record)) continue;
        length = types.insertClosest(
            *const Candidate,
            candidateNodeId,
            &closest,
            length,
            candidate,
            &self.target,
        );
    }
    if (length < result_max) return null;
    return closest[result_max - 1].peer.node_id;
}

fn matches(self: *const Lookup, record: *const enr.Record) bool {
    const filter = self.filter orelse return true;
    return filter.matches(filter.context, record);
}

fn findCandidate(
    self: *const Lookup,
    node_id: *const types.NodeId,
) ?usize {
    for (self.activeCandidates(), 0..) |*candidate, index| {
        if (std.mem.eql(u8, &candidate.peer.node_id, node_id)) return index;
    }
    return null;
}

fn waitingIndex(self: *const Lookup, handle: ActiveCalls.Handle) ?usize {
    for (self.activeCandidates(), 0..) |*candidate, index| switch (candidate.state) {
        .waiting => |stored| if (std.meta.eql(stored, handle)) return index,
        else => {},
    };
    return null;
}

fn activeCandidates(self: *const Lookup) []const Candidate {
    return self.candidates[0..self.candidate_count];
}

/// Returns the target's distance from `destination` together with the nearest distance on
/// either side, so one query covers the bucket and its neighbours.
pub fn requestDistances(
    target: *const types.NodeId,
    destination: *const types.NodeId,
) [request_distance_count]u16 {
    const center: usize = types.logDistance(target, destination);
    var distances: [request_distance_count]u16 = undefined;
    distances[0] = @intCast(center);
    var count: usize = 1;
    for (1..257) |offset| {
        if (count == distances.len) break;
        if (center + offset <= 256) {
            distances[count] = @intCast(center + offset);
            count += 1;
        }
        if (count == distances.len) break;
        if (center > offset) {
            distances[count] = @intCast(center - offset);
            count += 1;
        }
    }
    std.debug.assert(count == distances.len);
    return distances;
}

fn candidateNodeId(candidate: *const *const Candidate) *const types.NodeId {
    return &candidate.*.peer.node_id;
}

comptime {
    std.debug.assert(result_max == 16);
    std.debug.assert(candidate_capacity == 272);
    std.debug.assert(parallelism > 0);
    std.debug.assert(parallelism <= std.math.maxInt(u8));
    std.debug.assert(request_distance_count > 0);
    std.debug.assert(request_distance_count < types.distance_count);
    std.debug.assert(@sizeOf(Candidate) <= 512);
    std.debug.assert(@sizeOf(Lookup) <= 128);
}

test {
    _ = @import("lookup_test.zig");
}
