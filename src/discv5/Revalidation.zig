//! Checks routing table members for liveness on an independent schedule
//! that does not depend on incoming traffic.
//!
//! See: "Table Maintenance In Practice" part of the [spec].
//!
//! We maintain a fast and a slow list, inspired by [geth]'s design:
//!
//! The fast list consists of 'nodes we are not sure about'. These can be nodes
//! that are new, changed their address or missed their last check.
//!
//! The slow list consists of nodes that answered their last check. We trust
//! them more as a result.
//!
//! Each list has its own timer, up to 3 seconds for the fast list, up to 9 seconds for the slow list.
//! We PING one random node from that list on timeout and reset the timer to a random time.
//!
//! [geth]: https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table_reval.go#L33-L39
//! [spec]: https://github.com/ethereum/network-specs/blob/ba32901fd671d775b18c82efc1cf0ce6a8415fec/discovery/discv5/discv5-theory.md?plain=1#L232-L251

const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const Engine = @import("Engine.zig");
const message = @import("wire/message.zig");
const RoutingTable = @import("RoutingTable.zig");
const types = @import("types.zig");

// Follows geth's `PingInterval`:
// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/common.go#L74-L76
pub const interval_ms: u64 = 3_000;
// Follow geth's `slowRevalidationFactor`:
// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table_reval.go#L31
pub const slow_factor: u64 = 3;

/// The fast and slow list's schedules, in that order. Indexed by `RoutingTable.List`.
schedules: [2]Schedule = @splat(.{}),

/// The timer due and the call it has in flight.
const Schedule = struct {
    due_ms: u64 = 0,
    call: ?Call = null,
};

const Kind = enum { ping, enr };

/// The request a list has open with one member.
const Call = struct {
    peer: types.Endpoint,
    kind: Kind,
    /// Null while an ENR fetch waits for the next `startNext`.
    handle: ?ActiveCalls.Handle,
};

const Revalidation = @This();

pub fn nextDeadlineMs(self: *const Revalidation) u64 {
    var next: u64 = std.math.maxInt(u64);
    for (&self.schedules) |*schedule| {
        if (schedule.call) |call| if (call.handle == null) return 0;
        next = @min(next, schedule.due_ms);
    }
    return next;
}

/// Starts at most one request, whichever comes next for a liveness check:
///
/// 1. PING a node on the fast or slow list, or
/// 2. fetch a node's newer record, if its PONG reported one.
///
/// Returns null if nothing is due.
pub fn startNext(
    self: *Revalidation,
    core: *Engine,
    ip_mode: types.Mode,
    out: []u8,
    request_id: message.RequestId,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    for (&self.schedules, 0..) |*schedule, index| {
        // Is there a waiting fetch for a newer ENR? If yes, this passes and we attempt a fetch
        if (schedule.call) |call| if (call.handle == null) {
            schedule.call = null;
            if (try start(core, &call.peer, .enr, out, request_id, now_ms)) |started| {
                schedule.call = .{ .peer = call.peer, .kind = .enr, .handle = started.call.handle };
                return started;
            }
        };
        // Otherwise, we go on to send a PING to a member, only if
        // the list is due for a PING
        if (now_ms < schedule.due_ms) continue;

        const kind: RoutingTable.List = @fromBackingInt(@intCast(index));
        const list_interval_ms = if (kind == .fast) interval_ms else interval_ms * slow_factor;
        schedule.due_ms = now_ms +| core.csprng.random().uintLessThan(u64, list_interval_ms);

        if (schedule.call != null) continue;

        const peer = pick(core, ip_mode, kind) orelse continue;
        const started = try start(core, &peer, .ping, out, request_id, now_ms) orelse continue;
        schedule.call = .{ .peer = peer, .kind = .ping, .handle = started.call.handle };

        return started;
    }
    return null;
}

pub fn onResponse(
    self: *Revalidation,
    core: *Engine,
    response: *const Engine.AuthenticatedResponse,
    now_ms: u64,
) void {
    const schedule = self.findSchedule(response.matched.handle) orelse return;
    const call = schedule.call.?;
    // Safe to deref here directly since a node leaves the routing table only when one of our own PINGs to it fails,
    // and each node can only have one open call.
    const known_sequence = core.routing.get(&call.peer.node_id).?.record.sequence;
    switch (call.kind) {
        .ping => {
            schedule.call = null;
            core.routing.passed(&call.peer);
            if (response.matched.response.pong.enr_sequence > known_sequence) {
                schedule.call = .{ .peer = call.peer, .kind = .enr, .handle = null };
            }
        },
        .enr => {
            if (response.matched.terminal) schedule.call = null;
            for (response.node_records) |*record| {
                if (!std.mem.eql(u8, &record.node_id, &call.peer.node_id)) continue;
                if (record.sequence <= known_sequence) continue;
                _ = core.confirmPeer(&response.peer, record, now_ms) catch {};
            }
        },
    }
}

/// Releases a call that expired or could not be sent. A failed PING is a miss, while a failed ENR
/// fetch leaves the member as its PING left it.
pub fn onFailure(self: *Revalidation, core: *Engine, handle: ActiveCalls.Handle) bool {
    const call = self.release(core, handle) orelse return false;
    if (call.kind == .ping) {
        const member = core.routing.get(&call.peer.node_id).?;
        // Only count misses if the member is at the same address
        if (member.peer.eql(&call.peer)) core.routing.failed(&call.peer.node_id, core.csprng.random());
    }
    return true;
}

/// Releases a call whose request never left this host. A local fault says nothing about the
/// member, so it counts no miss.
pub fn onLocalFailure(self: *Revalidation, core: *Engine, handle: ActiveCalls.Handle) bool {
    return self.release(core, handle) != null;
}

fn release(self: *Revalidation, core: *Engine, handle: ActiveCalls.Handle) ?Call {
    const schedule = self.findSchedule(handle) orelse return null;
    const call = schedule.call.?;
    schedule.call = null;
    _ = core.calls.cancel(handle);
    return call;
}

/// Returns the schedule waiting on `handle`, or null if the call is not a revalidation call.
fn findSchedule(self: *Revalidation, handle: ActiveCalls.Handle) ?*Schedule {
    for (&self.schedules) |*schedule| {
        const call = schedule.call orelse continue;
        const open_handle = call.handle orelse continue;
        if (std.meta.eql(open_handle, handle)) return schedule;
    }
    return null;
}

/// Chooses one random node to PING from the fast or slow list.
fn pick(core: *Engine, ip_mode: types.Mode, kind: RoutingTable.List) ?types.Endpoint {
    var eligible: usize = 0;
    var cursor: usize = 0;
    var entries = core.routing.iterator(&cursor);
    while (entries.next()) |entry| eligible += @intFromBool(isEligible(core, ip_mode, entry, kind));
    if (eligible == 0) return null;
    var chosen = core.csprng.random().uintLessThan(usize, eligible);
    entries = core.routing.iterator(&cursor);
    while (entries.next()) |entry| {
        if (!isEligible(core, ip_mode, entry, kind)) continue;
        if (chosen == 0) return entry.peer;
        chosen -= 1;
    }
    unreachable;
}

fn isEligible(core: *const Engine, ip_mode: types.Mode, entry: *const RoutingTable.Node, kind: RoutingTable.List) bool {
    return entry.list == kind and ip_mode.supports(entry.peer.address) and !core.calls.isPeerBusy(&entry.peer.node_id);
}

fn start(
    core: *Engine,
    peer: *const types.Endpoint,
    kind: Kind,
    out: []u8,
    request_id: message.RequestId,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    const entry = core.routing.get(&peer.node_id) orelse return null;
    if (!entry.peer.eql(peer)) return null;
    const request: message.Message = switch (kind) {
        .ping => .{ .ping = .{ .request_id = request_id, .enr_sequence = core.localRecord().sequence } },
        .enr => .{ .find_node = .{ .request_id = request_id, .distances = &.{0} } },
    };
    const call = core.startCall(peer.*, &entry.record, &request, now_ms, out) catch |err| switch (err) {
        error.PeerBusy, error.TableFull => return null,
        else => return err,
    };
    return .{ .peer = peer.*, .call = call };
}

test {
    _ = @import("revalidation_test.zig");
}
