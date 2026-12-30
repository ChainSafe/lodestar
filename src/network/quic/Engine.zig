const std = @import("std");
const metrics = @import("metrics.zig");
const binding = @import("binding.zig");
const Connection = @import("Connection.zig");
const bounds = @import("limits.zig");
const Registry = @import("Registry.zig");
const retry = @import("retry.zig");
const peer_id = @import("../wire/peer_id.zig");
const tls_context = @import("../tls/context.zig");
const TlsContext = tls_context.Context;
const keys = @import("../wire/keys.zig");
const types = @import("../types.zig");
const logging = @import("../logging.zig");
const stream_trace = @import("../stream_trace.zig");

const assert = std.debug.assert;
const c = binding.c;

pub const Now = types.Now;
pub const Direction = types.Direction;
pub const ShutdownDirection = types.ShutdownDirection;
pub const CloseReason = types.CloseReason;
pub const Read = types.Read;
pub const Address = types.Address;
pub const OutgoingDatagram = types.OutgoingDatagram;
pub const Readiness = types.Readiness;
pub const Route = types.Route;

pub const Error = std.mem.Allocator.Error || error{InvalidLimits};

pub const StreamError = error{
    StaleHandle,
    UnknownStream,
    WouldBlock,
    StreamStopped,
    StreamLimit,
    StreamTableFull,
    NotEstablished,
    Transport,
};

pub const DialError = error{
    Stopped,
    AddressFamilyUnsupported,
    TableFull,
    DialLimit,
    OpenFailed,
};

pub const ConnectionHandle = types.ConnectionHandle;
pub const StreamHandle = types.StreamHandle;

pub const Event = Connection.Event;

pub const Limits = struct {
    connections_max: u16 = bounds.connections_max_default,
    handshaking_max: u16 = bounds.handshaking_max,
    /// Concurrent inbound handshakes per IPv4 host or IPv6 /64, ignoring ports and interface.
    handshaking_per_source_max: u16 = bounds.handshaking_per_source_max,
    /// Concurrent inbound handshakes per IPv4 /24 or IPv6 /56.
    handshaking_per_prefix_max: u16 = 8,
    dialing_max: u16 = bounds.dialing_max,
    outbound_max: ?u16 = null,
    outbound_reserved: u16 = 0,
    receive_budget_bytes: u64 = bounds.receive_budget_bytes,
    initial_congestion_window_packets: u16 = bounds.initial_congestion_window_packets,
    idle_timeout_ms: u64 = bounds.idle_timeout_ms,
    handshake_timeout_ms: u64 = bounds.handshake_timeout_ms,
    unanswered_dial_timeout_ms: u64 = bounds.unanswered_dial_timeout_ms,
    keep_alive_ms: u64 = bounds.keep_alive_ms,

    pub fn validate(wanted: *const Limits) error{InvalidLimits}!void {
        if (wanted.initial_congestion_window_packets == 0 or wanted.initial_congestion_window_packets > 64) return error.InvalidLimits;
        if (wanted.connections_max == 0) return error.InvalidLimits;
        if (wanted.connections_max > bounds.connections_max_ceiling) return error.InvalidLimits;
        if (wanted.handshaking_max == 0 or wanted.handshaking_max > wanted.connections_max) {
            return error.InvalidLimits;
        }
        if (wanted.handshaking_per_source_max == 0 or wanted.handshaking_per_prefix_max == 0) return error.InvalidLimits;
        const minimum_receive_budget = @as(u64, wanted.connections_max) * bounds.connection_window_min;
        if (wanted.receive_budget_bytes < minimum_receive_budget) return error.InvalidLimits;
        if (wanted.idle_timeout_ms > bounds.timeout_ms_max or wanted.handshake_timeout_ms > bounds.timeout_ms_max or
            wanted.unanswered_dial_timeout_ms > bounds.timeout_ms_max or wanted.keep_alive_ms > bounds.timeout_ms_max) return error.InvalidLimits;
        if (wanted.idle_timeout_ms == 0) return error.InvalidLimits;
        if (wanted.handshake_timeout_ms == 0 or wanted.unanswered_dial_timeout_ms == 0) return error.InvalidLimits;
        if (wanted.keep_alive_ms == 0) return error.InvalidLimits;
        if (wanted.dialing_max == 0 or wanted.outbound_reserved > wanted.dialing_max or
            wanted.outbound_reserved > wanted.connections_max) return error.InvalidLimits;
        const outbound_max = wanted.outboundLimit();
        if (outbound_max == 0 or outbound_max > wanted.connections_max) return error.InvalidLimits;
    }

    pub fn outboundLimit(self: *const Limits) u16 {
        return self.outbound_max orelse @max(1, self.connections_max - self.connections_max / 4);
    }
};

/// Per-connection visits by phase. An idle connection is visited in none of them. Readiness tests
/// and the idle benchmarks read them.
pub const Visits = struct {
    /// Due timer keys popped before advancement.
    timer: u64 = 0,
    /// quiche_conn_on_timeout calls, made only when quiche's current timer has expired.
    timeouts: u64 = 0,
    /// Connections advanced for received packets, stream changes or timer expiry.
    advance: u64 = 0,
    /// Dirty connections a flush pass drained.
    flush: u64 = 0,
};

pub const ReceiveOutcome = union(enum) {
    accepted: ConnectionHandle,
    version_negotiation: []u8,
    retry: []u8,
    dropped,
};

/// Configured flow-control windows, excluding native QUIC/TLS overhead.
pub const MemoryPlan = struct {
    requested_receive_window_bytes: u64,
    receive_window_bytes: u64,
    connection_window_bytes: u64,
    stream_window_bytes: u64,
    native_pacing_supported: bool,
};

pub const Transmit = struct {
    conn: ConnectionHandle,
    datagram: OutgoingDatagram,
};

pub const SendFailure = enum { destination_unreachable, other };

pub const SendFailureOutcome = enum { dropped, closed, already_closed };

pub const ConnectionCounters = struct {
    established: [@typeInfo(Direction).@"enum".field_names.len]u64 = @splat(0),
    closed: [@typeInfo(Direction).@"enum".field_names.len][@typeInfo(CloseReason).@"union".field_names.len]u64 = @splat(@splat(0)),
};

const Stream = struct {
    slot: *Connection,
    index: u8,
    id: u64,
};

pub const Options = struct {
    /// Engine owns this context after init succeeds; the caller retains it on failure.
    tls: TlsContext,
    limits: Limits = .{},
    /// Uniform startup secret from a cryptographic random source; borrowed only during init.
    seed: *const [std.Random.DefaultCsprng.secret_seed_length]u8,
};

const Engine = @This();

allocator: std.mem.Allocator,
tls: TlsContext,
config: binding.Config,
limits: Limits,
registry: Registry,
connection_window: u64,
stream_window: u64,
csprng: std.Random.DefaultCsprng,
retry_key: [32]u8,
visits: Visits = .{},
connection_metrics: ConnectionCounters = .{},
admission_open: bool = true,
stream_capture: ?*stream_trace.Capture = null,
/// The received packet's token, borrowed by its header until the next receive. A field
/// rather than a local so ReleaseSafe does not fill it for every datagram.
header_token: [binding.Header.token_max]u8 = undefined,

pub const Resources = Registry.Resources;

pub fn resourceSnapshot(self: *const Engine) Resources {
    return self.registry.resourceSnapshot();
}

pub fn initWithTls(allocator: std.mem.Allocator, options: Options) Error!Engine {
    const wanted = options.limits;
    try wanted.validate();

    const connection_window = @min(
        wanted.receive_budget_bytes / wanted.connections_max,
        bounds.connection_window_max,
    );
    const stream_window = connection_window / 2;

    var config = binding.Config.init(
        wanted.idle_timeout_ms,
        connection_window,
        stream_window,
        wanted.initial_congestion_window_packets,
    ) catch return error.OutOfMemory;
    errdefer config.deinit();

    var csprng = std.Random.DefaultCsprng.init(options.seed.*);
    defer std.crypto.secureZero(u8, std.mem.asBytes(&csprng));
    var retry_key: [32]u8 = undefined;
    defer std.crypto.secureZero(u8, &retry_key);
    csprng.fill(&retry_key);
    var route_seed = csprng.random().int(u64);
    defer std.crypto.secureZero(u8, std.mem.asBytes(&route_seed));

    var registry = try Registry.init(allocator, wanted.connections_max, route_seed, .{
        .handshaking_max = wanted.handshaking_max,
        .handshaking_per_source_max = wanted.handshaking_per_source_max,
        .handshaking_per_prefix_max = wanted.handshaking_per_prefix_max,
        .dialing_max = wanted.dialing_max,
        .outbound_max = wanted.outboundLimit(),
        .outbound_reserved = wanted.outbound_reserved,
    });
    errdefer registry.deinit(allocator);
    assert(registry.slots.len == wanted.connections_max);

    return .{
        .allocator = allocator,
        .tls = options.tls,
        .config = config,
        .limits = wanted,
        .registry = registry,
        .connection_window = connection_window,
        .stream_window = stream_window,
        .csprng = csprng,
        .retry_key = retry_key,
    };
}

pub const InitError = Error || tls_context.Error || std.Io.RandomSecureError || error{ClockOutOfRange};

/// The I/O provider must honor std.Io.randomSecure's external entropy contract.
pub fn init(allocator: std.mem.Allocator, io: std.Io, host: *const keys.KeyPair, limits: Limits) InitError!Engine {
    var serial: [8]u8 = undefined;
    try std.Io.randomSecure(io, &serial);
    var seed: [std.Random.DefaultCsprng.secret_seed_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &seed);
    try std.Io.randomSecure(io, &seed);
    const now = try Now.read(io);
    var context = try TlsContext.init(host, now.unixSeconds(), serial);
    errdefer context.deinit();
    return initWithTls(allocator, .{ .tls = context, .limits = limits, .seed = &seed });
}

pub fn deinit(self: *Engine) void {
    self.registry.deinit(self.allocator);
    self.tls.deinit();
    self.config.deinit();
    std.crypto.secureZero(u8, std.mem.asBytes(&self.csprng));
    std.crypto.secureZero(u8, &self.retry_key);
    self.* = undefined;
}

pub fn failSend(self: *Engine, conn: ConnectionHandle) bool {
    const slot = self.registry.getSendable(conn) orelse return false;
    self.markClosed(slot, .send_failed);
    return true;
}

pub fn metricsSnapshot(self: *const Engine) metrics.Snapshot {
    return self.registry.metricsSnapshot();
}

pub fn memoryPlan(self: *const Engine) MemoryPlan {
    const count = self.limits.connections_max;
    return .{
        .requested_receive_window_bytes = self.limits.receive_budget_bytes,
        .receive_window_bytes = self.connection_window * count,
        .connection_window_bytes = self.connection_window,
        .stream_window_bytes = self.stream_window,
        .native_pacing_supported = binding.native_pacing_supported,
    };
}

/// `local` is the address this host reaches `peer` from. It stays the connection's local address.
pub fn dial(
    self: *Engine,
    peer: *const Address,
    local: *const Address,
    expected: peer_id.PeerId,
    now: Now,
) DialError!ConnectionHandle {
    if (!self.admission_open) return error.Stopped;
    if (!self.registry.canDial()) return error.DialLimit;
    if (std.meta.activeTag(local.*) != std.meta.activeTag(peer.*)) return error.AddressFamilyUnsupported;
    if (!self.registry.hasUsableRow()) return error.TableFull;
    const slot = try self.registry.openOutbound(&self.tls, &self.config, .{
        .direction = .outbound,
        .local = local.*,
        .peer = peer.*,
        .scid = self.connectionId(),
        .expected_peer_id = expected,
        .now = now,
    });
    self.rekey(slot, now);
    return self.registry.toHandle(slot);
}

fn connectionId(self: *Engine) [bounds.local_cid_length]u8 {
    var bytes: [bounds.local_cid_length]u8 = undefined;
    self.csprng.fill(&bytes);
    return bytes;
}

pub fn close(self: *Engine, conn: ConnectionHandle, code: u64) bool {
    return self.registry.close(conn, code);
}

pub fn abandon(self: *Engine, conn: ConnectionHandle) bool {
    return self.registry.abandon(conn);
}

/// Permanently rejects new inbound and outbound connections. Existing routes remain usable
/// for graceful close; opening a control stream on an existing connection remains allowed.
pub fn stopAdmission(self: *Engine) void {
    self.admission_open = false;
}

/// Closes current connections without changing admission. Includes handshakes not yet admitted to the peer catalog.
pub fn closeAll(self: *Engine) void {
    self.registry.closeAll();
}

pub fn localPeerId(self: *const Engine) peer_id.PeerId {
    return self.tls.local_peer_id;
}

pub fn peerId(self: *const Engine, conn: ConnectionHandle) ?peer_id.PeerId {
    const slot = self.registry.liveView(conn) orelse return null;
    assert(slot.state != .free);
    assert(slot.generation == conn.generation);
    return slot.peer_id;
}

/// True once an outbound handshake processed any packet from the server, including a Retry.
pub fn dialAnswered(self: *const Engine, conn: ConnectionHandle) bool {
    const slot = self.registry.liveView(conn) orelse return false;
    return slot.direction == .outbound and slot.answered;
}

fn handshakeLimitMs(self: *const Engine, slot: *const Connection) u64 {
    if (slot.direction == .outbound and !slot.answered)
        return @min(self.limits.unanswered_dial_timeout_ms, self.limits.handshake_timeout_ms);
    return self.limits.handshake_timeout_ms;
}

/// QUIC may accept stream data from a path before validating it. Once received traffic
/// mixes endpoints, stream reads cannot recover which path supplied their bytes.
pub fn receiveEndpoint(self: *const Engine, conn: ConnectionHandle) ?Address {
    const slot = self.registry.liveView(conn) orelse return null;
    if (slot.peer_id == null or !slot.receive_endpoint_known) return null;
    return slot.peer;
}

/// Fixed for the connection's lifetime.
pub fn localAddress(self: *const Engine, conn: ConnectionHandle) ?Address {
    const slot = self.registry.liveView(conn) orelse return null;
    return slot.local;
}

pub fn peerAddress(self: *const Engine, conn: ConnectionHandle) ?Address {
    const slot = self.registry.liveView(conn) orelse return null;
    assert(slot.state != .free);
    assert(slot.generation == conn.generation);
    return slot.peer;
}

pub fn direction(self: *const Engine, conn: ConnectionHandle) ?Direction {
    const slot = self.registry.liveView(conn) orelse return null;
    assert(slot.state != .free);
    assert(slot.generation == conn.generation);
    return slot.direction;
}

/// Opening a stream queues no frame, so it marks nothing.
pub fn openStream(self: *Engine, conn: ConnectionHandle) StreamError!StreamHandle {
    const slot = self.registry.liveSlot(conn) orelse return error.StaleHandle;
    const opened = slot.openStream() catch |err| {
        if (err != error.StreamLimit and err != error.StreamTableFull and err != error.NotEstablished) self.registry.markDirty(slot);
        return streamError(err);
    };
    assert(opened.index < bounds.streams_per_connection);
    assert(slot.table.matches(opened.index, opened.id));
    return .{ .conn = conn, .id = opened.id, .slot = opened.index };
}

/// Marks the connection dirty only when bytes were consumed or a FIN or reset was read.
/// A read that reaches Done ends the delivered readable edge.
pub fn read(self: *Engine, stream: StreamHandle, buf: []u8) StreamError!Read {
    const target = try self.readableStream(stream);
    var effects: Connection.Effects = .{};
    defer self.streamEffects(target, effects);
    const result = target.slot.read(target.index, target.id, buf, &effects) catch |err| return streamError(err);
    if (self.stream_capture) |capture| capture.data(stream, .inbound, buf[0..result.len]);
    return result;
}

/// Names the owner that consumes readiness and terminal I/O results. Routed streams retire
/// during their terminal I/O call without emitting a close event.
pub fn bindStream(self: *Engine, stream: StreamHandle, owner: Route) StreamError!void {
    const target = try self.readableStream(stream);
    assert(target.slot.table.matches(target.index, target.id));
    target.slot.table.bind(target.index, owner);
}

/// The owner bound to a live stream, or null when the handle is stale. O(1).
pub fn route(self: *const Engine, stream: StreamHandle) ?Route {
    const slot = self.registry.liveView(stream.conn) orelse return null;
    if (!slot.table.matches(stream.slot, stream.id)) return null;
    return slot.table.entries[stream.slot].route;
}

pub const StreamWaits = struct {
    /// A readable edge was delivered and the stream has not been read to Done since.
    read_open: bool,
    /// A blocked write waits on armed write interest, an undelivered writable edge or a stop.
    write_waiting: bool,
};

/// What an owner of a live stream on an established connection is waiting for, or null
/// otherwise. Owners check their ready lists against it.
pub fn streamWaits(self: *const Engine, stream: StreamHandle) ?StreamWaits {
    if (self.route(stream) == null) return null;
    const slot = self.registry.liveView(stream.conn).?;
    if (slot.state != .established or slot.closing != .none) return null;
    const entry = &slot.table.entries[stream.slot];
    return .{
        .read_open = slot.table.readOpen(stream.slot),
        .write_waiting = entry.write_lowat > 0 or entry.ready.writable or entry.stopped,
    };
}

pub fn streamReadable(self: *Engine, stream: StreamHandle) StreamError!bool {
    const target = try self.readableStream(stream);
    return target.slot.streamReadable(target.index, target.id);
}

/// Marks the connection dirty whenever the write reaches quiche: besides accepted bytes or a
/// queued FIN, quiche queues DATA_BLOCKED for any send the connection window cannot fit, even
/// one it refuses. A WouldBlock or short write arms write interest at min(unwritten bytes, the
/// connection's watermark ceiling); a writable event follows once the stream's send capacity
/// reaches it.
pub fn write(self: *Engine, stream: StreamHandle, bytes: []const u8, fin: bool) StreamError!usize {
    const target = try self.liveStream(stream);
    var effects: Connection.Effects = .{};
    defer self.streamEffects(target, effects);
    const count = target.slot.write(target.index, target.id, bytes, fin, &effects) catch |err| return streamError(err);
    if (self.stream_capture) |capture| capture.data(stream, .outbound, bytes[0..count]);
    return count;
}

fn streamEffects(self: *Engine, target: Stream, effects: Connection.Effects) void {
    if (effects.closed) |closed| if (self.stream_capture) |capture| {
        const stream: StreamHandle = .{ .conn = self.registry.toHandle(target.slot), .id = target.id, .slot = target.index };
        capture.streamClosed(stream, closed == .reset);
    };
    self.registry.streamEffects(target.slot, effects);
}

pub fn streamCapacity(self: *Engine, stream: StreamHandle) StreamError!usize {
    const target = try self.readableStream(stream);
    assert(target.slot.table.matches(target.index, target.id));
    var effects: Connection.Effects = .{};
    defer self.streamEffects(target, effects);
    const available = target.slot.capacity(target.index, target.id, &effects) catch |err|
        return streamError(err);
    assert(target.index < bounds.streams_per_connection);
    return available;
}

pub fn shutdown(self: *Engine, stream: StreamHandle, dir: ShutdownDirection, code: u64) void {
    const target = self.liveStream(stream) catch return;
    self.streamEffects(target, target.slot.shutdown(target.index, target.id, dir, code));
}

pub fn closeStream(self: *Engine, stream: StreamHandle, code: u64) void {
    const target = self.liveStream(stream) catch return;
    self.streamEffects(target, target.slot.closeStream(target.index, target.id, code));
}

/// Drains connections with undelivered events in FIFO order. A connection whose events do
/// not fit stays at the head. Per connection: connected, path_changed, stream events, closed.
pub fn pollEvents(self: *Engine, events: []Event) usize {
    const count = self.registry.drainEvents(events);
    if (self.stream_capture) |capture| for (events[0..count]) |event| switch (event) {
        .connected => |connected| {
            const slot = self.registry.liveView(connected.conn).?;
            capture.connected(connected.conn, &connected.peer_id, slot.peer, slot.local, connected.direction);
        },
        .path_changed => |changed| capture.pathChanged(changed.conn, changed.peer, self.registry.liveView(changed.conn).?.local),
        .stream_closed => |closed| capture.streamClosed(closed.stream, closed.reset_code != null),
        .closed => |closed| capture.disconnected(closed.conn),
        else => {},
    };
    return count;
}

/// O(1).
pub fn eventsPending(self: *const Engine) bool {
    return self.registry.eventsPending();
}

/// A flush left connections with output. O(1).
pub fn backlog(self: *const Engine) bool {
    return self.registry.dirtyCount() > 0;
}

/// Earliest timer key in monotonic nanoseconds. O(1).
pub fn nextDeadlineNs(self: *const Engine) ?u64 {
    return self.registry.nextDeadlineNs();
}

pub fn schedule(self: *const Engine, event_capacity: usize) types.Schedule {
    const deadline = self.nextDeadlineNs();
    return .{
        .runnable = self.backlog() or (event_capacity > 0 and self.eventsPending()) or self.registry.releasesPending(),
        .deadline = if (deadline) |ns| .{ .clock = .awake, .raw = .fromNanoseconds(ns) } else null,
    };
}

/// `to` is the local address the datagram was sent to. A datagram for a connection with another
/// local address is dropped: quiche would open a path for it and migrate.
pub fn receive(
    self: *Engine,
    datagram: []u8,
    from: *const Address,
    to: *const Address,
    now: Now,
    out: []u8,
) ReceiveOutcome {
    assert(datagram.len <= out.len);
    assert(self.registry.capacity() > 0);
    if (std.meta.activeTag(to.*) != std.meta.activeTag(from.*)) return .dropped;
    const header = binding.Header.parse(datagram, &self.header_token) catch
        return .dropped;
    if (self.registry.findRoute(&header.dcid)) |slot| {
        if (!self.feed(slot, datagram, from, to, false)) return .dropped;
        return .{ .accepted = self.registry.toHandle(slot) };
    }
    if (header.packet_type == .short) {
        // A peer that changed its connection ID after a rebinding is found by address. Junk
        // from a live peer's address marks nothing.
        const slot = self.registry.slotForPeer(from) orelse
            return .dropped;
        if (!self.feed(slot, datagram, from, to, true)) return .dropped;
        return .{ .accepted = self.registry.toHandle(slot) };
    }
    if (!self.admission_open) return .dropped;
    if (datagram.len < bounds.client_initial_min) {
        return .dropped;
    }
    if (header.packet_type == .version_negotiation or header.version == 0) {
        return .dropped;
    }
    if (!binding.c.quiche_version_is_supported(header.version)) {
        return negotiateVersion(&header, out);
    }
    if (header.packet_type != .initial) return .dropped;
    // RFC 9000 section 7.2 requires at least eight bytes for a new connection's DCID.
    if (header.dcid.len < bounds.initial_dcid_length_min) return .dropped;
    if (!self.registry.canAcceptHandshake(from)) return .dropped;
    if (!retry.isLocal(header.token)) {
        return self.sendRetry(&header, from, now, out);
    }
    const original = retry.validate(&self.retry_key, from, &header.dcid, header.token, now.millis(), self.limits.handshake_timeout_ms) orelse return .dropped;
    const scid = header.dcid.bytes[0..bounds.local_cid_length].*;
    const slot = self.registry.openInbound(&self.tls, &self.config, .{
        .direction = .inbound,
        .original_dcid = original,
        .local = to.*,
        .peer = from.*,
        .scid = scid,
        .expected_peer_id = null,
        .now = now,
    }) orelse return .dropped;
    assert(slot.scid.eql(&header.dcid));
    _ = self.feed(slot, datagram, from, to, false);
    self.rekey(slot, now);
    return .{ .accepted = self.registry.toHandle(slot) };
}

fn sendRetry(self: *Engine, header: *const binding.Header, from: *const Address, now: Now, out: []u8) ReceiveOutcome {
    const bytes = self.connectionId();
    const scid = binding.Cid.fromSlice(&bytes);
    var buffer: [retry.token_max]u8 = undefined;
    const token = retry.mint(&self.retry_key, from, &header.dcid, &scid, now.millis(), &buffer);
    const length = (binding.check(c.quiche_retry(header.scid.slice().ptr, header.scid.len, header.dcid.slice().ptr, header.dcid.len, scid.slice().ptr, scid.len, token.ptr, token.len, header.version, out.ptr, out.len)) catch return .dropped) orelse return .dropped;
    return .{ .retry = out[0..length] };
}

fn negotiateVersion(
    header: *const binding.Header,
    out: []u8,
) ReceiveOutcome {
    const written = binding.check(c.quiche_negotiate_version(
        header.scid.slice().ptr,
        header.scid.len,
        header.dcid.slice().ptr,
        header.dcid.len,
        out.ptr,
        out.len,
    )) catch return .dropped;
    const length = written orelse return .dropped;
    assert(length <= out.len);
    return .{ .version_negotiation = out[0..length] };
}

/// Advances received connections and due timers once, then gathers their stream readiness.
/// Call after the receive batch, before observing events, streams or the next deadline.
/// Sending remains a separate phase and refreshes deadlines after each burst.
pub fn advance(self: *Engine, now: Now) void {
    // Gather due keys before re-keying any connection, including immediately due ones.
    self.visits.timer +|= self.registry.pendDue(now.nanos());

    var visited: usize = 0;
    while (self.registry.nextPending()) |slot| : (visited += 1) {
        assert(visited < self.registry.capacity());
        assert(slot.state == .handshaking or slot.state == .established);
        self.visits.advance +|= 1;
        // Received packets may have replaced the timer represented by the old heap key.
        if (slot.timeoutNs()) |remaining| if (remaining == 0) {
            slot.onTimeout();
            self.visits.timeouts +|= 1;
        };
        if (slot.state == .handshaking and slot.closing == .none and
            now.millis() -| slot.created_ms >= self.handshakeLimitMs(slot))
        {
            const unanswered = slot.direction == .outbound and !slot.answered;
            slot.close(if (unanswered) .dial_unanswered else .handshake_timeout, types.app_error_handshake_timeout);
        }
        if (slot.state == .established and slot.closing == .none and
            now.millis() -| slot.last_send_ms >= self.limits.keep_alive_ms and
            slot.keepAlive())
        {
            slot.last_send_ms = now.millis();
        }
        slot.closeAfterFlight();
        self.refresh(slot);
        slot.collectStreams();
        self.observePath(slot);
        self.registry.markLiveDirty(slot);
        self.rekey(slot, now);
        self.registry.noteEvents(slot);
        // Keep it linked through refresh so establishment cannot enqueue it twice.
        self.registry.finishPending(slot);
    }
}

/// Sends one datagram from the connection, or returns null when quiche has nothing to send.
fn sendOne(self: *Engine, conn: ConnectionHandle, now: Now, out: []u8) ?OutgoingDatagram {
    const slot = self.registry.getSendable(conn) orelse return null;
    const datagram = slot.send(now.millis(), out) catch {
        self.refresh(slot);
        return null;
    };
    if (datagram == null) {
        // The establishing pass acknowledges the server's Handshake flight, and quiche sends that
        // ACK regardless of congestion and then discards the Initial space's bytes in flight.
        // Cubic keeps two datagrams of window and the final flight fits one, so Done means it left.
        slot.flight_pending = false;
        self.refresh(slot);
    }
    return datagram;
}

/// Ends one burst of sendOne calls: refreshes the timer key, then removes a drained
/// connection from dirty or moves an undrained one to its tail. The key adds quiche's
/// remaining time to `now`, so a live clock is read after the burst.
fn finishBurst(self: *Engine, conn: ConnectionHandle, now: Now, drained: bool) void {
    self.visits.flush +|= 1;
    const slot = self.registry.requeueDirty(conn, drained);
    self.rekey(slot, now);
    self.registry.noteEvents(slot);
}

/// One send pass over the dirty connections, round-robin in bursts of `burst_max`. Hold one
/// pass at a time and call `finish` exactly once.
pub fn transmitIterator(self: *Engine, burst_max: u16) TransmitIterator {
    assert(burst_max > 0);
    return .{ .engine = self, .burst_max = burst_max, .single_connection = false };
}

/// A send pass limited to `conn`, one burst. The burst stays open until `finish`, so its timer is
/// keyed after the caller submits the datagrams.
pub fn transmitIteratorFor(self: *Engine, conn: ConnectionHandle, burst_max: u16) TransmitIterator {
    assert(burst_max > 0);
    return .{ .engine = self, .burst_max = burst_max, .single_connection = true, .burst = .{ .conn = conn } };
}

pub const TransmitIterator = struct {
    engine: *Engine,
    burst_max: u16,
    single_connection: bool,
    burst: Burst = .{},

    const Burst = struct {
        conn: ?ConnectionHandle = null,
        count: u16 = 0,
        drained: bool = false,
    };

    /// Next datagram, or null when the pass has nothing left to send.
    /// `now` must be read just before this call: it keys the timer of a burst that ends here.
    pub fn next(self: *TransmitIterator, now: Now, out: []u8) ?Transmit {
        if (self.single_connection) {
            if (self.burst.drained or self.burst.count == self.burst_max) return null;
            return self.sendInBurst(now, out);
        }
        // Each pass returns a datagram or ends a burst. Only the burst open on entry can end
        // without leaving the dirty list, so dirtyCount + 1 passes suffice.
        for (0..self.engine.registry.dirtyCount() + 1) |_| {
            if (self.burst.conn != null) {
                if (self.burst.count < self.burst_max) {
                    if (self.sendInBurst(now, out)) |transmit| return transmit;
                }
                // Either quiche has nothing left for this connection, or its burst hit the limit
                // and it moves to the dirty tail.
                self.endBurst(now);
            }
            self.burst = .{ .conn = self.engine.registry.nextDirty() orelse return null };
        }
        unreachable;
    }

    /// Ends the pass and its open burst.
    pub fn finish(self: *TransmitIterator, now: Now) void {
        if (self.burst.conn != null) self.endBurst(now);
        self.engine.finishFlush(now);
    }

    /// Destination unreachable on an authenticated connection drops the bytes for QUIC loss
    /// recovery. Any other failure fails the connection.
    pub fn reportSendFailure(self: *TransmitIterator, conn: ConnectionHandle, failure: SendFailure) SendFailureOutcome {
        if (failure == .destination_unreachable and self.engine.peerId(conn) != null) return .dropped;
        return if (self.engine.failSend(conn)) .closed else .already_closed;
    }

    fn sendInBurst(self: *TransmitIterator, now: Now, out: []u8) ?Transmit {
        const conn = self.burst.conn.?;
        const datagram = self.engine.sendOne(conn, now, out) orelse {
            self.burst.drained = true;
            return null;
        };
        self.burst.count += 1;
        return .{ .conn = conn, .datagram = datagram };
    }

    fn endBurst(self: *TransmitIterator, now: Now) void {
        self.engine.finishBurst(self.burst.conn.?, now, self.burst.drained);
        self.burst = .{};
    }
};

/// Ends a turn's flush pass. Test builds check the engine invariants here.
fn finishFlush(self: *Engine, now: Now) void {
    if (@import("builtin").is_test or @import("builtin").fuzz) self.checkInvariants(now);
}

pub fn checkInvariants(self: *Engine, now: Now) void {
    self.registry.checkInvariants(now, .{
        .handshake_timeout_ms = self.limits.handshake_timeout_ms,
        .unanswered_dial_timeout_ms = self.limits.unanswered_dial_timeout_ms,
        .keep_alive_ms = self.limits.keep_alive_ms,
    });
}

/// Retires the connections whose close event was delivered by an earlier pollEvents call.
pub fn releaseReported(self: *Engine) void {
    self.registry.releaseReported();
}

/// The earliest deadline among quiche's timers, the handshake limit, keep-alive and a deferred
/// close whose flight left, or null when none is armed.
fn deadlineNs(self: *const Engine, slot: *const Connection, now: Now, native_deadline: ?u64) ?u64 {
    if (slot.state != .handshaking and slot.state != .established) return null;
    var deadline = native_deadline;
    if (slot.closing == .none) {
        const due_ms = if (slot.state == .handshaking)
            slot.created_ms +| self.handshakeLimitMs(slot)
        else
            slot.last_send_ms +| self.limits.keep_alive_ms;
        const due = due_ms *| std.time.ns_per_ms;
        deadline = @min(deadline orelse due, due);
    }
    if (slot.closing == .after_flight and !slot.flight_pending) deadline = @min(deadline orelse now.nanos(), now.nanos());
    return deadline;
}

fn rekey(self: *Engine, slot: *Connection, now: Now) void {
    const live = slot.state == .handshaking or slot.state == .established;
    const remaining = if (live) slot.timeoutNs() else null;
    const native_deadline = if (remaining) |ns| now.nanos() +| ns else null;
    const scheduled = self.deadlineNs(slot, now, native_deadline);
    if (native_deadline) |deadline| assert(scheduled.? <= deadline);
    self.registry.setDeadline(slot, scheduled);
}

fn streamError(err: Connection.Error) StreamError {
    return switch (err) {
        error.UnknownStream => error.UnknownStream,
        error.WouldBlock => error.WouldBlock,
        error.StreamStopped => error.StreamStopped,
        error.StreamLimit => error.StreamLimit,
        error.StreamTableFull => error.StreamTableFull,
        error.NotEstablished => error.NotEstablished,
        else => return error.Transport,
    };
}

fn liveStream(self: *Engine, stream: StreamHandle) StreamError!Stream {
    const slot = self.registry.liveSlot(stream.conn) orelse return error.StaleHandle;
    return streamOn(slot, stream);
}

fn readableStream(self: *Engine, stream: StreamHandle) StreamError!Stream {
    const slot = self.registry.readableSlot(stream.conn) orelse return error.StaleHandle;
    return streamOn(slot, stream);
}

fn streamOn(slot: *Connection, stream: StreamHandle) StreamError!Stream {
    if (!slot.table.matches(stream.slot, stream.id)) return error.UnknownStream;
    assert(stream.slot < bounds.streams_per_connection);
    assert(slot.conn != null);
    return .{ .slot = slot, .index = stream.slot, .id = stream.id };
}

/// Returns false when the datagram was sent to another local address, or when progress was
/// required and quiche neither processed a packet nor started closing.
fn feed(self: *Engine, slot: *Connection, datagram: []u8, from: *const Address, to: *const Address, require_progress: bool) bool {
    assert(datagram.len > 0);
    assert(slot.state != .free);
    if (!to.eql(slot.local)) return false;
    if (slot.state == .closed) return !require_progress;
    const different_source = !from.eql(slot.peer);
    const received_before = if (require_progress or different_source) slot.receivedPackets() else 0;
    const source = binding.SockAddr.fromAddress(from.*);
    const received = if (slot.recv(datagram, &source, &slot.local_sockaddr)) |_| true else |_| false;
    if (different_source and slot.receivedPackets() != received_before) slot.receive_endpoint_known = false;
    if (require_progress and slot.receivedPackets() == received_before and !slot.isFinished()) return false;
    if (received) slot.answered = true;
    // Admission permits must be released before receiving the next Initial in this batch.
    if (slot.state == .handshaking) self.refresh(slot);
    // Address fallback for the next datagram needs the latest validated path.
    self.observePath(slot);
    if (slot.state == .handshaking or slot.state == .established) {
        self.registry.markPending(slot);
        self.registry.markDirty(slot);
    }
    return true;
}

fn observePath(self: *Engine, slot: *Connection) void {
    if (slot.state == .closed or slot.conn == null) return;
    const peer = slot.drainPathEvents() orelse return;
    assert(slot.state != .free);
    if (peer.eql(slot.peer)) return;
    slot.receive_endpoint_known = false;
    slot.peer = peer;
    slot.peer_sockaddr = binding.SockAddr.fromAddress(peer);
    slot.path_changed_pending = peer;
    self.registry.noteEvents(slot);
}

fn refresh(self: *Engine, slot: *Connection) void {
    if (slot.state == .handshaking and slot.isEstablished()) {
        self.registry.establish(slot);
        slot.flight_pending = slot.direction == .outbound;
        slot.learnPeerWindows();
        if (slot.handshake.peer_id) |id| {
            assert(slot.peer_id == null);
            slot.peer_id = id;
            if (slot.expected_peer_id != null and !slot.expected_peer_id.?.eql(&id)) {
                slot.deferClose(.peer_id_mismatch, types.app_error_peer_id_mismatch);
            } else {
                slot.connected_pending = true;
                self.connection_metrics.established[@backingInt(slot.direction)] +|= 1;
                const handle = self.registry.toHandle(slot);
                std.log.scoped(.network_quic).debug("connection_established connection={d}:{d} direction={s} peer={f}", .{ handle.index, handle.generation, @tagName(slot.direction), logging.peer(&id) });
            }
        } else {
            slot.close(.tls_failed, types.app_error_normal);
        }
        if (slot.state == .established and slot.closing != .after_flight) self.registry.markPending(slot);
    }
    if (slot.state != .closed and slot.isFinished()) {
        self.markClosed(slot, slot.closeReason());
    }
    self.registry.noteEvents(slot);
}

/// Logs the pre-close state, so the transition comes after the log line.
fn markClosed(self: *Engine, slot: *Connection, reason: CloseReason) void {
    assert(slot.state == .handshaking or slot.state == .established);
    self.connection_metrics.closed[@backingInt(slot.direction)][@backingInt(reason)] +|= 1;
    const code: u64 = switch (reason) {
        .peer_closed => |closed| closed.code,
        .transport_error => |value| value,
        else => 0,
    };
    const handle = self.registry.toHandle(slot);
    std.log.scoped(.network_quic).debug("connection_closed connection={d}:{d} direction={s} state={s} reason={s} code={d}", .{ handle.index, handle.generation, @tagName(slot.direction), @tagName(slot.state), @tagName(reason), code });
    self.registry.markClosed(slot, reason);
}

comptime {
    assert(bounds.streams_per_connection <= std.math.maxInt(u8) + 1);
}

test {
    _ = Registry;
    _ = Connection;
    _ = retry;
    _ = @import("engine_admission_test.zig");
    _ = @import("engine_close_test.zig");
    _ = @import("engine_handshake_test.zig");
    _ = @import("engine_local_test.zig");
    _ = @import("engine_notifications_test.zig");
    _ = @import("engine_path_test.zig");
    _ = @import("engine_readiness_test.zig");
    _ = @import("engine_stream_test.zig");
    _ = @import("engine_retry_test.zig");
    _ = @import("engine_timer_test.zig");
    _ = @import("engine_transmit_test.zig");
}
