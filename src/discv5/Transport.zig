//! Owns discovery protocol state and bounded datagram I/O. The owner supplies time and received
//! input to advance; the standalone driver owns waiting and clock reads.

const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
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
    DestinationUnreachable,
    MissingExpiryStorage,
};

pub const StartResult = struct { started: bool = false, failure: ?Error = null };

pub const FailureStage = enum { receive, process };
pub const Failure = struct { stage: FailureStage, cause: Error };

pub const TalkRequest = struct {
    peer: types.Endpoint,
    message: message.TalkRequest,
    /// The local address it arrived on. The response leaves from it.
    to: types.Address,
};

pub const Accepted = union(enum) {
    /// This node challenged the sender or answered its challenge.
    handshake,
    /// A PING or FINDNODE, answered with this many packets.
    answered: u8,
    /// For the owner to answer with `sendResponse`.
    talk_request: TalkRequest,
    response: Engine.AuthenticatedResponse,
    /// The sender's challenge was valid but could not be answered, which ends the call it was for.
    call_failed: Engine.Failed,
};

pub const DatagramResult = union(enum) {
    /// No datagram was judged: none arrived, or a failure came first.
    none,
    rejected: types.RejectReason,
    accepted: Accepted,
};

pub const AdvanceResult = struct {
    now_ms: u64 = 0,
    expired_calls: []const ActiveCalls.Expired = &.{},
    datagram: DatagramResult = .none,
    /// A local fault that cut the step short. The other fields hold what happened before it.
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
) Error!ActiveCalls.Handle {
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

/// Steps the protocol once: the owner calls this each loop turn with the current time and at most
/// one received datagram. Expires timed-out requests, processes the datagram and sends its replies.
pub fn advance(self: *Transport, io: std.Io, now_ms: u64, expired_calls_out: []ActiveCalls.Expired, input: Input) Error!AdvanceResult {
    if (expired_calls_out.len == 0) return error.MissingExpiryStorage;
    var result: AdvanceResult = .{
        .now_ms = now_ms,
        .expired_calls = expired_calls_out[0..self.engine.expire(now_ms, expired_calls_out)],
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
        else => {
            result.failure = .{ .stage = .receive, .cause = err };
            return result;
        },
    };
    if (datagram) |packet| self.processDatagram(io, packet, &result) catch |err| {
        result.failure = .{ .stage = .process, .cause = err };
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
            result.datagram = .{ .accepted = .{ .call_failed = self.engine.failCall(handle, error.HandshakeUnsent) } };
            return err;
        };
        result.datagram = .{ .accepted = if (sent) .handshake else .{ .call_failed = self.engine.failCall(handle, error.HandshakeUnsent) } };
        return;
    }
    std.debug.assert((packet.len > 0) == (accepted.event == .none));
    switch (accepted.event) {
        .none => {
            result.datagram = .{ .accepted = .handshake };
            _ = try self.reply(io, datagram.from, datagram.to, packet);
        },
        .request => |*request| switch (request.message) {
            .talk_request => |talk| result.datagram = .{ .accepted = .{ .talk_request = .{
                .peer = request.peer,
                .message = talk,
                .to = datagram.to,
            } } },
            .ping, .find_node => {
                result.datagram = .{ .accepted = .{ .answered = 0 } };
                try self.sendStandardResponse(io, request, datagram.to, result.now_ms, &result.datagram.accepted.answered);
            },
        },
        .response => |response| result.datagram = .{ .accepted = .{ .response = response } },
        .failed => |failed| result.datagram = .{ .accepted = .{ .call_failed = failed } },
    }
}

fn sendStandardResponse(
    self: *Transport,
    io: std.Io,
    request: *const Engine.AuthenticatedRequest,
    to: types.Address,
    now_ms: u64,
    sent: *u8,
) Error!void {
    try self.engine.prepareStandardResponse(request, &self.response);
    for (0..types.findnode_response_packets_max) |_| {
        const packet_length = try self.engine.encodeNextStandardResponse(
            &self.send_buffer,
            &self.response,
            now_ms,
        ) orelse break;
        // The destination refuses the remaining fragments too.
        if (!try self.reply(io, request.peer.address, to, self.send_buffer[0..packet_length])) return;
        sent.* += 1;
    }
    std.debug.assert(self.response.complete());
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

pub fn monotonicMilliseconds(io: std.Io) u64 {
    return @intCast(@divTrunc(std.Io.Clock.awake.now(io).nanoseconds, std.time.ns_per_ms));
}

comptime {
    std.debug.assert(@sizeOf(Transport) <= 32 * 1_024);
}

test {
    _ = @import("transport_test.zig");
    _ = @import("transport_socket_test.zig");
    _ = @import("transport_source_test.zig");
}
