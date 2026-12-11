//! Standalone discv5 node for interoperability tests against other implementations.
//!
//! Usage: discv5_interop_node <ip>[,<ip6>] <port> [bootnode-enr] [secret-key]
//!
//! Prints the local ENR on stdout, then serves with default protocol and revalidation policy
//! until killed. A second address binds both families on the same port number. The secret key
//! is 64 hex digits and random when absent. Every TALKREQ gets an empty TALKRESP, which the
//! spec requires for an unknown protocol. With a bootnode, the node also runs a lookup toward a
//! random target at a fixed interval. Protocol outcomes go to stderr, one `name key=value` line
//! each. A `routing` line follows every step that changed how many peers the table holds or how
//! many of them are verified.

const std = @import("std");
const discv5 = @import("discv5");
const udp = @import("udp");

const ActiveCalls = discv5.ActiveCalls;
const AddressVotes = discv5.AddressVotes;
const Engine = discv5.Engine;
const Lookup = discv5.Lookup;
const Revalidation = discv5.Revalidation;
const RoutingTable = discv5.RoutingTable;
const Transport = discv5.Transport;
const enr = discv5.identity.enr;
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
    revalidation: Revalidation,
    votes: AddressVotes,
    lookup: Lookup,
    lookup_active: bool,
    bootnode: ?enr.Record,
    /// Null without a bootnode: the node then only answers and maintains.
    lookup_due_ms: ?u64,
    candidates: Lookup.Candidates,
    peers_logged: usize,
    verified_logged: usize,

    fn step(self: *Node, io: std.Io, expired: []ActiveCalls.Expired) !void {
        const now_ms = Transport.monotonicMilliseconds(io);
        self.logRouting(now_ms);
        const probe = try self.transport.startRevalidation(io, &self.revalidation, now_ms);
        if (probe.failure) |err| log.info("probe_unsent now_ms={d} reason={s}", .{ now_ms, @errorName(err) });
        try self.advanceLookup(io, now_ms);

        const result = try discv5.driver.step(&self.transport, io, expired, .{ .deadline = self.deadline() });
        for (result.expired_calls) |call| self.onExpired(&call, result.now_ms);
        switch (result.datagram) {
            .none => {},
            .rejected => |reason| log.info("rejected now_ms={d} reason={s}", .{ result.now_ms, @tagName(reason) }),
            .accepted => |*accepted| {
                log.debug("accepted now_ms={d} outcome={s}", .{ result.now_ms, @tagName(accepted.*) });
                switch (accepted.*) {
                    .handshake, .answered => {},
                    .response => |*response| self.onResponse(response, result.now_ms),
                    .call_failed => |*failed| self.onCallFailed(failed, result.now_ms),
                }
            },
        }
        if (result.failure) |failure| {
            log.warn("step_failed now_ms={d} stage={s} cause={s}", .{ result.now_ms, @tagName(failure.stage), @errorName(failure.cause) });
            if (failure.stage != .process or failure.cause == error.Canceled) return failure.cause;
        }
    }

    fn logRouting(self: *Node, now_ms: u64) void {
        var cursor: usize = 0;
        var entries = self.transport.engine.routing.iterator(&cursor);
        var verified: usize = 0;
        while (entries.next()) |entry| verified += @intFromBool(entry.last_verified_ms != null);
        const peers = self.transport.engine.routing.count();
        if (peers == self.peers_logged and verified == self.verified_logged) return;
        self.peers_logged = peers;
        self.verified_logged = verified;
        log.info("routing now_ms={d} peers={d} verified={d}", .{ now_ms, peers, verified });
    }

    fn deadline(self: *const Node) ?std.Io.Clock.Timestamp {
        var ms = self.revalidation.nextDeadlineMs();
        if (!self.lookup_active) if (self.lookup_due_ms) |due_ms| {
            ms = @min(due_ms, ms);
        };
        return .{ .clock = .awake, .raw = .fromNanoseconds(@as(i96, ms) * std.time.ns_per_ms) };
    }

    fn onResponse(self: *Node, response: *const Engine.AuthenticatedResponse, now_ms: u64) void {
        const engine = &self.transport.engine;
        const owner = if (self.revalidation.onResponse(engine, response, now_ms).consumed)
            "revalidation"
        else if (self.lookup_active and self.lookup.onResponse(engine, response, now_ms).consumed)
            "lookup"
        else
            "none";
        log.info("response now_ms={d} peer={x} kind={s} records={d} terminal={} owner={s}", .{
            now_ms,
            response.peer.node_id[0..8],
            @tagName(response.matched.response),
            response.node_records.len,
            response.matched.terminal,
            owner,
        });
        if (response.matched.response != .pong) return;
        // Members that only contacted us could all share one operator, so only peers we found vote.
        const entry = engine.routing.get(&response.peer.node_id) orelse return;
        if (entry.direction != .outgoing) return;
        if (self.votes.observe(&response.peer, &response.matched.response.pong, now_ms)) |address| {
            log.info("external_address now_ms={d} address={f}", .{ now_ms, address.toNetwork() });
        }
    }

    fn onCallFailed(self: *Node, failed: *const Engine.Failed, now_ms: u64) void {
        const engine = &self.transport.engine;
        const owner = if (self.revalidation.onFailure(engine, failed.handle))
            "revalidation"
        else if (self.lookup_active and self.lookup.onFailure(engine, failed.handle))
            "lookup"
        else
            "none";
        log.info("call_failed now_ms={d} peer={x} reason={s} owner={s}", .{ now_ms, failed.peer.node_id[0..8], @errorName(failed.reason), owner });
    }

    fn onExpired(self: *Node, call: *const ActiveCalls.Expired, now_ms: u64) void {
        const engine = &self.transport.engine;
        const owner = if (self.revalidation.onFailure(engine, call.handle))
            "revalidation"
        else if (self.lookup_active and self.lookup.onFailure(engine, call.handle))
            "lookup"
        else
            "none";
        log.info("call_expired now_ms={d} peer={x} owner={s}", .{ now_ms, call.peer.node_id[0..8], owner });
    }

    fn addBootnode(self: *Node) !void {
        const bootnode = if (self.bootnode) |*record| record else return;
        const address = bootnode.endpointFor(self.transport.sockets.mode()) orelse return error.BootnodeUnreachable;
        _ = try self.transport.engine.routing.addKnown(&.{ .node_id = bootnode.node_id, .address = address }, bootnode);
    }

    fn advanceLookup(self: *Node, io: std.Io, now_ms: u64) !void {
        const engine = &self.transport.engine;
        if (!self.lookup_active) {
            if (now_ms < (self.lookup_due_ms orelse return)) return;
            self.lookup_due_ms = now_ms +| lookup_interval_ms;
            var target: types.NodeId = undefined;
            try io.randomSecure(&target);
            if (engine.routing.count() == 0) try self.addBootnode();
            var seeds: [Lookup.result_max]RoutingTable.Node = undefined;
            const closest = engine.routing.closest(&target, &seeds);
            if (closest.len == 0) return;
            self.lookup.init(&self.candidates, engine.localRecord().node_id, target, closest, self.transport.sockets.mode());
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
            engine.routing.count(),
        });
        self.lookup_active = false;
        self.lookup_due_ms = now_ms +| lookup_interval_ms;
    }
};

pub fn main(init: std.process.Init) !void {
    const io = init.io;
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len < 3 or args.len > 5) {
        log.err("usage: {s} <ip>[,<ip6>] <port> [bootnode-enr] [secret-key]", .{if (args.len > 0) args[0] else "discv5_interop_node"});
        return error.InvalidArguments;
    }
    const port = try std.fmt.parseInt(u16, args[2], 10);
    var listen_texts = std.mem.splitScalar(u8, args[1], ',');
    const listen = try types.Address.parseIpText(listen_texts.first(), port);
    const bindings: udp.SocketPair.Bindings = if (listen_texts.next()) |text| blk: {
        const second = try types.Address.parseIpText(text, port);
        if (listen != .ip4 or second != .ip6 or listen_texts.next() != null) return error.InvalidArguments;
        break :blk .{ .dual = .{ .ip4 = listen.ip4, .ip6 = second.ip6 } };
    } else .single(listen);

    var secret: [32]u8 = undefined;
    try io.randomSecure(&secret);
    defer std.crypto.secureZero(u8, &secret);
    var bootnode_text: ?[]const u8 = null;
    for (args[3..]) |arg| {
        if (std.mem.startsWith(u8, arg, enr_text_prefix)) {
            bootnode_text = arg;
        } else {
            if (arg.len != 2 * secret.len) return error.InvalidArguments;
            _ = try std.fmt.hexToBytes(&secret, arg);
        }
    }
    const key = try discv5.identity.crypto.keyPairFromSecret(&secret);

    var sockets = try udp.SocketPair.bind(io, bindings);
    var sockets_owned = true;
    defer if (sockets_owned) sockets.close(io);
    const local = sockets.localAddresses();
    const record = if (local[0] != null and local[1] != null)
        try enr.Record.initFieldsTrusted(&key, 1, &.{
            .{ .key = "id", .value = .{ .bytes = "v4" } },
            .{ .key = "ip", .value = .{ .bytes = &local[0].?.ip4.octets } },
            .{ .key = "ip6", .value = .{ .bytes = &local[1].?.ip6.octets } },
            .{ .key = "secp256k1", .value = .{ .bytes = &discv5.identity.crypto.compressedPublicKey(&key) } },
            .{ .key = "udp", .value = .{ .uint = local[0].?.ip4.port } },
            .{ .key = "udp6", .value = .{ .uint = local[1].?.ip6.port } },
        })
    else
        try enr.Record.initTrusted(&key, 1, sockets.localAddress());

    const node = try init.arena.allocator().create(Node);
    try node.transport.init(init.gpa, io, sockets, key, record, .{});
    sockets_owned = false;
    defer node.transport.deinit(init.gpa, io);
    const now_ms = Transport.monotonicMilliseconds(io);
    node.revalidation.init(now_ms, node.transport.sockets.mode());
    node.votes.init(.{ .{ .enabled = true }, .{ .enabled = true } });
    node.lookup_active = false;
    node.bootnode = null;
    node.lookup_due_ms = null;
    node.peers_logged = 0;
    node.verified_logged = 0;

    if (bootnode_text) |text| {
        node.bootnode = try enr.Record.initText(text);
        try node.addBootnode();
        node.lookup_due_ms = now_ms +| lookup_interval_ms;
    }

    var text: [enr_text_size_max]u8 = undefined;
    @memcpy(text[0..enr_text_prefix.len], enr_text_prefix);
    const encoded = std.base64.url_safe_no_pad.Encoder.encode(text[enr_text_prefix.len..], record.slice());
    text[enr_text_prefix.len + encoded.len] = '\n';
    try std.Io.File.stdout().writeStreamingAll(io, text[0 .. enr_text_prefix.len + encoded.len + 1]);
    log.info("listening now_ms={d} address={f} node_id={x}", .{ now_ms, node.transport.sockets.localAddress().toNetwork(), record.node_id });

    var expired: [expired_calls_max]ActiveCalls.Expired = undefined;
    while (true) try node.step(io, &expired);
}
