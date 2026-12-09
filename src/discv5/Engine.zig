//! The Engine applies protocol policy over the channel, call table, and routing table. It is
//! single-threaded, so callers serialize entry and supply time and entropy.

const std = @import("std");
const CallTable = @import("CallTable.zig");
const Channel = @import("Channel.zig");
const crypto = @import("identity/crypto.zig");
const enr = @import("identity/enr.zig");
const RoutingTable = @import("RoutingTable.zig");
const PendingResponse = @import("PendingResponse.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const SessionStore = @import("SessionStore.zig");
const Admission = @import("Admission.zig");

config: Config,
channel: Channel,
calls: CallTable,
routing: RoutingTable,
admission: Admission,

pub const Error = CallTable.Error || Channel.Error || RoutingTable.Error || error{
    ClockOverflow,
    HandshakeUnsent,
    RecordAdmissionLimited,
    SessionRequired,
    UnexpectedChallenge,
};

pub const InitError = Channel.InitError || CallTable.InitError || RoutingTable.InitError;

pub const StartEntropy = Channel.SealEntropy;
pub const ChallengeEntropy = Channel.ChallengeEntropy;
pub const HandshakeEntropy = Channel.HandshakeEntropy;

pub const StartResult = struct {
    handle: CallTable.Handle,
    packet_length: u16,
};

pub const OutboundCall = struct {
    call: StartResult,
    peer: types.Endpoint,
};

pub const Request = union(enum) {
    ping: message.Ping,
    find_node: message.FindNode,
    talk_request: message.TalkRequest,
};

pub const AuthenticatedRequest = struct {
    peer: types.Endpoint,
    message: Request,
    /// The ENR update the handshake carried, if it carried one.
    record: ?enr.Record,
};

pub const AuthenticatedResponse = struct {
    peer: types.Endpoint,
    matched: CallTable.Matched,
    record: ?enr.Record,
    /// The validated records at requested distances, in NODES order. They borrow scratch.
    node_records: []const enr.Record,
};

pub const Event = union(enum) {
    none,
    request: AuthenticatedRequest,
    response: AuthenticatedResponse,
    failed: Failed,

    pub const Consumption = struct {
        consumed: bool = false,
        /// Copies the owner's known record before a terminal response releases its state.
        /// The authenticated endpoint remains in the response event.
        responder: ?enr.Record = null,
    };
};

pub const Failed = struct {
    handle: CallTable.Handle,
    peer: types.Endpoint,
    reason: Error,
};

pub const Accepted = struct {
    packet_length: u16 = 0,
    /// The call whose handshake the packet carries. A host that cannot send it fails the call
    /// with `failCall`.
    call: ?CallTable.Handle = null,
    event: Event = .none,
};

/// Invalid input and admission pressure arrive as `rejected`. Errors are local failures.
pub const Outcome = union(enum) {
    accepted: Accepted,
    rejected: types.RejectReason,
};

pub const PendingChallenge = struct {
    peer: types.Endpoint,
    request_nonce: [constants.nonce_size]u8,
};

pub const PendingHandshake = struct {
    from: types.Address,
    request_nonce: [constants.nonce_size]u8,
    /// The unmasked 63-byte WHOAREYOU packet, which both sides use as the key agreement salt.
    challenge_data: [constants.whoareyou_packet_size]u8,
    enr_sequence: u64,
};

/// Result of classifying and admitting one inbound datagram. Only paths that require fresh
/// randomness suspend and return a continuation for `finishChallenge` or `finishHandshake`.
pub const ReceiveStep = union(enum) {
    done: Outcome,
    needs_challenge: PendingChallenge,
    needs_handshake: PendingHandshake,
};

pub const Scratch = struct {
    channel: Channel.Scratch = .{},
    message_decode: message.DecodeScratch = .{},
    node_records: [types.findnode_result_max]enr.Record = undefined,
    node_ids: [types.findnode_result_max]types.NodeId = undefined,
};

pub const Config = struct {
    session_capacity: usize = 1_024,
    /// Ceiling; storage is derived from the challenge admission rate and timeout.
    challenge_capacity: usize = SessionStore.challenge_capacity_max,
    call_capacity: usize = 64,
    request_timeout_ms: u64 = 1_000,
    challenge_timeout_ms: u64 = 1_000,
    session_idle_timeout_ms: u64 = 86_400_000,
};

const Engine = @This();

pub fn init(
    self: *Engine,
    allocator: std.mem.Allocator,
    local_key: crypto.KeyPair,
    local_record: enr.Record,
    config: Config,
) InitError!void {
    if (config.request_timeout_ms == 0) return error.InvalidTimeout;
    // The clamp below would hide an oversized ceiling from the session store's own check.
    if (config.challenge_capacity > SessionStore.challenge_capacity_max) return error.InvalidCapacity;
    const challenge_capacity: usize = @intCast(@min(
        config.challenge_capacity,
        Admission.global_quota.maximumDuring(config.challenge_timeout_ms),
    ));
    try self.channel.init(allocator, local_key, local_record, .{
        .session_capacity = config.session_capacity,
        .challenge_capacity = challenge_capacity,
        .challenge_timeout_ms = config.challenge_timeout_ms,
        .session_idle_timeout_ms = config.session_idle_timeout_ms,
    });
    errdefer self.channel.deinit(allocator);
    try self.calls.init(allocator, config.call_capacity);
    errdefer self.calls.deinit(allocator);
    try self.routing.init(allocator, local_record.node_id);
    errdefer self.routing.deinit(allocator);
    self.admission = try Admission.init(allocator);
    self.config = config;
}

pub fn deinit(self: *Engine, allocator: std.mem.Allocator) void {
    self.admission.deinit(allocator);
    self.routing.deinit(allocator);
    self.calls.deinit(allocator);
    self.channel.deinit(allocator);
    self.* = undefined;
}

pub fn localRecord(self: *const Engine) *const enr.Record {
    return &self.channel.local_record;
}

pub fn nextDeadlineMs(self: *const Engine) ?u64 {
    const calls = self.calls.nextDeadlineMs();
    const channel = self.channel.nextDeadlineMs();
    return if (calls) |value| @min(value, channel orelse value) else channel;
}

/// Encodes, seals, and registers one request. The packet in `out` is the caller's to send, and
/// on failure nothing is registered.
pub fn startCall(
    self: *Engine,
    peer: types.Endpoint,
    remote_record: *const enr.Record,
    request: *const message.Message,
    now_ms: u64,
    entropy: *const StartEntropy,
    out: []u8,
) Error!StartResult {
    if (!std.mem.eql(u8, &peer.node_id, &remote_record.node_id))
        return error.InvalidRemoteRecord;
    const deadline_ms = try deadline(now_ms, self.config.request_timeout_ms);
    const handle = self.calls.begin(
        peer,
        &remote_record.public_key,
        request,
        deadline_ms,
        try self.channel.requestCapacity(peer),
    ) catch |err| switch (err) {
        // The request would fit an established session but not a handshake packet.
        error.RequestTooLarge => return if (self.channel.sessions.hasSession(peer))
            err
        else
            error.SessionRequired,
        else => return err,
    };
    errdefer {
        const cancelled = self.calls.cancel(handle);
        std.debug.assert(cancelled);
    }
    const plaintext = self.calls.requestBytes(handle).?;
    const sealed = try self.channel.seal(out, peer, plaintext, entropy, now_ms);
    try self.calls.markSent(handle, &sealed.nonce, deadline_ms);
    return .{ .handle = handle, .packet_length = sealed.packet_length };
}

/// Encode and encrypt an outgoing message.
///
/// Returns the length of the encrypted packet.
pub fn sendResponse(
    self: *Engine,
    out: []u8,
    peer: types.Endpoint,
    response: *const message.Message,
    now_ms: u64,
    entropy: *const StartEntropy,
) Error!u16 {
    switch (response.*) {
        .pong, .nodes, .talk_response => {},
        else => return error.UnexpectedResponse,
    }
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const plaintext = try response.encode(&plaintext_buffer);
    const sealed = try self.channel.sealEstablished(out, peer, plaintext, entropy, now_ms);
    return sealed.packet_length;
}

/// Stages the PONG or NODES reply to a request. `request` must not be a TALKREQ, which is the
/// host's to answer through `sendResponse`.
pub fn prepareStandardResponse(
    self: *const Engine,
    request: *const AuthenticatedRequest,
    response: *PendingResponse,
) Error!void {
    switch (request.message) {
        .ping => |ping| response.preparePong(
            request.peer,
            ping.request_id,
            self.channel.local_record.sequence,
        ),
        .find_node => |find_node| {
            const records = try self.routing.findNodes(
                &self.channel.local_record,
                request.peer.address,
                find_node.distances,
                &response.records,
            );
            response.prepareNodes(request.peer, find_node.request_id, records.len);
        },
        .talk_request => unreachable,
    }
}

pub fn encodeNextStandardResponse(
    self: *Engine,
    out: []u8,
    response: *PendingResponse,
    now_ms: u64,
    entropy: *const StartEntropy,
) Error!?u16 {
    var raw_records: PendingResponse.RawRecords = undefined;
    const message_response = response.next(&raw_records) orelse return null;
    const packet_length = try self.sendResponse(
        out,
        response.peer,
        &message_response,
        now_ms,
        entropy,
    );
    response.advance();
    return packet_length;
}

/// Decodes and processes one inbound datagram in a single pass. Established ordinary packets
/// authenticate before packet/response admission and never request entropy. Only a new WHOAREYOU
/// challenge or a matched WHOAREYOU recovery returns a continuation requiring caller entropy.
/// `out` receives at most one immediate reply (a resent WHOAREYOU); standard responses are staged
/// separately.
pub fn receive(
    self: *Engine,
    raw: []const u8,
    from: types.Address,
    now_ms: u64,
    scratch: *Scratch,
    out: []u8,
) Error!ReceiveStep {
    const decoded = self.channel.decode(raw, &scratch.channel) catch {
        if (!self.admitDatagram(&from, now_ms)) return .{ .done = .{ .rejected = .admission_limited } };
        return .{ .done = .{ .rejected = .malformed_packet } };
    };
    return switch (decoded.form) {
        .message => |ordinary| blk: {
            if (self.channel.openOrdinary(&decoded, from, now_ms, &scratch.channel)) |authenticated|
                break :blk .{ .done = try toOutcome(self.receiveAuthenticated(authenticated, now_ms, scratch)) };
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .done = .{ .rejected = .admission_limited } };
            const peer: types.Endpoint = .{ .node_id = ordinary.source_id, .address = from };
            if (try self.channel.resendChallenge(out, peer, now_ms)) |packet_length|
                break :blk .{ .done = .{ .accepted = .{ .packet_length = packet_length } } };
            const entry = self.routing.get(&peer.node_id);
            const share: Admission.ChallengeShare = if (entry != null and entry.?.peer.eql(&peer)) .routed else .open;
            if (!self.admission.allowChallenge(share, &from, now_ms))
                break :blk .{ .done = .{ .rejected = .admission_limited } };
            break :blk .{ .needs_challenge = .{
                .peer = peer,
                .request_nonce = decoded.static_header.nonce,
            } };
        },
        .whoareyou => |who| blk: {
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .done = .{ .rejected = .admission_limited } };
            const matched = self.calls.matchChallenge(from, &decoded.static_header.nonce, now_ms) catch |err|
                break :blk .{ .done = .{ .rejected = rejectReason(err) orelse return err } };
            if (matched == null)
                break :blk .{ .done = .{ .rejected = .unexpected_challenge } };
            break :blk .{ .needs_handshake = .{
                .from = from,
                .request_nonce = decoded.static_header.nonce,
                .challenge_data = decoded.associated_data[0..constants.whoareyou_packet_size].*,
                .enr_sequence = who.enr_sequence,
            } };
        },
        .handshake => |authdata| blk: {
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .done = .{ .rejected = .admission_limited } };
            const peer: types.Endpoint = .{ .node_id = authdata.source_id, .address = from };
            if (!self.channel.hasLiveChallenge(peer, now_ms))
                break :blk .{ .done = .{ .rejected = .unexpected_handshake } };
            if (!self.admission.allow(.handshake, &from, now_ms))
                break :blk .{ .done = .{ .rejected = .admission_limited } };
            break :blk .{ .done = switch (self.channel.receiveHandshake(&decoded, from, now_ms, &scratch.channel)) {
                .authenticated => |authenticated| try toOutcome(self.receiveAuthenticated(authenticated, now_ms, scratch)),
                .rejected => |reason| .{ .rejected = reason },
            } };
        },
    };
}

/// Completes a `.needs_challenge` step from `receive` with caller-supplied challenge entropy.
pub fn finishChallenge(
    self: *Engine,
    pending: PendingChallenge,
    entropy: *const ChallengeEntropy,
    now_ms: u64,
    out: []u8,
) Error!Outcome {
    const entry = self.routing.get(&pending.peer.node_id);
    const packet_length = try self.channel.challenge(
        out,
        pending.peer,
        &pending.request_nonce,
        if (entry) |known| .{ .sequence = known.record.sequence, .public_key = known.record.public_key } else null,
        entropy,
        now_ms,
    );
    return .{ .accepted = .{ .packet_length = packet_length } };
}

/// Completes a `.needs_handshake` step from `receive` with caller-supplied handshake entropy.
pub fn finishHandshake(
    self: *Engine,
    pending: PendingHandshake,
    entropy: *const HandshakeEntropy,
    now_ms: u64,
    out: []u8,
) Error!Outcome {
    return toOutcome(self.recoverCall(pending, entropy, now_ms, out));
}

fn admitDatagram(self: *Engine, from: *const types.Address, now_ms: u64) bool {
    const stage: Admission.Stage = if (self.calls.expectsResponseFrom(from, now_ms)) .response else .packet;
    return self.admission.allow(stage, from, now_ms);
}

/// Expires calls, challenges, and sessions. Every call expiry is returned to its host owner in
/// `expired_calls`, and their count is the result.
pub fn expire(
    self: *Engine,
    now_ms: u64,
    expired_calls: []CallTable.Expired,
) usize {
    _ = self.channel.expire(now_ms);
    return self.calls.expire(now_ms, expired_calls);
}

/// Cancels a live call that cannot proceed and reports the failure to its owner.
pub fn failCall(self: *Engine, handle: CallTable.Handle, reason: Error) Event {
    const peer = self.calls.endpoint(handle) orelse unreachable;
    const cancelled = self.calls.cancel(handle);
    std.debug.assert(cancelled);
    return .{ .failed = .{ .handle = handle, .peer = peer, .reason = reason } };
}

pub fn confirmPeer(
    self: *Engine,
    peer: *const types.Endpoint,
    record: *const enr.Record,
    now_ms: u64,
) RoutingTable.Error!RoutingTable.PutResult {
    return self.routing.upsertVerified(peer, record, now_ms);
}

fn receiveAuthenticated(
    self: *Engine,
    authenticated: Channel.Authenticated,
    now_ms: u64,
    scratch: *Scratch,
) Error!Outcome {
    const decoded = try message.Message.decode(
        authenticated.plaintext,
        &scratch.message_decode,
    );
    const event = try self.dispatch(
        authenticated.peer,
        decoded,
        authenticated.record,
        now_ms,
        scratch,
        &authenticated.nonce,
    );
    self.routeAuthenticated(authenticated.peer, authenticated.record, now_ms, event == .response);
    // Persist hints before Transport consumes standard requests; no host event forwarding
    // is needed, and a busy maintenance controller cannot lose the advertisement.
    switch (decoded) {
        .ping => |ping| self.routing.noteEnrSequence(&authenticated.peer, ping.enr_sequence),
        .pong => |pong| self.routing.noteEnrSequence(&authenticated.peer, pong.enr_sequence),
        else => {},
    }
    return .{ .accepted = .{ .event = event } };
}

fn recoverCall(
    self: *Engine,
    pending: PendingHandshake,
    entropy: *const HandshakeEntropy,
    now_ms: u64,
    out: []u8,
) Error!Outcome {
    const handle = (try self.calls.acceptChallenge(
        pending.from,
        &pending.request_nonce,
        now_ms,
    )) orelse return error.UnexpectedChallenge;
    const peer = self.calls.endpoint(handle) orelse unreachable;
    const packet_length = self.recoverAcceptedCall(handle, peer, pending, entropy, now_ms, out) catch |err| {
        return .{ .accepted = .{ .event = self.failCall(handle, err) } };
    };
    return .{ .accepted = .{ .packet_length = packet_length, .call = handle } };
}

fn recoverAcceptedCall(
    self: *Engine,
    handle: CallTable.Handle,
    peer: types.Endpoint,
    pending: PendingHandshake,
    entropy: *const HandshakeEntropy,
    now_ms: u64,
    out: []u8,
) Error!u16 {
    const remote_public_key = self.calls.remotePublicKey(handle).?;
    const plaintext = self.calls.requestBytes(handle).?;
    const deadline_ms = try deadline(now_ms, self.config.request_timeout_ms);
    // Reserve the nonce before encoding so a collision cannot leave a session behind for a
    // cancelled call.
    try self.calls.markSent(
        handle,
        &Channel.handshakeNonce(entropy),
        deadline_ms,
    );
    const sealed = try self.channel.answerChallenge(out, .{
        .peer = peer,
        .remote_public_key = &remote_public_key,
        .plaintext = plaintext,
        .challenge_data = &pending.challenge_data,
        .enr_sequence = pending.enr_sequence,
        .entropy = entropy,
        .now_ms = now_ms,
    });
    return sealed.packet_length;
}

fn dispatch(
    self: *Engine,
    peer: types.Endpoint,
    decoded: message.Message,
    record: ?enr.Record,
    now_ms: u64,
    scratch: *Scratch,
    nonce: *const [constants.nonce_size]u8,
) Error!Event {
    return switch (decoded) {
        .ping => |ping| requestEvent(peer, .{ .ping = ping }, record),
        .find_node => |find_node| requestEvent(peer, .{ .find_node = find_node }, record),
        .talk_request => |talk| requestEvent(peer, .{ .talk_request = talk }, record),
        .pong, .nodes, .talk_response => self.dispatchResponse(
            peer,
            decoded,
            record,
            now_ms,
            scratch,
            nonce,
        ),
    };
}

fn dispatchResponse(
    self: *Engine,
    peer: types.Endpoint,
    decoded: message.Message,
    record: ?enr.Record,
    now_ms: u64,
    scratch: *Scratch,
    nonce: *const [constants.nonce_size]u8,
) Error!Event {
    const handle = try self.calls.match(peer, &decoded, now_ms);
    try self.calls.checkResponseNonce(handle, nonce);
    var filtered = decoded;
    const parsed_records = switch (decoded) {
        .nodes => |nodes| blk: {
            var count: usize = 0;
            for (nodes.enrs) |raw| {
                scratch.node_ids[count] = enr.Record.unverifiedNodeId(raw) catch continue;
                // Only verified records enter the prefix: an invalid record must not
                // suppress a later valid record claiming the same identity.
                const selected = try self.calls.selectNodes(handle, scratch.node_ids[0 .. count + 1]);
                if (!selected.isSet(count)) continue;
                if (!self.admission.allowRecords(&peer.address, 1, now_ms)) {
                    if (count == 0) return error.RecordAdmissionLimited;
                    break;
                }
                scratch.node_records[count] = enr.Record.init(raw) catch continue;
                scratch.message_decode.enrs[count] = raw;
                count += 1;
            }
            filtered.nodes.enrs = scratch.message_decode.enrs[0..count];
            break :blk scratch.node_records[0..count];
        },
        else => &.{},
    };
    const match_result = try self.calls.accept(
        handle,
        &filtered,
        scratch.node_ids[0..parsed_records.len],
        nonce,
    );
    std.debug.assert(match_result.accepted_nodes.count() == parsed_records.len);
    return .{ .response = .{
        .peer = peer,
        .matched = match_result.matched,
        .record = record,
        .node_records = parsed_records,
    } };
}

fn routeAuthenticated(
    self: *Engine,
    peer: types.Endpoint,
    supplied_record: ?enr.Record,
    now_ms: u64,
    responded: bool,
) void {
    const record = supplied_record orelse
        (self.routing.get(&peer.node_id) orelse return).record;
    _ = (if (responded)
        self.routing.upsertVerified(&peer, &record, now_ms)
    else
        self.routing.upsertContact(&peer, &record)) catch return;
}

fn toOutcome(result: Error!Outcome) Error!Outcome {
    return result catch |err| .{ .rejected = rejectReason(err) orelse return err };
}

fn rejectReason(err: Error) ?types.RejectReason {
    return switch (err) {
        error.RecordAdmissionLimited => .record_admission_limited,
        error.InvalidMessage,
        error.UnsupportedMessage,
        error.InvalidEncoding,
        error.Overflow,
        error.UnexpectedType,
        => .malformed_message,
        error.InvalidSignature,
        error.InvalidPublicKey,
        error.InvalidRemoteRecord,
        => .invalid_record,
        error.UnexpectedChallenge, error.HandshakeAttempted => .unexpected_challenge,
        error.UnknownCall,
        error.CallExpired,
        error.RequestIdMismatch,
        error.UnexpectedResponse,
        => .unsolicited_response,
        error.InvalidResponseCount, error.InvalidNodeCount => .invalid_response,
        error.DuplicateResponse => .duplicate_response,
        else => null,
    };
}

fn requestEvent(peer: types.Endpoint, request: Request, record: ?enr.Record) Event {
    return .{ .request = .{ .peer = peer, .message = request, .record = record } };
}

fn deadline(now_ms: u64, timeout_ms: u64) Error!u64 {
    std.debug.assert(timeout_ms != 0);
    return std.math.add(u64, now_ms, timeout_ms) catch error.ClockOverflow;
}

comptime {
    std.debug.assert(@sizeOf(Engine) <= 1_152);
}

test {
    _ = @import("engine_schedule_test.zig");
    _ = @import("engine_test.zig");
}
