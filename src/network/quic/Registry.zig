const std = @import("std");
const binding = @import("binding.zig");
const constants = @import("../constants.zig");
const Connection = @import("Connection.zig");
const index_list = @import("../index_list.zig");
const RouteTable = @import("RouteTable.zig");
const DeadlineHeap = @import("../deadline_heap.zig").DeadlineHeap;
const TlsContext = @import("../tls/context.zig").Context;
const types = @import("../types.zig");
const assert = std.debug.assert;
const metrics = @import("metrics.zig");

const Registry = @This();

pub const Admission = struct {
    handshaking_max: u16,
    handshaking_per_source_max: u16,
    handshaking_per_prefix_max: u16,
    dialing_max: u16,
    outbound_max: u16,
    outbound_reserved: u16,
};

pub const Resources = struct {
    /// Occupied slots, including closed connections awaiting retirement.
    active: u16,
    /// Inbound connections still handshaking.
    handshaking: u16,
    /// Outbound connections still handshaking.
    dialing: u16,
};

pub const OpenError = error{ TableFull, OpenFailed };

slots: []Connection,
routes: RouteTable,
active: []u16,
positions: []u16,
/// One key per live connection: its earliest QUIC timer, handshake limit, keep-alive or
/// deferred close, in monotonic nanoseconds.
timers: DeadlineHeap,
pending: index_list.List = .{},
dirty: index_list.List = .{},
events: index_list.List = .{},
released: index_list.List = .{},
active_len: u16 = 0,
admission: Admission,
handshaking: u16 = 0,
dialing: u16 = 0,
/// Open outbound connections, handshaking or established.
outbound: u16 = 0,
retired_metrics: metrics.Counters = .{},

pub fn init(allocator: std.mem.Allocator, slots_max: u16, seed: u64, admission: Admission) !Registry {
    const slots = try allocator.alloc(Connection, slots_max);
    errdefer allocator.free(slots);
    for (slots, 0..) |*slot, i| slot.* = .{ .index = @intCast(i) };

    var routes = try RouteTable.init(
        allocator,
        slots_max,
        seed,
    );
    errdefer routes.deinit(allocator);

    const active = try allocator.alloc(u16, slots_max);
    errdefer allocator.free(active);
    for (active, 0..) |*entry, index| entry.* = @intCast(index);

    var timers = try DeadlineHeap.init(allocator, slots_max);
    errdefer timers.deinit(allocator);

    const positions = try allocator.alloc(u16, slots_max);
    errdefer allocator.free(positions);
    for (positions, 0..) |*entry, index| entry.* = @intCast(index);
    return .{
        .slots = slots,
        .routes = routes,
        .active = active,
        .timers = timers,
        .positions = positions,
        .admission = admission,
    };
}

pub fn deinit(self: *Registry, allocator: std.mem.Allocator) void {
    for (self.slots) |*slot| if (slot.state != .free) {
        slot.release();
    };
    self.timers.deinit(allocator);
    allocator.free(self.active);
    allocator.free(self.positions);
    self.routes.deinit(allocator);
    allocator.free(self.slots);
    self.* = undefined;
}

pub fn activeIndices(self: *const Registry) []const u16 {
    assert(self.active.len == self.slots.len);
    assert(self.active_len <= self.active.len);
    return self.active[0..self.active_len];
}

pub fn capacity(self: *const Registry) usize {
    return self.slots.len;
}

pub fn resourceSnapshot(self: *const Registry) Resources {
    return .{
        .active = self.active_len,
        .handshaking = self.handshaking,
        .dialing = self.dialing,
    };
}

/// Position in `active` of the first free row whose generation can still advance.
fn usableRow(self: *const Registry) ?usize {
    assert(self.active.len == self.slots.len);
    assert(self.active_len <= self.active.len);
    for (self.active[self.active_len..], self.active_len..) |candidate, position| {
        if (self.slots[candidate].generation != std.math.maxInt(u32)) return position;
    }
    return null;
}

pub fn hasUsableRow(self: *const Registry) bool {
    return self.usableRow() != null;
}

pub fn claim(self: *Registry) ?u16 {
    const position = self.usableRow() orelse return null;
    const index = self.active[position];
    const displaced = self.active[self.active_len];
    self.active[position] = displaced;
    self.positions[displaced] = @intCast(position);
    self.active[self.active_len] = index;
    self.positions[index] = self.active_len;
    assert(self.slots[index].state == .free);
    self.active_len += 1;
    assert(self.timers.get(index) == null);
    return index;
}

pub fn unclaim(self: *Registry, index: u16) void {
    assert(index < self.slots.len);
    assert(self.active_len > 0);
    const cursor = self.positions[index];
    assert(cursor < self.active_len);
    assert(self.active[cursor] == index);
    self.active_len -= 1;
    const moved = self.active[self.active_len];
    self.active[cursor] = moved;
    self.positions[moved] = cursor;
    self.active[self.active_len] = index;
    self.positions[index] = self.active_len;
}

/// Frees the row, undoing the counts its state holds, so it is safe on every open path.
pub fn retire(self: *Registry, index: u16) void {
    assert(index < self.slots.len);
    const slot = &self.slots[index];
    assert(slot.state != .free);
    if (slot.state != .closed) self.leaveOpen(slot);
    self.removeRoute(index);
    self.unlink(index);
    if (slot.conn) |conn| self.retired_metrics.retire(conn);
    slot.release();
    self.unclaim(index);
    assert(slot.state == .free);
}

/// Removes the slot from every per-turn list and the timer heap.
fn unlink(self: *Registry, index: u16) void {
    assert(index < self.slots.len);
    const slot = &self.slots[index];
    if (slot.pending_link.linked) self.pending.remove(self.slots, "pending_link", index);
    if (slot.dirty_link.linked) self.dirty.remove(self.slots, "dirty_link", index);
    if (slot.event_link.linked) self.events.remove(self.slots, "event_link", index);
    if (slot.release_link.linked) self.released.remove(self.slots, "release_link", index);
    self.timers.clear(index);
}

pub fn findRoute(self: *const Registry, cid: *const binding.Cid) ?*Connection {
    const index = self.routes.find(cid) orelse return null;
    assert(index < self.slots.len);
    assert(self.slots[index].state != .free);
    return &self.slots[index];
}

fn addRoute(self: *Registry, index: u16) RouteTable.Error!void {
    assert(index < self.slots.len);
    assert(self.slots[index].state != .free);
    try self.routes.insert(&self.slots[index].scid, index);
    assert(self.routes.count <= self.active_len);
}

fn removeRoute(self: *Registry, index: u16) void {
    assert(index < self.slots.len);
    assert(self.slots[index].state != .free);
    self.routes.remove(&self.slots[index].scid, index);
    assert(self.routes.count <= self.active_len);
}

fn indexOf(self: *const Registry, slot: *const Connection) u16 {
    assert(slot.index < self.slots.len);
    assert(&self.slots[slot.index] == slot);
    return slot.index;
}

pub fn toHandle(self: *const Registry, slot: *const Connection) types.ConnectionHandle {
    return .{ .index = self.indexOf(slot), .generation = slot.generation };
}

fn getConnection(self: *const Registry, conn: types.ConnectionHandle) ?*Connection {
    if (conn.index >= self.slots.len) return null;
    const slot = &self.slots[conn.index];
    if (slot.generation != conn.generation) return null;
    return slot;
}

/// The occupied connection a handle names, closed or not.
pub fn liveView(self: *const Registry, conn: types.ConnectionHandle) ?*Connection {
    const slot = self.getConnection(conn) orelse return null;
    return if (slot.state == .free) null else slot;
}

/// The connection a handle names while it still holds a quiche connection.
pub fn readableSlot(self: *const Registry, conn: types.ConnectionHandle) ?*Connection {
    const slot = self.getConnection(conn) orelse return null;
    return if (slot.conn == null) null else slot;
}

/// The connection a handle names while it is open and not closing.
pub fn liveSlot(self: *const Registry, conn: types.ConnectionHandle) ?*Connection {
    const slot = self.readableSlot(conn) orelse return null;
    if (slot.state == .free or slot.state == .closed or slot.closing != .none) return null;
    return slot;
}

/// The connection a handle names while it may have output, or null for a stale, free or closed
/// handle. A closing connection stays sendable: it still has to send its close packet.
pub fn getSendable(self: *const Registry, conn: types.ConnectionHandle) ?*Connection {
    const slot = self.liveView(conn) orelse return null;
    return if (slot.state == .closed) null else slot;
}

pub fn sendOwner(self: *const Registry, index: u16) ?types.ConnectionHandle {
    if (index >= self.slots.len) return null;
    const conn = self.toHandle(&self.slots[index]);
    return if (self.getSendable(conn) == null) null else conn;
}

/// The only open connection with this peer address, or null when none or several match.
pub fn slotForPeer(self: *const Registry, from: *const types.Address) ?*Connection {
    assert(self.active_len <= self.active.len);
    var found: ?*Connection = null;
    for (self.activeIndices()) |index| {
        const slot = &self.slots[index];
        assert(slot.state != .free);
        if (slot.state == .closed or !slot.peer.eql(from.*)) continue;
        if (found != null) return null;
        found = slot;
    }
    return found;
}

pub fn metricsSnapshot(self: *const Registry) metrics.Snapshot {
    var result: metrics.Snapshot = .{ .counters = self.retired_metrics };
    for (self.activeIndices()) |index| {
        if (self.slots[index].conn) |conn| result.observe(conn);
    }
    return result;
}

pub fn canDial(self: *const Registry) bool {
    assert(self.dialing <= self.outbound);
    return self.dialing < self.admission.dialing_max and self.outbound < self.admission.outbound_max;
}

pub fn canAcceptHandshake(self: *const Registry, from: *const types.Address) bool {
    if (self.handshaking >= self.admission.handshaking_max) return false;
    return self.handshakingFromSource(from, false) < self.admission.handshaking_per_source_max and
        self.handshakingFromSource(from, true) < self.admission.handshaking_per_prefix_max;
}

fn handshakingFromSource(self: *const Registry, from: *const types.Address, prefix: bool) u16 {
    assert(self.active_len <= self.active.len);
    var count: u16 = 0;
    for (self.activeIndices()) |index| {
        const slot = &self.slots[index];
        if (slot.state != .handshaking or slot.direction != .inbound) continue;
        const same_source = switch (slot.peer) {
            .ip4 => |peer| switch (from.*) {
                .ip4 => |source| std.mem.eql(u8, peer.octets[0..if (prefix) @as(usize, 3) else 4], source.octets[0..if (prefix) @as(usize, 3) else 4]),
                .ip6 => false,
            },
            .ip6 => |peer| switch (from.*) {
                .ip4 => false,
                .ip6 => |source| std.mem.eql(u8, peer.octets[0..if (prefix) @as(usize, 7) else 8], source.octets[0..if (prefix) @as(usize, 7) else 8]),
            },
        };
        if (same_source) count += 1;
    }
    assert(count <= self.handshaking);
    return count;
}

/// Callers check `canDial` first so DialLimit takes precedence over the address family check,
/// and `hasUsableRow` before generating the connection ID, so a full table consumes no randomness.
pub fn openOutbound(self: *Registry, tls: *const TlsContext, config: *const binding.Config, params: Connection.OpenParams) OpenError!*Connection {
    assert(params.direction == .outbound);
    assert(self.canDial());
    assert(self.hasUsableRow());
    const slot = try self.openRow(tls, config, params);
    assert(self.dialing <= self.admission.dialing_max);
    assert(self.outbound <= self.admission.outbound_max);
    self.markDirty(slot);
    return slot;
}

/// Callers check `canAcceptHandshake` before sending a Retry. The outbound reservation is
/// checked here, after the Retry token was validated.
pub fn openInbound(self: *Registry, tls: *const TlsContext, config: *const binding.Config, params: Connection.OpenParams) ?*Connection {
    assert(params.direction == .inbound);
    const reserved = self.admission.outbound_reserved -| self.dialing;
    if (self.slots.len - self.active_len <= reserved) return null;
    const slot = self.openRow(tls, config, params) catch return null;
    assert(self.handshaking <= self.admission.handshaking_max);
    return slot;
}

/// Counts are taken before the route is inserted, so a failed insertion's retire undoes them.
fn openRow(self: *Registry, tls: *const TlsContext, config: *const binding.Config, params: Connection.OpenParams) OpenError!*Connection {
    const index = self.claim() orelse return error.TableFull;
    const slot = &self.slots[index];
    slot.open(tls, config, params) catch {
        self.unclaim(index);
        return error.OpenFailed;
    };
    switch (slot.direction) {
        .inbound => self.handshaking += 1,
        .outbound => {
            self.dialing += 1;
            self.outbound += 1;
        },
    }
    self.addRoute(index) catch {
        self.retire(index);
        return error.TableFull;
    };
    return slot;
}

pub fn establish(self: *Registry, slot: *Connection) void {
    _ = self.indexOf(slot);
    assert(slot.state == .handshaking);
    self.leaveHandshaking(slot);
    slot.state = .established;
}

/// Unlinks the connection from pending, dirty and the timer heap but keeps its events link:
/// the close event is still delivered, and the row enters `released` only once it was reported.
pub fn markClosed(self: *Registry, slot: *Connection, reason: types.CloseReason) void {
    const index = self.indexOf(slot);
    self.leaveOpen(slot);
    slot.markClosed(reason);
    self.removeRoute(index);
    if (slot.pending_link.linked) self.pending.remove(self.slots, "pending_link", index);
    if (slot.dirty_link.linked) self.dirty.remove(self.slots, "dirty_link", index);
    self.timers.clear(index);
    self.noteEvents(slot);
    assert(self.dialing <= self.outbound);
}

/// An outbound connection whose final handshake flight may be unsent closes on the turn after
/// a flush drains its output.
pub fn close(self: *Registry, conn: types.ConnectionHandle, code: u64) bool {
    const slot = self.liveSlot(conn) orelse return false;
    assert(slot.conn != null);
    assert(slot.closing == .none);
    if (slot.flight_pending) slot.deferClose(.host, code) else slot.close(.host, code);
    self.markDirty(slot);
    return true;
}

/// Retirement can reorder the active list, so walk the bounded slot storage rather than that list.
pub fn closeAll(self: *Registry) void {
    for (self.slots) |*slot| {
        const handle = self.toHandle(slot);
        if (!self.abandon(handle)) _ = self.close(handle, 0);
    }
}

/// Retires a handshaking or closed connection. Established connections must close first.
pub fn abandon(self: *Registry, conn: types.ConnectionHandle) bool {
    const slot = self.readableSlot(conn) orelse return false;
    if (slot.state != .handshaking and slot.state != .closed) return false;
    self.retire(conn.index);
    return true;
}

fn leaveOpen(self: *Registry, slot: *const Connection) void {
    _ = self.indexOf(slot);
    assert(slot.state == .handshaking or slot.state == .established);
    if (slot.state == .handshaking) self.leaveHandshaking(slot);
    if (slot.direction == .outbound) {
        assert(self.outbound > 0);
        self.outbound -= 1;
    }
}

fn leaveHandshaking(self: *Registry, slot: *const Connection) void {
    _ = self.indexOf(slot);
    assert(slot.state == .handshaking);
    if (slot.direction == .inbound) {
        assert(self.handshaking > 0);
        self.handshaking -= 1;
    } else {
        assert(self.dialing > 0);
        self.dialing -= 1;
    }
}

pub fn markPending(self: *Registry, slot: *Connection) void {
    _ = self.pending.insert(self.slots, "pending_link", self.indexOf(slot));
}

pub fn markDirty(self: *Registry, slot: *Connection) void {
    assert(slot.state == .handshaking or slot.state == .established);
    _ = self.dirty.insert(self.slots, "dirty_link", self.indexOf(slot));
}

pub fn markLiveDirty(self: *Registry, slot: *Connection) void {
    _ = self.indexOf(slot);
    if (slot.state == .handshaking or slot.state == .established) self.markDirty(slot);
}

pub fn noteEvents(self: *Registry, slot: *Connection) void {
    const index = self.indexOf(slot);
    if (slot.state == .free) return;
    if (slot.hasEvents()) {
        _ = self.events.insert(self.slots, "event_link", index);
    } else if (slot.event_link.linked) {
        // Retiring a routed stream can remove its last undelivered readiness event.
        self.events.remove(self.slots, "event_link", index);
    }
}

/// Records what a stream operation changed on its connection: output queued, collection due,
/// events added or removed.
pub fn streamEffects(self: *Registry, slot: *Connection, effects: Connection.Effects) void {
    if (effects.dirty) self.markLiveDirty(slot);
    if (effects.collect) self.markPending(slot);
    self.noteEvents(slot);
}

/// Moves every due timer key onto `pending` and returns how many it moved.
pub fn pendDue(self: *Registry, now_ns: u64) u64 {
    var moved: u64 = 0;
    for (0..self.slots.len) |_| {
        const row = self.timers.popDue(now_ns) orelse break;
        _ = self.pending.insert(self.slots, "pending_link", row);
        moved += 1;
    }
    return moved;
}

/// The head of `pending`. It stays linked until `finishPending`.
pub fn nextPending(self: *const Registry) ?*Connection {
    if (self.pending.head == index_list.none) return null;
    return &self.slots[self.pending.head];
}

pub fn finishPending(self: *Registry, slot: *Connection) void {
    const index = self.indexOf(slot);
    if (slot.pending_link.linked) self.pending.remove(self.slots, "pending_link", index);
}

pub fn nextDirty(self: *const Registry) ?types.ConnectionHandle {
    const head = self.dirty.head;
    if (head == index_list.none) return null;
    const slot = &self.slots[head];
    assert(slot.state == .handshaking or slot.state == .established);
    return self.toHandle(slot);
}

pub fn dirtyCount(self: *const Registry) usize {
    return self.dirty.len;
}

/// Removes a flushed connection from dirty, or moves it to the tail when output remains.
/// The connection may have closed during its burst.
pub fn requeueDirty(self: *Registry, conn: types.ConnectionHandle, drained: bool) *Connection {
    const index = conn.index;
    assert(index < self.slots.len);
    const slot = &self.slots[index];
    assert(slot.generation == conn.generation);
    if (slot.dirty_link.linked) {
        self.dirty.remove(self.slots, "dirty_link", index);
        const live = slot.state == .handshaking or slot.state == .established;
        if (!drained and live) self.dirty.append(self.slots, "dirty_link", index);
    }
    return slot;
}

pub fn setDeadline(self: *Registry, slot: *const Connection, deadline: ?u64) void {
    const index = self.indexOf(slot);
    if (deadline) |value| {
        self.timers.set(index, value);
    } else self.timers.clear(index);
    assert(self.timers.get(index) == deadline);
}

pub fn nextDeadlineNs(self: *const Registry) ?u64 {
    const top = self.timers.peek() orelse return null;
    return top.deadline;
}

pub fn eventsPending(self: *const Registry) bool {
    return self.events.len > 0;
}

/// A connection whose close event was reported moves to `released`.
pub fn drainEvents(self: *Registry, events: []Connection.Event) usize {
    var count: usize = 0;
    var visited: usize = 0;
    while (count < events.len) : (visited += 1) {
        assert(visited <= self.slots.len);
        const head = self.events.head;
        if (head == index_list.none) break;
        const index: u16 = @intCast(head);
        const slot = &self.slots[index];
        assert(slot.state != .free);
        count += slot.drainEvents(self.toHandle(slot), events[count..]);
        if (slot.hasEvents()) break;
        self.events.remove(self.slots, "event_link", index);
        if (slot.close_event == .reported) _ = self.released.insert(self.slots, "release_link", index);
    }
    assert(count <= events.len);
    return count;
}

pub fn releasesPending(self: *const Registry) bool {
    return self.released.len > 0;
}

pub fn releaseReported(self: *Registry) void {
    var released: usize = 0;
    while (self.released.pop(self.slots, "release_link")) |row| : (released += 1) {
        assert(released < self.slots.len);
        const index: u16 = @intCast(row);
        const slot = &self.slots[index];
        assert(slot.state == .closed and slot.close_event == .reported);
        assert(!slot.hasEvents());
        self.retire(index);
    }
}

pub const InvariantLimits = struct {
    handshake_timeout_ms: u64,
    unanswered_dial_timeout_ms: u64,
    keep_alive_ms: u64,
};

/// E1 to E5. Runs after the turn's last send.
pub fn checkInvariants(self: *const Registry, now: types.Now, limits: InvariantLimits) void {
    var scratch: [constants.datagram_size_max]u8 = undefined;
    for (self.slots, 0..) |*slot, position| {
        const index: u16 = @intCast(position);
        assert(slot.index == index);
        if (slot.state == .free) {
            assert(!slot.pending_link.linked and !slot.dirty_link.linked and !slot.event_link.linked and !slot.release_link.linked);
            assert(self.timers.get(index) == null);
            continue;
        }
        // E3: undelivered events if and only if the slot is on the events list.
        assert(slot.event_link.linked == slot.hasEvents());
        if (slot.state == .closed) {
            assert(!slot.pending_link.linked and !slot.dirty_link.linked);
            assert(self.timers.get(index) == null);
            continue;
        }
        // E1: application deadlines remain covered. rekey checks the native deadline using
        // the timeout sampled there; resampling it here would mix two clock readings.
        const key = self.timers.get(index);
        if (slot.closing == .none or (slot.closing == .after_flight and !slot.flight_pending)) assert(key != null);
        if (key) |deadline| {
            if (slot.closing == .none) {
                const handshake_limit_ms = if (slot.direction == .outbound and !slot.answered)
                    @min(limits.unanswered_dial_timeout_ms, limits.handshake_timeout_ms)
                else
                    limits.handshake_timeout_ms;
                const due_ms = if (slot.state == .handshaking)
                    slot.created_ms +| handshake_limit_ms
                else
                    slot.last_send_ms +| limits.keep_alive_ms;
                assert(deadline <= due_ms *| std.time.ns_per_ms);
            }
            if (slot.closing == .after_flight and !slot.flight_pending) assert(deadline <= now.nanos());
        }
        // E2: a slot off the dirty list has no output.
        if (!slot.dirty_link.linked) {
            var info: binding.SendInfo = undefined;
            const rc = binding.connSend(slot.conn.?, &scratch, &info);
            assert(rc == binding.c.QUICHE_ERR_DONE);
        }
        if (slot.pending_link.linked or slot.state != .established or slot.closing == .after_flight) continue;
        slot.checkStreamInvariants();
    }
}

test {
    _ = RouteTable;
    _ = @import("registry_test.zig");
}
