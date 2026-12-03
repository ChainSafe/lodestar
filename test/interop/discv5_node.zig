//! Standalone discv5 node for interoperability tests against other implementations.
//!
//! Usage: discv5_interop_node <ip> <port> [bootnode-enr]
//!
//! Prints the local ENR on stdout, then serves with default protocol and maintenance policy
//! until killed. Every TALKREQ gets an empty TALKRESP, which the spec requires for an unknown
//! protocol. With a bootnode, the node also runs a lookup toward a random target at a fixed
//! interval. Protocol outcomes go to stderr, one `name key=value` line each.

const std = @import("std");
const discv5 = @import("discv5");
const udp = @import("udp");

const CallTable = discv5.CallTable;
const Engine = discv5.Engine;
const Lookup = discv5.Lookup;
const Maintenance = discv5.Maintenance;
const RoutingTable = discv5.RoutingTable;
const Transport = discv5.Transport;
const enr = discv5.identity.enr;
const message = discv5.wire.message;
const types = discv5.types;

const log = std.log.scoped(.discv5_interop);

pub const std_options: std.Options = .{ .log_level = .debug };

const lookup_interval_ms: u64 = 3_000;
const expired_calls_max: usize = 16;
const enr_text_prefix = "enr:";
const enr_text_size_max = enr_text_prefix.len +
    std.base64.url_safe_no_pad.Encoder.calcSize(discv5.wire.constants.enr_size_max) + 1;

const Node = struct {
    transport: Transport,
    maintenance: Maintenance,
    lookup: Lookup,
    lookup_active: bool,
    /// Null without a bootnode: the node then only answers and maintains.
    lookup_due_ms: ?u64,
    candidates: Lookup.Candidates,

    fn step(self: *Node, io: std.Io, expired: []CallTable.Expired) !void {
        const now_ms = try Transport.monotonicMilliseconds(io);
        const probe = try self.transport.startMaintenance(io, &self.maintenance, now_ms);
        if (probe.failure) |err| log.info("probe_unsent now_ms={d} reason={s}", .{ now_ms, @errorName(err) });
        try self.advanceLookup(io, now_ms);

        const result = try discv5.driver.step(&self.transport, io, expired, .{ .deadline = self.deadline() });
        for (expired[0..result.calls_expired]) |call| self.onExpired(&call, result.now_ms);
        switch (result.datagram) {
            .timeout => {},
            .accepted => log.debug("accepted now_ms={d} responses={d} event={s}", .{ result.now_ms, result.standard_responses, @tagName(result.event) }),
            .rejected => |reason| log.info("rejected now_ms={d} reason={s}", .{ result.now_ms, @tagName(reason) }),
        }
        if (result.failure) |failure| {
            log.warn("step_failed now_ms={d} stage={s} cause={s}", .{ result.now_ms, @tagName(failure.stage), @errorName(failure.cause) });
            // A failed step may still hold the request it could not answer, so its event is dropped.
            return if (failure.stage == .process) {} else failure.cause;
        }
        switch (result.event) {
            .none => {},
            .request => |*request| try self.answerTalk(io, request, result.local.?, result.now_ms),
            .response, .failed => self.onCallEvent(&result.event, result.now_ms),
        }
    }

    fn deadline(self: *const Node) ?std.Io.Clock.Timestamp {
        var next_ms = self.maintenance.nextDeadlineMs(&self.transport.engine);
        if (!self.lookup_active) if (self.lookup_due_ms) |due_ms| {
            next_ms = @min(due_ms, next_ms orelse due_ms);
        };
        const ms = next_ms orelse return null;
        return .{ .clock = .awake, .raw = .fromNanoseconds(@as(i96, ms) * std.time.ns_per_ms) };
    }

    fn answerTalk(self: *Node, io: std.Io, request: *const Engine.AuthenticatedRequest, local: types.Address, now_ms: u64) !void {
        const talk = switch (request.message) {
            .talk_request => |talk| talk,
            // Transport answers these itself and returns them only from a failed step.
            .ping, .find_node => unreachable,
        };
        log.info("talk_request now_ms={d} peer={x} protocol={s}", .{ now_ms, request.peer.node_id[0..8], talk.protocol });
        const response: message.Message = .{ .talk_response = .{ .request_id = talk.request_id, .response = &.{} } };
        self.transport.sendResponse(io, request.peer, local, &response, now_ms) catch |err| switch (err) {
            error.DestinationUnreachable => log.info("talk_response_unsent now_ms={d} peer={x}", .{ now_ms, request.peer.node_id[0..8] }),
            else => return err,
        };
    }

    fn onCallEvent(self: *Node, event: *const Engine.Event, now_ms: u64) void {
        const engine = &self.transport.engine;
        var owner: []const u8 = "none";
        if (self.maintenance.onEvent(engine, event, now_ms).consumed) {
            owner = "maintenance";
        } else if (self.lookup_active) {
            const consumption = self.lookup.onEvent(engine, event, now_ms) catch |err| blk: {
                log.warn("lookup_response_rejected now_ms={d} reason={s}", .{ now_ms, @errorName(err) });
                break :blk Engine.Event.Consumption{ .consumed = true };
            };
            if (consumption.consumed) owner = "lookup";
        }
        switch (event.*) {
            .response => |*response| log.info("response now_ms={d} peer={x} kind={s} records={d} owner={s}", .{
                now_ms,
                response.peer.node_id[0..8],
                @tagName(response.matched.response),
                response.node_records.len,
                owner,
            }),
            .failed => |failed| log.info("call_failed now_ms={d} peer={x} reason={s} owner={s}", .{ now_ms, failed.peer.node_id[0..8], @errorName(failed.reason), owner }),
            .none, .request => unreachable,
        }
    }

    fn onExpired(self: *Node, call: *const CallTable.Expired, now_ms: u64) void {
        const engine = &self.transport.engine;
        const owner = if (self.maintenance.onFailure(engine, call.handle, now_ms, .expired))
            "maintenance"
        else if (self.lookup_active and self.lookup.onFailure(engine, call.handle))
            "lookup"
        else
            "none";
        log.info("call_expired now_ms={d} peer={x} owner={s}", .{ now_ms, call.peer.node_id[0..8], owner });
    }

    fn advanceLookup(self: *Node, io: std.Io, now_ms: u64) !void {
        const engine = &self.transport.engine;
        if (!self.lookup_active) {
            if (now_ms < (self.lookup_due_ms orelse return)) return;
            self.lookup_due_ms = now_ms +| lookup_interval_ms;
            var target: types.NodeId = undefined;
            try io.randomSecure(&target);
            var seeds: [Lookup.result_max]RoutingTable.Entry = undefined;
            const closest = engine.closestNodes(&target, &seeds);
            if (closest.len == 0) return;
            try self.lookup.init(&self.candidates, engine.localRecord().node_id, target, closest, self.transport.sockets.mode());
            self.lookup_active = true;
            log.info("lookup_started now_ms={d} target={x} seeds={d}", .{ now_ms, target[0..8], closest.len });
        }
        for (0..Lookup.parallelism) |_| {
            const started = try self.transport.startLookup(io, &self.lookup, now_ms);
            if (started.failure) |err| log.info("query_unsent now_ms={d} reason={s}", .{ now_ms, @errorName(err) });
            if (!started.started) break;
        }
        const reason = self.lookup.finishReason() orelse return;
        var succeeded: usize = 0;
        for (self.candidates[0..self.lookup.candidateCount()]) |*candidate| succeeded += @intFromBool(candidate.state == .succeeded);
        log.info("lookup_finished now_ms={d} reason={s} queries={d} candidates={d} succeeded={d} peers={d}", .{
            now_ms,
            @tagName(reason),
            self.lookup.statistics().queries_started,
            self.lookup.candidateCount(),
            succeeded,
            engine.peerCount(),
        });
        self.lookup_active = false;
        self.lookup_due_ms = now_ms +| lookup_interval_ms;
    }
};

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len < 3 or args.len > 4) {
        log.err("usage: {s} <ip> <port> [bootnode-enr]", .{if (args.len > 0) args[0] else "discv5_interop_node"});
        return error.InvalidArguments;
    }
    const port = try std.fmt.parseInt(u16, args[2], 10);
    const listen = try types.Address.parseIpText(args[1], port);

    var secret: [32]u8 = undefined;
    try io.randomSecure(&secret);
    defer std.crypto.secureZero(u8, &secret);
    const key = try discv5.identity.crypto.keyPairFromSecret(&secret);

    var sockets = try udp.SocketPair.bind(io, .single(listen));
    var sockets_owned = true;
    defer if (sockets_owned) sockets.close(io);
    const record = try enr.Record.create(&key, 1, sockets.localAddress());

    const node = try init.arena.allocator().create(Node);
    try node.transport.init(init.gpa, sockets, key, record, .{});
    sockets_owned = false;
    defer node.transport.deinit(init.gpa, io);
    const now_ms = try Transport.monotonicMilliseconds(io);
    try node.maintenance.init(now_ms, .{}, node.transport.sockets.mode());
    node.lookup_active = false;
    node.lookup_due_ms = null;

    if (args.len == 4) {
        const bootnode = try enr.Record.initText(args[3]);
        const address = bootnode.endpointFor(node.transport.sockets.mode()) orelse return error.BootnodeUnreachable;
        _ = try node.transport.engine.routing.addKnown(&.{ .node_id = bootnode.node_id, .address = address }, &bootnode);
        node.lookup_due_ms = now_ms +| lookup_interval_ms;
    }

    var text: [enr_text_size_max]u8 = undefined;
    @memcpy(text[0..enr_text_prefix.len], enr_text_prefix);
    const encoded = std.base64.url_safe_no_pad.Encoder.encode(text[enr_text_prefix.len..], record.slice());
    text[enr_text_prefix.len + encoded.len] = '\n';
    try std.Io.File.stdout().writeStreamingAll(io, text[0 .. enr_text_prefix.len + encoded.len + 1]);
    log.info("listening now_ms={d} address={f} node_id={x}", .{ now_ms, node.transport.localAddress().toNetwork(), record.node_id });

    var expired: [expired_calls_max]CallTable.Expired = undefined;
    while (true) try node.step(io, &expired);
}
