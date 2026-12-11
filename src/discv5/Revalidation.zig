//! Checks routing table members for liveness on an independent schedule
//! that does not depend on incoming traffic.
//!
//! See: "Table Maintenance In Practice" part of the [spec].
//!
//!
//! Each list is due at a random
//! point within its interval and then PINGs one random member, with at most one call in flight per
//! list. `RoutingTable` records each pass or miss. A PONG that reports a newer ENR sequence is
//! followed by FINDNODE at distance 0.
//!
//!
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

ip_mode: types.Mode,
/// A fast list and a slow list.
///
/// Indexed by `RoutingTable.List`.
lists: [2]List,

/// One revalidation schedule: when it is next due and the call it has in flight.
const List = struct {
    due_ms: u64,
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

pub fn init(self: *Revalidation, now_ms: u64, ip_mode: types.Mode) void {
    self.* = .{ .ip_mode = ip_mode, .lists = @splat(.{ .due_ms = now_ms }) };
}

pub fn nextDeadlineMs(self: *const Revalidation) u64 {
    var next: u64 = std.math.maxInt(u64);
    for (&self.lists) |*list| {
        if (list.call) |call| if (call.handle == null) return 0;
        next = @min(next, list.due_ms);
    }
    return next;
}

/// Starts at most one call. The host sends the returned packet and routes the call's response or
/// failure back here.
pub fn startNext(
    self: *Revalidation,
    core: *Engine,
    out: []u8,
    request_id: message.RequestId,
    now_ms: u64,
) Engine.Error!?Engine.OutboundCall {
    for (&self.lists, 0..) |*list, index| {
        if (list.call) |call| if (call.handle == null) {
            list.call = null;
            if (try start(core, &call.peer, .enr, out, request_id, now_ms)) |started| {
                list.call = .{ .peer = call.peer, .kind = .enr, .handle = started.call.handle };
                return started;
            }
        };
        if (now_ms < list.due_ms) continue;
        const kind: RoutingTable.List = @fromBackingInt(@intCast(index));
        const list_interval_ms = if (kind == .fast) interval_ms else interval_ms * slow_factor;
        list.due_ms = now_ms +| core.csprng.random().uintLessThan(u64, list_interval_ms);
        if (list.call != null) continue;
        const peer = self.pick(core, kind) orelse continue;
        const started = try start(core, &peer, .ping, out, request_id, now_ms) orelse continue;
        list.call = .{ .peer = peer, .kind = .ping, .handle = started.call.handle };
        return started;
    }
    return null;
}

pub fn onResponse(
    self: *Revalidation,
    core: *Engine,
    response: *const Engine.AuthenticatedResponse,
    now_ms: u64,
) Engine.Consumption {
    const list = self.owner(response.matched.handle) orelse return .{};
    const call = list.call.?;
    // A member removed while its call was in flight stays removed.
    const known = core.routing.get(&call.peer.node_id);
    const result = Engine.Consumption{
        .consumed = true,
        .responder = if (response.matched.terminal and known != null) known.?.record else null,
    };
    switch (call.kind) {
        .ping => {
            list.call = null;
            const entry = known orelse return result;
            core.routing.passed(&call.peer);
            if (response.matched.response.pong.enr_sequence > entry.record.sequence) {
                list.call = .{ .peer = call.peer, .kind = .enr, .handle = null };
            }
        },
        .enr => {
            if (response.matched.terminal) list.call = null;
            const entry = known orelse return result;
            for (response.node_records) |*record| {
                if (!std.mem.eql(u8, &record.node_id, &call.peer.node_id)) continue;
                if (record.sequence <= entry.record.sequence) continue;
                _ = core.confirmPeer(&response.peer, record, now_ms) catch {};
            }
        },
    }
    return result;
}

/// Releases a call that expired or could not be sent. A failed PING is a miss, while a failed ENR
/// fetch leaves the member as its PING left it.
pub fn onFailure(self: *Revalidation, core: *Engine, handle: ActiveCalls.Handle) bool {
    const list = self.owner(handle) orelse return false;
    const call = list.call.?;
    list.call = null;
    _ = core.calls.cancel(handle);
    if (call.kind == .ping) core.routing.failed(&call.peer.node_id);
    return true;
}

pub fn cancel(self: *Revalidation, core: *Engine) void {
    for (&self.lists) |*list| {
        if (list.call) |call| if (call.handle) |handle| {
            _ = core.calls.cancel(handle);
        };
        list.call = null;
    }
}

fn owner(self: *Revalidation, handle: ActiveCalls.Handle) ?*List {
    for (&self.lists) |*list| {
        const call = list.call orelse continue;
        const owned = call.handle orelse continue;
        if (std.meta.eql(owned, handle)) return list;
    }
    return null;
}

fn pick(self: *const Revalidation, core: *Engine, kind: RoutingTable.List) ?types.Endpoint {
    var eligible: usize = 0;
    var cursor: usize = 0;
    var entries = core.routing.iterator(&cursor);
    while (entries.next()) |entry| eligible += @intFromBool(self.isEligible(core, entry, kind));
    if (eligible == 0) return null;
    var chosen = core.csprng.random().uintLessThan(usize, eligible);
    entries = core.routing.iterator(&cursor);
    while (entries.next()) |entry| {
        if (!self.isEligible(core, entry, kind)) continue;
        if (chosen == 0) return entry.peer;
        chosen -= 1;
    }
    unreachable;
}

fn isEligible(self: *const Revalidation, core: *const Engine, entry: *const RoutingTable.Node, kind: RoutingTable.List) bool {
    return entry.list == kind and self.ip_mode.supports(entry.peer.address) and !core.calls.isPeerBusy(&entry.peer.node_id);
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
