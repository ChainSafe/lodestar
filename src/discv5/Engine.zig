//! A single-threaded Engine that applies protocol policy over the channel, active calls,
//! routing table, revalidation, lookup, and external address voting.

const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const AddressVotes = @import("AddressVotes.zig");
const Channel = @import("Channel.zig");
const crypto = @import("identity/crypto.zig");
const enr = @import("identity/enr.zig");
const Lookup = @import("Lookup.zig");
const RoutingTable = @import("RoutingTable.zig");
const OutboundResponse = @import("OutboundResponse.zig");
const Revalidation = @import("Revalidation.zig");
const types = @import("types.zig");
const constants = @import("wire/constants.zig");
const message = @import("wire/message.zig");
const SessionStore = @import("SessionStore.zig");
const packet = @import("wire/packet.zig");
const Admission = @import("Admission.zig");

config: Config,
ip_mode: types.Mode,
channel: Channel,
calls: ActiveCalls,
routing: RoutingTable,
revalidation: Revalidation,
/// Active iterative FINDNODE walk, or null when a lookup is not running (for example once peer
/// demand is met, during lookup cooldowns, or on responder-only nodes).
lookup: ?Lookup,
/// Pre-allocated candidate buffer reused across lookups so `Engine` stays small on the stack and
/// `startLookup` does not allocate.
lookup_candidates: *Lookup.Candidates,
/// Tallies peer-reported external IP/port votes from PONGs to discover our public endpoint behind
/// NAT. Null when the node uses a static external address or disables automatic ENR IP updates.
votes: ?*AddressVotes,
admission: Admission,
csprng: std.Random.DefaultCsprng,

pub const CallSource = ActiveCalls.Source;
pub const Response = ActiveCalls.Response;
pub const LookupFilter = Lookup.Filter;
pub const LookupResult = Lookup.Result;
pub const AddressVotesPolicy = AddressVotes.Policy;

pub const Error = ActiveCalls.Error || Channel.Error || RoutingTable.Error || error{
    ClockOverflow,
    HandshakeUnsent,
    LookupActive,
    RecordAdmissionLimited,
    SessionRequired,
    UnexpectedChallenge,
};

pub const InitError = Channel.InitError || ActiveCalls.InitError || RoutingTable.InitError;

pub const StartResult = struct {
    handle: ActiveCalls.Handle,
    packet_length: u16,
};

pub const OutboundCall = struct {
    handle: ActiveCalls.Handle,
    peer: types.Endpoint,
    source: CallSource,
    packet_length: u16,
};

pub const OutboundItem = union(enum) {
    call: OutboundCall,
    lookup_finished: LookupResult,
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
    source: CallSource,
    matched: ActiveCalls.Matched,
    /// The responder's record, updated by any newer ENR carried in the handshake.
    record: enr.Record,
    /// The validated records at requested distances, in NODES order. They borrow scratch.
    node_records: []const enr.Record,
    external_address: ?types.Address = null,
};

pub const Event = union(enum) {
    none,
    request: AuthenticatedRequest,
    response: AuthenticatedResponse,
    failed: Failed,
};

pub const Failed = struct {
    handle: ActiveCalls.Handle,
    peer: types.Endpoint,
    source: CallSource,
    reason: Error,
};

pub const Accepted = struct {
    packet_length: u16 = 0,
    /// The call whose handshake the packet carries. A host that cannot send it fails the call
    /// with `failCall`.
    call: ?ActiveCalls.Handle = null,
    event: Event = .none,
};

/// Invalid input and admission pressure arrive as `rejected`. Errors are local failures.
pub const Outcome = union(enum) {
    accepted: Accepted,
    rejected: types.RejectReason,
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
    call_timeout_ms: u64 = 1_000,
    challenge_timeout_ms: u64 = 1_000,
    session_idle_timeout_ms: u64 = 86_400_000,
    ip_mode: ?types.Mode = null,
    address_votes: [2]AddressVotesPolicy = .{ .{}, .{} },
};

const Engine = @This();

/// Production seeds must be uniformly random, secret, and independently generated for each Engine.
pub fn init(
    self: *Engine,
    allocator: std.mem.Allocator,
    local_key: crypto.KeyPair,
    local_record: enr.Record,
    config: Config,
    seed: *const [std.Random.DefaultCsprng.secret_seed_length]u8,
) InitError!void {
    if (config.call_timeout_ms == 0) return error.InvalidTimeout;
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
    errdefer self.admission.deinit(allocator);
    self.lookup_candidates = try allocator.create(Lookup.Candidates);
    errdefer allocator.destroy(self.lookup_candidates);
    var votes: ?*AddressVotes = null;
    if (config.address_votes[0].enabled or config.address_votes[1].enabled) {
        const allocated = try allocator.create(AddressVotes);
        allocated.init(config.address_votes);
        votes = allocated;
    }
    self.votes = votes;
    self.revalidation = .{};
    self.lookup = null;
    self.ip_mode = config.ip_mode orelse .dual;
    self.config = config;
    self.csprng = .init(seed.*);
}

pub fn deinit(self: *Engine, allocator: std.mem.Allocator) void {
    if (self.votes) |votes| allocator.destroy(votes);
    allocator.destroy(self.lookup_candidates);
    self.admission.deinit(allocator);
    self.routing.deinit(allocator);
    self.calls.deinit(allocator);
    self.channel.deinit(allocator);
    std.crypto.secureZero(u8, std.mem.asBytes(&self.csprng));
    self.* = undefined;
}

pub fn localRecord(self: *const Engine) *const enr.Record {
    return &self.channel.local_record;
}

pub fn randomRequestId(self: *Engine) message.RequestId {
    var bytes: [8]u8 = undefined;
    self.csprng.random().bytes(&bytes);
    return message.RequestId.init(&bytes) catch unreachable;
}

pub fn nextDeadlineMs(self: *const Engine) u64 {
    if (self.lookup) |*lookup| {
        if (lookup.needsPoll(&self.calls)) return 0;
    }
    var next = self.revalidation.nextDeadlineMs();
    if (self.calls.nextDeadlineMs()) |value| next = @min(next, value);
    if (self.channel.sessions.nextDeadlineMs()) |value| next = @min(next, value);
    return next;
}

/// Seeds and starts an iterative FINDNODE lookup from the closest entries in routing.
/// Returns 0 without starting if the routing table holds no seeds.
pub fn startLookup(
    self: *Engine,
    target: types.NodeId,
    filter: ?LookupFilter,
    query_limit: ?u16,
) Error!usize {
    if (self.lookup != null) return error.LookupActive;
    var seeds: [Lookup.result_max]RoutingTable.Node = undefined;
    const closest = self.routing.closest(&target, &seeds);
    if (closest.len == 0) return 0;
    var operation: Lookup = undefined;
    operation.init(
        self.lookup_candidates,
        self.localRecord().node_id,
        target,
        closest,
        self.ip_mode,
    );
    operation.filter = filter;
    if (query_limit) |limit| operation.query_limit = limit;
    self.lookup = operation;
    return closest.len;
}

/// Cancels the active lookup and its in-flight calls, returning its final summary.
pub fn cancelLookup(self: *Engine) ?LookupResult {
    var lookup = &(self.lookup orelse return null);
    lookup.cancel(&self.calls);
    const finished = lookup.result();
    self.lookup = null;
    return finished;
}

/// Emits the next due revalidation or lookup call into `out`, or the finished lookup summary.
pub fn pollOutbound(self: *Engine, now_ms: u64, out: []u8) Error!?OutboundItem {
    if (try self.revalidation.startNext(self, out, self.randomRequestId(), now_ms)) |call| {
        return .{ .call = call };
    }
    if (self.lookup) |*lookup| {
        if (try lookup.startNext(self, out, self.randomRequestId(), now_ms)) |call| {
            return .{ .call = call };
        }
        if (lookup.isFinished()) {
            const finished = lookup.result();
            self.lookup = null;
            return .{ .lookup_finished = finished };
        }
    }
    return null;
}

/// Encodes, seals, and registers one direct request. The packet in `out` is the caller's to send,
/// and on failure nothing is registered.
pub fn startCall(
    self: *Engine,
    peer: types.Endpoint,
    remote_record: *const enr.Record,
    request: *const message.Message,
    now_ms: u64,
    out: []u8,
) Error!StartResult {
    return self.startCallFrom(.direct, peer, remote_record, request, now_ms, out);
}

pub fn startCallFrom(
    self: *Engine,
    source: CallSource,
    peer: types.Endpoint,
    remote_record: *const enr.Record,
    request: *const message.Message,
    now_ms: u64,
    out: []u8,
) Error!StartResult {
    if (!std.mem.eql(u8, &peer.node_id, &remote_record.node_id))
        return error.InvalidRemoteRecord;
    const deadline_ms = try deadline(now_ms, self.config.call_timeout_ms);
    const handle = self.calls.begin(
        source,
        peer,
        remote_record,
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
    const sealed = try self.channel.seal(out, peer, plaintext, self.csprng.random(), now_ms);
    try self.calls.markSent(handle, &sealed.nonce, deadline_ms);
    return .{ .handle = handle, .packet_length = sealed.packet_length };
}

/// Encode and encrypt an outgoing message.
///
/// Returns the length of the encrypted packet.
pub fn encodeResponse(
    self: *Engine,
    out: []u8,
    peer: types.Endpoint,
    response: *const message.Message,
    now_ms: u64,
) Error!u16 {
    switch (response.*) {
        .pong, .nodes, .talk_response => {},
        else => return error.UnexpectedResponse,
    }
    var plaintext_buffer: [constants.ordinary_plaintext_size_max]u8 = undefined;
    const plaintext = try response.encode(&plaintext_buffer);
    const sealed = try self.channel.sealEstablished(out, peer, plaintext, self.csprng.random(), now_ms);
    return sealed.packet_length;
}

/// Stages the reply to `request`. A TALKREQ gets the empty TALKRESP the spec requires for an
/// unsupported protocol, since this node supports none.
pub fn prepareResponse(
    self: *const Engine,
    request: *const AuthenticatedRequest,
    response: *OutboundResponse,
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
        .talk_request => |talk| response.prepareTalkResponse(request.peer, talk.request_id),
    }
}

pub fn encodeNextResponse(
    self: *Engine,
    out: []u8,
    response: *OutboundResponse,
    now_ms: u64,
) Error!?u16 {
    var raw_records: OutboundResponse.RawRecords = undefined;
    const message_response = response.next(&raw_records) orelse return null;
    const packet_length = try self.encodeResponse(
        out,
        response.peer,
        &message_response,
        now_ms,
    );
    response.advance();
    return packet_length;
}

/// Decodes and processes one inbound datagram. Established ordinary packets authenticate before
/// packet/response admission. `out` receives at most one immediate challenge or handshake reply;
/// responses are staged separately.
pub fn receive(
    self: *Engine,
    raw: []const u8,
    from: types.Address,
    now_ms: u64,
    scratch: *Scratch,
    out: []u8,
) Error!Outcome {
    const decoded = self.channel.decode(raw, &scratch.channel) catch {
        if (!self.admitDatagram(&from, now_ms)) return .{ .rejected = .admission_limited };
        return .{ .rejected = .malformed_packet };
    };
    return switch (decoded.form) {
        .message => |ordinary| blk: {
            if (self.channel.openOrdinary(&decoded, from, now_ms, &scratch.channel)) |authenticated|
                break :blk try toOutcome(self.receiveAuthenticated(authenticated, now_ms, scratch));
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .rejected = .admission_limited };
            const peer: types.Endpoint = .{ .node_id = ordinary.source_id, .address = from };
            if (try self.channel.resendChallenge(out, peer, now_ms)) |packet_length|
                break :blk .{ .accepted = .{ .packet_length = packet_length } };
            const entry = self.routing.get(&peer.node_id);
            const share: Admission.ChallengeShare = if (entry != null and entry.?.peer.eql(&peer)) .routed else .open;
            if (!self.admission.allowChallenge(share, &from, now_ms))
                break :blk .{ .rejected = .admission_limited };
            const packet_length = try self.channel.challenge(
                out,
                peer,
                &decoded.static_header.nonce,
                if (entry) |known| .{ .sequence = known.record.sequence, .public_key = known.record.public_key } else null,
                self.csprng.random(),
                now_ms,
            );
            break :blk .{ .accepted = .{ .packet_length = packet_length } };
        },
        .whoareyou => |who| blk: {
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .rejected = .admission_limited };
            break :blk try toOutcome(self.recoverCall(from, &decoded, who.enr_sequence, now_ms, out));
        },
        .handshake => |authdata| blk: {
            if (!self.admitDatagram(&from, now_ms))
                break :blk .{ .rejected = .admission_limited };
            const challenge = self.channel.liveChallenge(.{ .node_id = authdata.source_id, .address = from }, now_ms) orelse
                break :blk .{ .rejected = .unexpected_handshake };
            if (!self.admission.allow(.handshake, &from, now_ms))
                break :blk .{ .rejected = .admission_limited };
            break :blk switch (self.channel.receiveHandshake(&decoded, challenge, now_ms, &scratch.channel)) {
                .authenticated => |authenticated| try toOutcome(self.receiveAuthenticated(authenticated, now_ms, scratch)),
                .rejected => |reason| .{ .rejected = reason },
            };
        },
    };
}

fn admitDatagram(self: *Engine, from: *const types.Address, now_ms: u64) bool {
    const stage: Admission.Stage = if (self.calls.expectsResponseFrom(from, now_ms)) .response else .packet;
    return self.admission.allow(stage, from, now_ms);
}

/// Expires challenges, sessions, and calls, releasing expired calls to their sources internally.
pub fn expire(self: *Engine, now_ms: u64) usize {
    _ = self.channel.sessions.expireChallenges(now_ms);
    _ = self.channel.sessions.expireSessions(now_ms);
    var total: usize = 0;
    var expired: [16]ActiveCalls.Expired = undefined;
    for (0..ActiveCalls.capacity_max / expired.len + 1) |_| {
        const count = self.calls.expire(now_ms, &expired);
        if (count == 0) break;
        for (expired[0..count]) |*call| self.releaseCall(call.source, call.handle);
        total += count;
    }
    return total;
}

/// Releases an outbound call that failed to transmit.
pub fn onSendFailure(self: *Engine, handle: ActiveCalls.Handle, local_fault: bool) void {
    const call_source = self.calls.source(handle) orelse return;
    const cancelled = self.calls.cancel(handle);
    std.debug.assert(cancelled);
    if (local_fault and call_source == .revalidation) {
        const released = self.revalidation.onLocalFailure(handle);
        std.debug.assert(released);
        return;
    }
    self.releaseCall(call_source, handle);
}

/// Cancels a live call that cannot proceed and reports the failure to its source.
pub fn failCall(self: *Engine, handle: ActiveCalls.Handle, reason: Error) Failed {
    const peer = self.calls.endpoint(handle) orelse unreachable;
    const call_source = self.calls.source(handle) orelse unreachable;
    const cancelled = self.calls.cancel(handle);
    std.debug.assert(cancelled);
    self.releaseCall(call_source, handle);
    return .{ .handle = handle, .peer = peer, .source = call_source, .reason = reason };
}

fn releaseCall(self: *Engine, source: CallSource, handle: ActiveCalls.Handle) void {
    switch (source) {
        .direct => {},
        .lookup => {
            const released = self.lookup.?.onFailure(handle);
            std.debug.assert(released);
        },
        .revalidation => {
            const released = self.revalidation.onFailure(self, handle);
            std.debug.assert(released);
        },
    }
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
    return .{ .accepted = .{ .event = event } };
}

fn recoverCall(
    self: *Engine,
    from: types.Address,
    decoded: *const packet.Packet,
    enr_sequence: u64,
    now_ms: u64,
    out: []u8,
) Error!Outcome {
    const deadline_ms = try deadline(now_ms, self.config.call_timeout_ms);
    const handle = (try self.calls.acceptChallenge(
        from,
        &decoded.static_header.nonce,
        now_ms,
        deadline_ms,
    )) orelse return error.UnexpectedChallenge;
    const peer = self.calls.endpoint(handle) orelse unreachable;
    const remote_record = self.calls.remoteRecord(handle).?;
    const plaintext = self.calls.requestBytes(handle).?;
    const sealed = self.channel.answerChallenge(out, .{
        .peer = peer,
        .remote_public_key = &remote_record.public_key,
        .plaintext = plaintext,
        .challenge_data = decoded.associated_data[0..constants.whoareyou_packet_size],
        .enr_sequence = enr_sequence,
        .random = self.csprng.random(),
        .now_ms = now_ms,
    }) catch |err| {
        return .{ .accepted = .{ .event = .{ .failed = self.failCall(handle, err) } } };
    };
    return .{ .accepted = .{ .packet_length = sealed.packet_length, .call = handle } };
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
        .ping => |ping| {
            self.routeContact(peer, record);
            return requestEvent(peer, .{ .ping = ping }, record);
        },
        .find_node => |find_node| {
            self.routeContact(peer, record);
            return requestEvent(peer, .{ .find_node = find_node }, record);
        },
        .talk_request => |talk| {
            self.routeContact(peer, record);
            return requestEvent(peer, .{ .talk_request = talk }, record);
        },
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

    const verified_record = if (record) |updated|
        if (updated.sequence > match_result.remote_record.sequence) updated else match_result.remote_record
    else
        match_result.remote_record;
    _ = self.routing.upsertVerified(&peer, &verified_record, now_ms) catch {};

    var external_address: ?types.Address = null;
    if (match_result.matched.response == .pong) {
        if (self.votes) |votes| {
            // Only peers we discovered and added as outgoing entries vote on our external address.
            if (self.routing.get(&peer.node_id)) |entry| {
                if (entry.direction == .outgoing) {
                    external_address = votes.observe(&peer, &match_result.matched.response.pong, now_ms);
                }
            }
        }
    }

    switch (match_result.source) {
        .direct => {},
        .lookup => self.lookup.?.onResponse(
            match_result.matched.handle,
            peer.address,
            parsed_records,
            match_result.matched.terminal,
        ),
        .revalidation => switch (match_result.matched.response) {
            .pong => |pong| self.revalidation.onPingResponse(
                self,
                match_result.matched.handle,
                pong,
            ),
            .nodes => self.revalidation.onEnrResponse(
                self,
                match_result.matched.handle,
                &peer,
                match_result.matched.terminal,
                parsed_records,
                now_ms,
            ),
            .talk_response => unreachable,
        },
    }

    return .{ .response = .{
        .peer = peer,
        .source = match_result.source,
        .matched = match_result.matched,
        .record = verified_record,
        .node_records = parsed_records,
        .external_address = external_address,
    } };
}

fn routeContact(
    self: *Engine,
    peer: types.Endpoint,
    supplied_record: ?enr.Record,
) void {
    const record = supplied_record orelse
        (self.routing.get(&peer.node_id) orelse return).record;
    _ = self.routing.upsertContact(&peer, &record) catch {};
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
    std.debug.assert(@sizeOf(Engine) <= 2_048);
}

test {
    _ = @import("engine_schedule_test.zig");
    _ = @import("engine_test.zig");
}
