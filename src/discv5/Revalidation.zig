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
const enr = @import("identity/enr.zig");
const Lookup = @import("Lookup.zig");
const message = @import("wire/message.zig");
const RoutingTable = @import("RoutingTable.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");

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
    out: *[constants.packet_size_max]u8,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    for (&self.schedules, 0..) |*schedule, index| {
        // Is there a waiting fetch for a newer ENR? If yes, this passes and we attempt a fetch
        if (schedule.call) |call| if (call.handle == null) {
            schedule.call = null;
            if (try start(core, &call.peer, .enr, out, now_ms)) |started| {
                schedule.call = .{ .peer = call.peer, .kind = .enr, .handle = started.handle };
                return started;
            }
        };
        // Otherwise, we go on to send a PING to a member, only if
        // the list is due for a PING
        if (now_ms < schedule.due_ms) continue;

        const kind: RoutingTable.List = @fromBackingInt(@intCast(index));
        const list_interval_ms = if (kind == .fast) interval_ms else interval_ms * slow_factor;
        schedule.due_ms = now_ms +| @max(1, core.csprng.random().uintLessThan(u64, list_interval_ms));

        if (schedule.call != null) continue;

        const peer = pick(core, core.ip_mode, kind) orelse continue;
        const started = try start(core, &peer, .ping, out, now_ms) orelse continue;
        schedule.call = .{ .peer = peer, .kind = .ping, .handle = started.handle };

        return started;
    }
    return null;
}

pub fn onPingResponse(
    self: *Revalidation,
    core: *Engine,
    handle: ActiveCalls.Handle,
    pong: message.Pong,
) void {
    const schedule = self.findSchedule(handle).?;
    const call = schedule.call.?;
    std.debug.assert(call.kind == .ping);
    schedule.call = null;
    core.routing.passed(&call.peer);
    if (core.routing.get(&call.peer.node_id)) |entry| {
        if (pong.enr_sequence > entry.record.sequence) {
            schedule.call = .{ .peer = call.peer, .kind = .enr, .handle = null };
        }
    }
}

pub fn onEnrResponse(
    self: *Revalidation,
    core: *Engine,
    handle: ActiveCalls.Handle,
    peer: *const types.Endpoint,
    terminal: bool,
    node_records: []const enr.Record,
    now_ms: u64,
) void {
    const schedule = self.findSchedule(handle).?;
    const call = schedule.call.?;
    std.debug.assert(call.kind == .enr);
    if (terminal) schedule.call = null;
    const known_sequence = (core.routing.get(&call.peer.node_id) orelse return).record.sequence;
    for (node_records) |*record| {
        if (!std.mem.eql(u8, &record.node_id, &call.peer.node_id)) continue;
        if (record.sequence <= known_sequence) continue;
        if (RoutingTable.recordHasAddress(record, peer.address)) {
            core.routing.upsertVerified(peer, record, now_ms) catch {};
            continue;
        }
        // The answer came from an endpoint the record no longer lists, so it proves nothing about
        // the new one. The member moves there unverified and is not relayed until it answers.
        const address = Lookup.discoveredAddress(record, core.ip_mode, peer.address) orelse continue;
        core.routing.upsertInbound(&.{ .node_id = record.node_id, .address = address }, record) catch {};
    }
}

/// Releases a call that expired or could not be sent. A failed PING is a miss, while a failed ENR
/// fetch leaves the member as its PING left it.
pub fn onFailure(self: *Revalidation, core: *Engine, handle: ActiveCalls.Handle) bool {
    const call = self.release(handle) orelse return false;
    if (call.kind == .ping) {
        if (core.routing.get(&call.peer.node_id)) |member| {
            // Only count misses if the member is at the same address
            if (member.peer.eql(&call.peer)) core.routing.failed(&call.peer.node_id, core.csprng.random());
        }
    }
    return true;
}

/// Releases an unsent call. A local fault should not count as a miss.
pub fn onLocalFailure(self: *Revalidation, handle: ActiveCalls.Handle) bool {
    return self.release(handle) != null;
}

fn release(self: *Revalidation, handle: ActiveCalls.Handle) ?Call {
    const schedule = self.findSchedule(handle) orelse return null;
    const call = schedule.call.?;
    schedule.call = null;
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
    out: *[constants.packet_size_max]u8,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    const entry = core.routing.get(&peer.node_id) orelse return null;
    if (!entry.peer.eql(peer)) return null;
    const request_id = core.randomRequestId();
    const request: message.Message = switch (kind) {
        .ping => .{ .ping = .{ .request_id = request_id, .enr_sequence = core.localRecord().sequence } },
        .enr => .{ .find_node = .{ .request_id = request_id, .distances = &.{0} } },
    };
    const call = core.startCallFrom(.revalidation, peer.*, &entry.record, &request, now_ms, out) catch |err| switch (err) {
        error.PeerBusy, error.TableFull => return null,
        else => return err,
    };
    return .{
        .handle = call.handle,
        .peer = peer.*,
        .source = .revalidation,
        .packet_length = call.packet_length,
    };
}

test {
    _ = @import("revalidation_test.zig");
}
