//! Standalone discv5 node for interoperability tests against other implementations.
//!
//! Usage: discv5_interop_node <ip>[,<ip6>] <port> [bootnode-enr] [secret-key]
//!
//! Prints the local ENR on stdout, then serves with default protocol and revalidation policy
//! (with external address voting enabled for both families) until killed. A second address binds
//! both families on the same port number. The optional bootnode ENR (`enr:...`) and 64-hex-digit
//! secret key may appear in either order; the key is random when absent. Every TALKREQ gets an
//! empty TALKRESP, which the spec requires for an unknown protocol. With a bootnode, the node
//! also runs a lookup toward a random target at a fixed interval. Protocol outcomes go to stderr,
//! one `name key=value` line each. A `routing` line follows every step that changed how many
//! peers the table holds or how many of them are verified.

const std = @import("std");
const discv5 = @import("discv5");
const udp = @import("udp");

const Engine = discv5.Engine;
const Transport = discv5.Transport;
const enr = discv5.identity.enr;
const types = discv5.types;

const log = std.log.scoped(.discv5_interop);

pub const std_options: std.Options = .{ .log_level = .debug };

const lookup_interval_ms: u64 = 3_000;
const enr_text_prefix = "enr:";
const enr_text_size_max = enr_text_prefix.len +
    std.base64.url_safe_no_pad.Encoder.calcSize(discv5.wire.constants.enr_size_max) + 1;

const Node = struct {
    engine: Engine,
    transport: Transport,
    lookup_active: bool,
    bootnode: ?enr.Record,
    /// Null without a bootnode: the node then only answers and maintains.
    lookup_due_ms: ?u64,
    peers_logged: usize,
    verified_logged: usize,

    fn step(self: *Node, io: std.Io) !void {
        const now_ms = discv5.driver.monotonicMilliseconds(io);
        self.logRouting(now_ms);
        try self.maybeStartLookup(io, now_ms);

        const result = try discv5.driver.step(&self.transport, io, .{ .deadline = self.deadline() });
        switch (result.datagram) {
            .none => {},
            .rejected => |reason| log.info("rejected now_ms={d} reason={s}", .{ result.now_ms, @tagName(reason) }),
            .accepted => |*accepted| {
                log.debug("accepted now_ms={d} outcome={s}", .{ result.now_ms, @tagName(accepted.*) });
                switch (accepted.*) {
                    .handshake, .request => {},
                    .response => |*response| logResponse(response, result.now_ms),
                    .call_failed => |*failed| logCallFailed(failed, result.now_ms),
                }
            },
        }
        if (result.lookup_finished) |*finished| {
            log.info("lookup_finished now_ms={d} reason={s} queries={d} candidates={d} succeeded={d} peers={d}", .{
                result.now_ms,
                @tagName(finished.reason),
                finished.queries_started,
                finished.candidate_count,
                finished.succeeded_count,
                self.engine.routing.count(),
            });
            self.lookup_active = false;
            self.lookup_due_ms = result.now_ms +| lookup_interval_ms;
        }
        if (result.failure) |failure| {
            log.warn("step_failed now_ms={d} stage={s} cause={s}", .{ result.now_ms, @tagName(failure.stage), @errorName(failure.cause) });
            if (failure.stage == .receive or failure.cause == error.Canceled) return failure.cause;
        }
    }

    fn logRouting(self: *Node, now_ms: u64) void {
        var cursor: usize = 0;
        var entries = self.engine.routing.iterator(&cursor);
        var verified: usize = 0;
        while (entries.next()) |entry| verified += @intFromBool(entry.last_verified_ms != null);
        const peers = self.engine.routing.count();
        if (peers == self.peers_logged and verified == self.verified_logged) return;
        self.peers_logged = peers;
        self.verified_logged = verified;
        log.info("routing now_ms={d} peers={d} verified={d}", .{ now_ms, peers, verified });
    }

    fn deadline(self: *const Node) ?std.Io.Clock.Timestamp {
        if (self.lookup_active) return null;
        const ms = self.lookup_due_ms orelse return null;
        return .{ .clock = .awake, .raw = .fromNanoseconds(@as(i96, ms) * std.time.ns_per_ms) };
    }

    fn logResponse(response: *const Transport.Response, now_ms: u64) void {
        log.info("response now_ms={d} peer={x} kind={s} records={d} terminal={} owner={s}", .{
            now_ms,
            response.peer.node_id[0..8],
            @tagName(response.response),
            response.node_records.len,
            response.terminal,
            @tagName(response.source),
        });
        if (response.external_address) |address| {
            log.info("external_address now_ms={d} address={f}", .{ now_ms, address.toNetwork() });
        }
    }

    fn logCallFailed(failed: *const Transport.Failed, now_ms: u64) void {
        log.info("call_failed now_ms={d} peer={x} reason={s} owner={s}", .{
            now_ms,
            failed.peer.node_id[0..8],
            @errorName(failed.reason),
            @tagName(failed.source),
        });
    }

    fn addBootnode(self: *Node) !void {
        const bootnode = if (self.bootnode) |*record| record else return;
        const address = bootnode.endpointFor(self.transport.sockets.mode()) orelse return error.BootnodeUnreachable;
        _ = try self.engine.routing.addKnown(&.{ .node_id = bootnode.node_id, .address = address }, bootnode);
    }

    fn maybeStartLookup(self: *Node, io: std.Io, now_ms: u64) !void {
        if (self.lookup_active) return;
        if (now_ms < (self.lookup_due_ms orelse return)) return;
        self.lookup_due_ms = now_ms +| lookup_interval_ms;
        var target: types.NodeId = undefined;
        try io.randomSecure(&target);
        if (self.engine.routing.count() == 0) try self.addBootnode();
        const seeds = try self.engine.startLookup(target, null, null);
        if (seeds == 0) return;
        self.lookup_active = true;
        log.info("lookup_started now_ms={d} target={x} seeds={d}", .{ now_ms, target[0..8], seeds });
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
            .{ .key = "secp256k1", .value = .{ .bytes = &key.public_key.toCompressedSec1() } },
            .{ .key = "udp", .value = .{ .uint = local[0].?.ip4.port } },
            .{ .key = "udp6", .value = .{ .uint = local[1].?.ip6.port } },
        })
    else
        try enr.Record.initTrusted(&key, 1, sockets.localAddress());

    const node = try init.arena.allocator().create(Node);
    {
        var seed: [std.Random.DefaultCsprng.secret_seed_length]u8 = undefined;
        defer std.crypto.secureZero(u8, &seed);
        try io.randomSecure(&seed);
        try node.engine.init(init.gpa, key, record, .{
            .address_votes = .{ .{ .enabled = true }, .{ .enabled = true } },
            .ip_mode = sockets.mode(),
        }, &seed);
    }
    defer node.engine.deinit(init.gpa);
    node.transport.init(&node.engine, sockets);
    sockets_owned = false;
    defer node.transport.deinit(io);
    const now_ms = discv5.driver.monotonicMilliseconds(io);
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

    while (true) try node.step(io);
}
