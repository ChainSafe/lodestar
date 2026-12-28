//! Binds `Engine` to a `udp.SocketPair` and reusable packet buffers (`Engine.Scratch`,
//! `OutboundResponse`, send/receive buffers).
//!
//! Performs non-blocking UDP sends and receives, never sleeping or reading the clock. On each
//! event-loop turn, the caller reads a datagram with `receive` and passes it with the current
//! monotonic timestamp to `advance` (or uses `driver.step` for a standalone loop).
const std = @import("std");
const Engine = @import("Engine.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const enr = @import("identity/enr.zig");
const SocketPair = @import("udp").SocketPair;
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const KeyPair = @import("identity/crypto.zig").KeyPair;

engine: Engine,
sockets: SocketPair,
send_drops: SocketPair.SendDrops = .{},
scratch: Engine.Scratch = .{},
response: OutboundResponse = undefined,
send_buffer: [constants.packet_size_max]u8 = undefined,
receive_buffer: [constants.packet_size_max]u8 = undefined,

const outbound_poll_max: usize = 300;

pub const InitError = Engine.InitError || std.Io.RandomSecureError;
pub const Error = Engine.Error || SocketPair.DatagramError ||
    SocketPair.SendError || error{
    DestinationUnreachable,
};

pub const FailureStage = enum { receive, process, outbound };
pub const Failure = struct { stage: FailureStage, cause: Error };

pub const Response = struct {
    peer: types.Endpoint,
    source: Engine.CallSource,
    response: Engine.Response,
    terminal: bool,
    /// The responder's record, updated by any newer ENR carried in the handshake.
    record: enr.Record,
    /// The validated records at requested distances, in NODES order. Valid until the next
    /// `advance` call.
    node_records: []const enr.Record,
    external_address: ?types.Address = null,
};

pub const Failed = struct {
    peer: types.Endpoint,
    source: Engine.CallSource,
    reason: Error,
};

pub const Accepted = union(enum) {
    /// This node challenged the sender or answered its challenge.
    handshake,
    /// An authenticated request.
    request,
    response: Response,
    /// The sender's challenge was valid but could not be answered, which ends the call it was for.
    call_failed: Failed,
};

pub const DatagramResult = union(enum) {
    /// No datagram was judged: none arrived, or a failure came first.
    none,
    rejected: types.RejectReason,
    accepted: Accepted,
};

pub const AdvanceResult = struct {
    now_ms: u64 = 0,
    expired_calls: usize = 0,
    datagram: DatagramResult = .none,
    lookup_finished: ?Engine.LookupResult = null,
    /// The first local fault. A receive fault other than cancellation still drains outbound; any
    /// other fault ends the step. The other fields hold what happened before it.
    failure: ?Failure = null,
};

pub const Input = SocketPair.DatagramError!?SocketPair.Datagram;

const Transport = @This();

/// Takes ownership of bound sockets on success.
pub fn init(self: *Transport, allocator: std.mem.Allocator, io: std.Io, sockets: SocketPair, key: KeyPair, record: enr.Record, config: Engine.Config) InitError!void {
    var seed: [std.Random.DefaultCsprng.secret_seed_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &seed);
    try std.Io.randomSecure(io, &seed);
    var engine_config = config;
    if (config.ip_mode) |mode| std.debug.assert(sockets.mode() == .dual or sockets.mode() == mode);
    engine_config.ip_mode = config.ip_mode orelse sockets.mode();
    self.* = .{ .engine = undefined, .sockets = sockets };
    try self.engine.init(allocator, key, record, engine_config, &seed);
}

pub fn deinit(self: *Transport, allocator: std.mem.Allocator, io: std.Io) void {
    self.engine.deinit(allocator);
    self.sockets.close(io);
    self.* = undefined;
}

/// Encodes and sends one direct request immediately. A failed send cancels the call, so no unsent
/// request lingers.
pub fn startCall(
    self: *Transport,
    io: std.Io,
    peer: types.Endpoint,
    record: *const enr.Record,
    request: *const message.Message,
    now_ms: u64,
) Error!void {
    const started = try self.engine.startCall(
        peer,
        record,
        request,
        now_ms,
        &self.send_buffer,
    );
    self.transmit(io, peer.address, null, self.send_buffer[0..started.packet_length]) catch |err| {
        self.engine.onSendFailure(started.handle, err != error.DestinationUnreachable);
        return err;
    };
}

pub fn startLookup(
    self: *Transport,
    target: types.NodeId,
    filter: ?Engine.LookupFilter,
    query_limit: ?u16,
) Engine.Error!usize {
    return self.engine.startLookup(target, filter, query_limit);
}

pub fn cancelLookup(self: *Transport) ?Engine.LookupResult {
    return self.engine.cancelLookup();
}

/// Sends all outbound calls currently due from Engine.
fn drainOutbound(self: *Transport, io: std.Io, now_ms: u64, result: *AdvanceResult) Error!void {
    for (0..outbound_poll_max) |_| {
        const item = (try self.engine.pollOutbound(now_ms, &self.send_buffer)) orelse return;
        switch (item) {
            .call => |call| {
                self.transmit(io, call.peer.address, null, self.send_buffer[0..call.packet_length]) catch |err| {
                    const local_fault = err != error.DestinationUnreachable;
                    self.engine.onSendFailure(call.handle, local_fault);
                    if (local_fault) return err;
                };
            },
            .lookup_finished => |finished| {
                std.debug.assert(result.lookup_finished == null);
                result.lookup_finished = finished;
            },
        }
    }
    unreachable;
}

/// Failures tied to the destination collapse into `DestinationUnreachable`. A reply passes the
/// local address its request arrived on as `from`; a request passes null.
pub fn transmit(
    self: *Transport,
    io: std.Io,
    destination: types.Address,
    from: ?types.Address,
    bytes: []const u8,
) Error!void {
    return self.sockets.sendTo(io, destination, from, bytes, constants.packet_size_max) catch |err| {
        if (SocketPair.SendDrops.Reason.fromError(err)) |reason| self.send_drops.add(reason, bytes.len);
        std.log.scoped(.network_discovery).debug("discovery_send_failed endpoint={any} bytes={d} reason={s}", .{ destination, bytes.len, @errorName(err) });
        return if (SocketPair.destinationUnreachable(err)) error.DestinationUnreachable else err;
    };
}

/// Reads at most one datagram without waiting. The returned payload slices into `receive_buffer`
/// and is valid until the next `receive` call. Pass this result to `advance` even on failure, so
/// expiry and outbound still progress.
pub fn receive(self: *Transport, io: std.Io, ready: *[2]bool) Input {
    return self.sockets.receiveReadyDatagram(io, &self.receive_buffer, ready);
}

/// Steps the protocol once: the owner calls this each loop turn with the current time and at most
/// one received datagram. Expires timed-out requests, processes the datagram, sends its replies and
/// drains outbound revalidation and lookup packets.
pub fn advance(self: *Transport, io: std.Io, now_ms: u64, input: Input) Error!AdvanceResult {
    var result: AdvanceResult = .{
        .now_ms = now_ms,
        .expired_calls = self.engine.expire(now_ms),
    };
    const datagram = input catch |err| switch (err) {
        error.Timeout => null,
        error.InvalidSourceAddress, error.InvalidDestinationAddress => blk: {
            result.datagram = .{ .rejected = .malformed_packet };
            break :blk null;
        },
        error.DatagramTooLarge => blk: {
            result.datagram = .{ .rejected = .oversized_datagram };
            break :blk null;
        },
        error.Canceled => {
            result.failure = .{ .stage = .receive, .cause = err };
            return result;
        },
        else => blk: {
            result.failure = .{ .stage = .receive, .cause = err };
            break :blk null;
        },
    };
    if (datagram) |packet| self.processDatagram(io, packet, &result) catch |err| {
        result.failure = .{ .stage = .process, .cause = err };
        return result;
    };
    self.drainOutbound(io, now_ms, &result) catch |err| {
        if (result.failure == null) result.failure = .{ .stage = .outbound, .cause = err };
    };
    return result;
}

fn processDatagram(
    self: *Transport,
    io: std.Io,
    datagram: SocketPair.Datagram,
    result: *AdvanceResult,
) Error!void {
    const outcome = try self.engine.receive(datagram.bytes, datagram.from, result.now_ms, &self.scratch, &self.send_buffer);
    const accepted = switch (outcome) {
        .accepted => |accepted| accepted,
        .rejected => |reason| {
            result.datagram = .{ .rejected = reason };
            return;
        },
    };
    const packet = self.send_buffer[0..accepted.packet_length];
    if (accepted.call) |handle| {
        std.debug.assert(packet.len > 0 and accepted.event == .none);
        // An unsent handshake fails its call now, so the owner records a local failure rather
        // than a remote timeout later. A local fault still fails the step.
        const sent = self.reply(io, datagram.from, datagram.to, packet) catch |err| {
            result.datagram = .{ .accepted = .{ .call_failed = toFailed(self.engine.failCall(handle, error.HandshakeUnsent, true)) } };
            return err;
        };
        result.datagram = .{ .accepted = if (sent) .handshake else .{ .call_failed = toFailed(self.engine.failCall(handle, error.HandshakeUnsent, false)) } };
        return;
    }
    std.debug.assert((packet.len > 0) == (accepted.event == .none));
    switch (accepted.event) {
        .none => {
            result.datagram = .{ .accepted = .handshake };
            _ = try self.reply(io, datagram.from, datagram.to, packet);
        },
        .request => |*request| {
            result.datagram = .{ .accepted = .request };
            try self.sendResponse(io, request, datagram.to, result.now_ms);
        },
        .response => |response| result.datagram = .{ .accepted = .{ .response = toResponse(response) } },
        .failed => |failed| result.datagram = .{ .accepted = .{ .call_failed = toFailed(failed) } },
    }
}

fn toResponse(response: Engine.AuthenticatedResponse) Response {
    return .{
        .peer = response.peer,
        .source = response.source,
        .response = response.matched.response,
        .terminal = response.matched.terminal,
        .record = response.record,
        .node_records = response.node_records,
        .external_address = response.external_address,
    };
}

fn toFailed(failed: Engine.Failed) Failed {
    return .{
        .peer = failed.peer,
        .source = failed.source,
        .reason = failed.reason,
    };
}

fn sendResponse(
    self: *Transport,
    io: std.Io,
    request: *const Engine.AuthenticatedRequest,
    to: types.Address,
    now_ms: u64,
) Error!void {
    self.engine.prepareResponse(request, &self.response);
    for (0..self.response.packetCount()) |index| {
        const packet_length = try self.engine.encodeResponsePacket(
            &self.send_buffer,
            &self.response,
            @intCast(index),
            now_ms,
        );
        // The destination refuses the remaining fragments too.
        if (!try self.reply(io, request.peer.address, to, self.send_buffer[0..packet_length])) return;
    }
}

/// Sends a packet this step produced and returns false when its destination refuses it. The
/// refusal fails only that destination: a requester retries a dropped reply.
fn reply(self: *Transport, io: std.Io, destination: types.Address, from: types.Address, bytes: []const u8) Error!bool {
    self.transmit(io, destination, from, bytes) catch |err| switch (err) {
        error.DestinationUnreachable => return false,
        else => return err,
    };
    return true;
}

comptime {
    std.debug.assert(@sizeOf(Transport) <= 32 * 1_024);
}

test {
    _ = @import("transport_test.zig");
    _ = @import("transport_socket_test.zig");
    _ = @import("transport_source_test.zig");
}
