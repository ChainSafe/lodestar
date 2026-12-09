//! Owns discovery protocol state and bounded datagram I/O. The owner supplies time and received
//! input to advance; the standalone driver owns waiting and clock reads.

const std = @import("std");
const CallTable = @import("CallTable.zig");
const Engine = @import("Engine.zig");
const Lookup = @import("Lookup.zig");
const Maintenance = @import("Maintenance.zig");
const PendingResponse = @import("PendingResponse.zig");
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
response: PendingResponse = .{},
send_buffer: [constants.packet_size_max]u8 = undefined,
receive_buffer: [constants.packet_size_max]u8 = undefined,

pub const InitError = Engine.InitError || std.Io.RandomSecureError;
pub const Error = Engine.Error || SocketPair.DatagramError ||
    SocketPair.SendError || error{
    ClockOutOfRange,
    DestinationUnreachable,
    MissingExpiryStorage,
};

pub const StartResult = struct { started: bool = false, failure: ?Error = null };

pub const FailureStage = enum { coordinator, clock, receive, process };
pub const Failure = struct { stage: FailureStage, cause: Error };

pub const DatagramResult = union(enum) {
    timeout,
    accepted,
    rejected: types.RejectReason,
};

pub const AdvanceResult = struct {
    now_ms: u64 = 0,
    event: Engine.Event = .none,
    datagram: DatagramResult = .timeout,
    /// The local address the processed datagram was sent to. Replies leave from it.
    local: ?types.Address = null,
    calls_expired: usize = 0,
    standard_responses: u8 = 0,
    cancelled: bool = false,
    failure: ?Failure = null,
};

pub const Input = SocketPair.DatagramError!?SocketPair.Datagram;

const Transport = @This();

/// Takes ownership of bound sockets on success.
pub fn init(self: *Transport, allocator: std.mem.Allocator, io: std.Io, sockets: SocketPair, key: KeyPair, record: enr.Record, config: Engine.Config) InitError!void {
    var seed: [std.Random.DefaultCsprng.secret_seed_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &seed);
    try std.Io.randomSecure(io, &seed);
    self.* = .{ .engine = undefined, .sockets = sockets };
    try self.engine.init(allocator, key, record, config, &seed);
}

pub fn deinit(self: *Transport, allocator: std.mem.Allocator, io: std.Io) void {
    self.engine.deinit(allocator);
    self.sockets.close(io);
    self.* = undefined;
}

/// Encodes and sends one request immediately. A failed send cancels the call, so no unsent
/// request lingers.
pub fn startCall(
    self: *Transport,
    io: std.Io,
    peer: types.Endpoint,
    record: *const enr.Record,
    request: *const message.Message,
    now_ms: u64,
) Error!CallTable.Handle {
    const started = try self.engine.startCall(
        peer,
        record,
        request,
        now_ms,
        &self.send_buffer,
    );
    self.transmit(io, peer.address, null, self.send_buffer[0..started.packet_length]) catch |err| {
        const cancelled = self.engine.calls.cancel(started.handle);
        std.debug.assert(cancelled);
        return err;
    };
    return started.handle;
}

pub fn startLookup(self: *Transport, io: std.Io, lookup: *Lookup, now_ms: u64) (Error || Lookup.Error)!StartResult {
    const started = try lookup.startNext(&self.engine, &self.send_buffer, self.engine.randomRequestId(), now_ms) orelse return .{};
    self.transmit(io, started.peer.address, null, self.send_buffer[0..started.call.packet_length]) catch |err| {
        const released = if (err == error.DestinationUnreachable)
            lookup.onFailure(&self.engine, started.call.handle)
        else
            lookup.onLocalFailure(&self.engine, started.call.handle);
        std.debug.assert(released);
        return .{ .started = true, .failure = err };
    };
    return .{ .started = true };
}

pub fn startMaintenance(self: *Transport, io: std.Io, maintenance: *Maintenance, now_ms: u64) (Error || Maintenance.Error)!StartResult {
    const started = try maintenance.startNext(&self.engine, &self.send_buffer, self.engine.randomRequestId(), now_ms) orelse return .{};
    self.transmit(io, started.peer.address, null, self.send_buffer[0..started.call.packet_length]) catch |err| {
        const failed = maintenance.onFailure(&self.engine, started.call.handle, now_ms, .local);
        std.debug.assert(failed);
        return .{ .started = true, .failure = err };
    };
    return .{ .started = true };
}

pub fn sendResponse(
    self: *Transport,
    io: std.Io,
    peer: types.Endpoint,
    from: ?types.Address,
    response: *const message.Message,
    now_ms: u64,
) Error!void {
    const packet_length = try self.engine.sendResponse(
        &self.send_buffer,
        peer,
        response,
        now_ms,
    );
    try self.transmit(io, peer.address, from, self.send_buffer[0..packet_length]);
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

/// Reads at most one datagram without waiting. Input bytes borrow receive_buffer until the next
/// receive. Pass this result to advance even on failure, so expiry delivery still progresses.
pub fn receive(self: *Transport, io: std.Io, ready: *[2]bool) Input {
    return self.sockets.receiveReadyDatagram(io, &self.receive_buffer, ready);
}

/// Expires once at the supplied time, then processes input and sends standard replies. Consume
/// every result, including failures, before the next advance; events borrow protocol scratch.
pub fn advance(self: *Transport, io: std.Io, now_ms: u64, expired_calls: []CallTable.Expired, input: Input) Error!AdvanceResult {
    if (expired_calls.len == 0) return error.MissingExpiryStorage;
    var result: AdvanceResult = .{ .now_ms = now_ms };
    const expired = self.engine.expire(now_ms, expired_calls);
    result.calls_expired = expired;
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
        else => {
            recordFailure(&result, err, .receive);
            return result;
        },
    };
    if (datagram) |packet| self.processDatagram(io, packet, &result) catch |err| {
        recordFailure(&result, err, .process);
    };
    return result;
}

fn recordFailure(result: *AdvanceResult, err: Error, stage: FailureStage) void {
    result.cancelled = result.cancelled or err == error.Canceled;
    if (result.failure != null) return;
    result.failure = .{ .cause = err, .stage = stage };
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
    result.datagram = .accepted;
    result.local = datagram.to;
    result.event = accepted.event;
    const packet = self.send_buffer[0..accepted.packet_length];
    if (accepted.call) |handle| {
        std.debug.assert(packet.len > 0 and accepted.event == .none);
        // An unsent handshake fails its call now, so the owner records a local failure rather
        // than a remote timeout later. A local fault still fails the step.
        const sent = self.reply(io, datagram.from, datagram.to, packet) catch |err| {
            result.event = self.engine.failCall(handle, error.HandshakeUnsent);
            return err;
        };
        if (!sent) result.event = self.engine.failCall(handle, error.HandshakeUnsent);
        return;
    }
    if (packet.len > 0) _ = try self.reply(io, datagram.from, datagram.to, packet);
    result.event = try self.handleEvent(io, accepted.event, datagram.to, result);
}

fn handleEvent(
    self: *Transport,
    io: std.Io,
    event: Engine.Event,
    local: types.Address,
    result: *AdvanceResult,
) Error!Engine.Event {
    const request = switch (event) {
        .request => |request| request,
        else => return event,
    };
    switch (request.message) {
        .talk_request => return event,
        .ping, .find_node => {},
    }
    try self.engine.prepareStandardResponse(&request, &self.response);
    for (0..types.findnode_response_packets_max) |_| {
        const packet_length = try self.engine.encodeNextStandardResponse(
            &self.send_buffer,
            &self.response,
            result.now_ms,
        ) orelse break;
        // The destination refuses the remaining fragments too.
        if (!try self.reply(io, request.peer.address, local, self.send_buffer[0..packet_length])) return .none;
        result.standard_responses += 1;
    }
    std.debug.assert(self.response.complete());
    return .none;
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

pub fn monotonicMilliseconds(io: std.Io) error{ClockOutOfRange}!u64 {
    const nanos = std.Io.Clock.awake.now(io).nanoseconds;
    if (nanos < 0) return error.ClockOutOfRange;
    const millis = @divTrunc(nanos, std.time.ns_per_ms);
    if (millis > std.math.maxInt(u64)) return error.ClockOutOfRange;
    return @intCast(millis);
}

comptime {
    std.debug.assert(@sizeOf(Transport) <= 32 * 1_024);
}

test {
    _ = @import("transport_test.zig");
    _ = @import("transport_socket_test.zig");
    _ = @import("transport_source_test.zig");
}
