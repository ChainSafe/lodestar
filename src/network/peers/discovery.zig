//! Drives DiscV5 from peer demand and publishes candidates and learned endpoints.
//! Initialize at the final address and serialize entry, including cancellation and teardown.
const time = @import("../time.zig");
const std = @import("std");
const d = @import("discv5");
const adapter = @import("enr.zig");
const types = @import("types.zig");
const local_state = @import("../local_state.zig");
const advertisement = @import("../advertisement.zig");
const SocketPair = @import("udp").SocketPair;
const KeyPair = @import("../wire/keys.zig").KeyPair;
const types_mod = @import("../types.zig");
const Histogram = @import("../metrics/histogram.zig").Duration;

pub const Discovery = struct {
    /// Lookup queries touch many one-off nodes. Idle expiry keeps the discv5 session store at recent
    /// contacts instead of pinning it at capacity.
    pub const discovery_session_capacity: usize = 2_048;
    pub const discovery_session_idle_timeout_ms: u64 = 10 * 60_000;
    pub const Config = struct {
        advertisement: ?advertisement.Hints = null,
        fixed: advertisement.Endpoints = .{},
        bind: SocketPair.Bindings,
        sequence: u64 = 1,
        bootstrap: []const d.identity.enr.Record = &.{},
    };
    pub const Error = d.Transport.Error || std.Io.RandomSecureError || adapter.Error || std.mem.Allocator.Error || error{ Stopped, InvalidOptions, InvalidDemand, InvalidAdvertisement, InvalidBootstrap, TooManyBootstraps };
    pub const bootstrap_max: usize = 64;
    pub const queries_max = 128;
    pub const candidates_per_step = d.types.findnode_result_max + 1;
    pub const Rejection = enum { missing_eth2, incompatible_fork, invalid_enr, no_quic, endpoint_family, endpoint_scope, demand, output_capacity };
    pub const rejection_count = @typeInfo(Rejection).@"enum".field_names.len;
    pub const datagram_rejection_count = @typeInfo(d.types.RejectReason).@"enum".field_names.len;
    /// Foreground lookups started and candidates handed to peer selection.
    pub const Counters = struct {
        lookups_started: u64 = 0,
        candidates_published: u64 = 0,
        lookup_time: Histogram(&.{ 5_000, 60_000 }) = .{},
    };
    pub const Options = struct {
        quic_mode: d.types.Mode = .dual,
        query_interval_ms: u64 = 1_000,
        local_retry_ms: u64 = 1_000,
    };
    pub const Demand = struct {
        general: bool = false,
        attnets: [8]u8 = @splat(0),
        syncnets: u8 = 0,
        custody: bool = false,

        fn active(self: *const Demand) bool {
            return (self.general or self.custody or self.syncnets != 0 or !std.mem.allEqual(u8, &self.attnets, 0));
        }
        fn matches(self: *const Demand, candidate: *const adapter.Candidate, context: *const types.ForkContext) bool {
            if (self.general or (self.custody and (candidate.hints.custody_group_count != null or context.custody_requirement > 0))) return true;
            if (candidate.hints.syncnets) |bits| if (bits & self.syncnets != 0) return true;
            if (candidate.hints.attnets) |bits| {
                for (bits, self.attnets) |actual, wanted| if (actual & wanted != 0) return true;
            }
            return false;
        }
    };
    pub const Failure = struct { cause: Error, stage: d.Transport.FailureStage };

    pub const Result = struct {
        learned: [2]?d.types.Address = .{ null, null },
        candidates: usize = 0,
        cancelled: bool = false,
        failure: ?Failure = null,
    };

    allocator: std.mem.Allocator,
    transport: d.Transport,
    bootnodes: []const d.identity.enr.Record,
    endpoints: advertisement.Endpoints = .{},
    quic_ports: [2]?u16 = .{ null, null },
    quic_bound: [2]bool = .{ false, false },
    /// Output workspace for the application owner, consumed before the next step.
    candidates: [candidates_per_step]adapter.Candidate = undefined,
    context: types.ForkContext,
    options: Options,
    demand: Demand = .{},
    query_due_ms: u64,
    lookup_finishes: [@typeInfo(d.Lookup.FinishReason).@"enum".field_names.len]u64 = @splat(0),
    stopped: bool = false,
    counters: Counters = .{},
    rejections: [rejection_count]u64 = @splat(0),
    datagram_rejections: [datagram_rejection_count]u64 = @splat(0),
    lookup_started_ms: u64 = 0,
    lookup_published: u64 = 0,
    empty_lookups: u3 = 0,

    pub fn init(self: *Discovery, allocator: std.mem.Allocator, io: std.Io, options: Config, buffers: SocketPair.Buffers, host: *const KeyPair, local: *const types.LocalState, fork_schedule: local_state.ForkSchedule, quic: [2]?types.Address, now_ms: u64) !void {
        var sockets = try SocketPair.bind(io, options.bind);
        errdefer sockets.close(io);
        sockets.requestBuffersLogged(buffers, .network_discovery);
        const udp_addresses = sockets.localAddresses();
        const resolved = try advertisement.resolve(if (options.advertisement) |*value| value else null, &options.fixed, &quic, &udp_addresses);
        try advertisement.validate(resolved.endpoints);
        const quic_bound = [2]bool{ quic[0] != null, quic[1] != null };
        try validateEndpointFamilies(resolved.endpoints, quic_bound, &sockets);
        const announced = advertisementFor(local, fork_schedule, resolved.endpoints);
        const record = try adapter.build(&host.inner, options.sequence, &announced, &local.fork);
        try adapter.requireIdentity(&record, &types.PeerId.fromPublicKey(&host.publicKey()));
        const coordinator_options: Options = .{
            .quic_mode = if (quic[0] == null) .ip6 else if (quic[1] == null) .ip4 else .dual,
        };
        try self.initBound(allocator, io, sockets, &host.inner, &record, &local.fork, options.bootstrap, now_ms, coordinator_options, .{
            .session_capacity = discovery_session_capacity,
            .session_idle_timeout_ms = discovery_session_idle_timeout_ms,
            .address_votes = .{
                .{ .enabled = udp_addresses[0] != null and options.fixed.ip4 == null, .fixed_port = options.fixed.udp },
                .{ .enabled = udp_addresses[1] != null and options.fixed.ip6 == null, .fixed_port = options.fixed.udp6 },
            },
        });
        self.endpoints = resolved.endpoints;
        self.quic_ports = resolved.quic_ports;
        self.quic_bound = quic_bound;
    }

    /// Takes ownership of bound sockets on success. Records are immutable authenticated values.
    pub fn initBound(self: *Discovery, allocator: std.mem.Allocator, io: std.Io, sockets: SocketPair, key: *const d.identity.crypto.KeyPair, record: *const d.identity.enr.Record, context: *const types.ForkContext, bootstrap: []const d.identity.enr.Record, now_ms: u64, options: Options, engine_config: d.Engine.Config) !void {
        try context.validate();
        if (options.query_interval_ms == 0 or options.query_interval_ms > 86_400_000 or options.local_retry_ms == 0 or options.local_retry_ms > 86_400_000) return error.InvalidOptions;
        if (bootstrap.len > bootstrap_max) return error.TooManyBootstraps;
        for (bootstrap) |*seed| if (seed.endpoint() == null) return error.InvalidBootstrap;
        const bootnodes = try allocator.dupe(d.identity.enr.Record, bootstrap);
        errdefer allocator.free(bootnodes);
        self.* = .{ .allocator = allocator, .transport = undefined, .bootnodes = bootnodes, .context = context.*, .options = options, .query_due_ms = now_ms };
        try self.transport.init(allocator, io, sockets, key.*, record.*, engine_config);
        self.seedRouting();
    }

    fn seedRouting(self: *Discovery) void {
        for (self.bootnodes) |*seed| {
            const address = seed.endpointFor(self.transport.sockets.mode()) orelse continue;
            const peer: d.types.Endpoint = .{ .node_id = seed.node_id, .address = address };
            _ = self.transport.engine.routing.addKnown(&peer, seed) catch |err| switch (err) {
                error.AddressLimit, error.SelfNode => continue,
                else => unreachable,
            };
        }
    }

    pub fn deinit(self: *Discovery, io: std.Io) void {
        self.shutdown();
        self.transport.deinit(self.allocator, io);
        self.allocator.free(self.bootnodes);
        self.* = undefined;
    }

    pub fn localRecord(self: *const Discovery) *const d.identity.enr.Record {
        return self.transport.engine.localRecord();
    }

    /// The caller has validated the endpoints and fork context. Null keeps the current ENR.
    pub fn prepareAdvertisement(self: *const Discovery, announcement: ?*const adapter.LocalAdvertisement, endpoints: advertisement.Endpoints, context: *const types.ForkContext) Error!?d.identity.enr.Record {
        if (self.stopped) return error.Stopped;
        try validateEndpointFamilies(endpoints, self.quic_bound, &self.transport.sockets);
        return if (announcement) |local|
            try adapter.build(&self.transport.engine.channel.local_key, try adapter.nextSequence(self.localRecord().sequence), local, context)
        else
            null;
    }

    /// Install only a record prepared by this owner without intervening state changes.
    pub fn advertise(self: *Discovery, record: ?*const d.identity.enr.Record, endpoints: advertisement.Endpoints, context: *const types.ForkContext) void {
        std.debug.assert(!self.stopped);
        if (record) |value| self.transport.engine.channel.updateLocalRecord(value) catch unreachable;
        self.endpoints = endpoints;
        if (!std.mem.eql(u8, &self.context.digest, &context.digest)) _ = self.transport.cancelLookup();
        self.context = context.*;
    }

    pub fn learnedEndpoints(self: *const Discovery, learned: [2]?d.types.Address) advertisement.Endpoints {
        var endpoints = self.endpoints;
        for (learned, 0..) |value, family| if (value) |address| switch (address) {
            .ip4 => |ip| {
                endpoints.ip4 = ip.octets;
                endpoints.udp = ip.port;
                endpoints.quic = self.quic_ports[family];
            },
            .ip6 => |ip| {
                endpoints.ip6 = ip.octets;
                endpoints.udp6 = ip.port;
                endpoints.quic6 = self.quic_ports[family];
            },
        };
        return endpoints;
    }

    /// Replaces demand until the next update or shutdown. Empty demand cancels the foreground walk.
    pub fn request(self: *Discovery, demand: Demand) Error!void {
        if (self.stopped) return error.Stopped;
        if (demand.syncnets & 0xf0 != 0) return error.InvalidDemand;
        self.demand = demand;
        if (!demand.active()) _ = self.transport.cancelLookup();
    }

    pub fn schedule(self: *const Discovery) types_mod.Schedule {
        if (self.stopped) return .{};
        var next = self.transport.engine.nextDeadlineMs();
        if (self.transport.engine.lookup == null and self.demand.active()) next = @min(next, self.query_due_ms);
        return .{ .deadline = time.optionalMilliseconds(next) };
    }

    /// Advances one bounded turn using the owner's clock and readiness. No event borrow escapes.
    pub fn advance(self: *Discovery, io: std.Io, now_ms: u64, ready: *[2]bool, out: []adapter.Candidate) Error!Result {
        if (self.stopped) return error.Stopped;
        var start_failure: ?Failure = null;
        if (self.demand.active() and self.transport.engine.lookup == null and now_ms >= self.query_due_ms) {
            self.startLookup(io, now_ms) catch |err| {
                start_failure = .{ .cause = err, .stage = .outbound };
                self.query_due_ms = now_ms +| self.options.local_retry_ms;
            };
        }
        const input: d.Transport.Input = if (start_failure != null and start_failure.?.cause == error.Canceled) error.Canceled else self.transport.receive(io, ready);
        const progress = try self.transport.advance(io, now_ms, input);
        var result = self.consume(&progress, out);
        result.failure = start_failure orelse result.failure;
        return result;
    }

    /// Consume before scratch reuse, even if outbound work failed after receiving the response.
    pub fn consume(self: *Discovery, progress: *const d.Transport.AdvanceResult, out: []adapter.Candidate) Result {
        var result = Result{};
        if (progress.failure) |failure| {
            result.cancelled = failure.cause == error.Canceled;
            result.failure = .{ .cause = failure.cause, .stage = failure.stage };
        }
        if (self.stopped) return result;
        switch (progress.datagram) {
            .none => {},
            .rejected => |reason| self.datagram_rejections[@backingInt(reason)] +|= 1,
            .accepted => |*accepted| if (accepted.* == .response) {
                const response = &accepted.response;
                if (response.external_address) |address| {
                    result.learned[if (address == .ip4) @as(usize, 0) else 1] = address;
                }
                if (response.source != .direct) self.publishResponse(response, out, &result);
            },
        }
        // Count the final packet's candidates before deciding whether this walk was empty.
        if (progress.lookup_finished) |*finished| {
            self.lookup_finishes[@backingInt(finished.reason)] +|= 1;
            self.counters.lookup_time.observe(progress.now_ms -| self.lookup_started_ms);
            std.log.scoped(.network_discovery).debug("lookup_completed reason={s} queried={d} candidates={d} published={d} elapsed_ms={d}", .{ @tagName(finished.reason), finished.queries_started, finished.candidate_count, self.counters.candidates_published -| self.lookup_published, progress.now_ms -| self.lookup_started_ms });
            self.scheduleNext(progress.now_ms, self.counters.candidates_published == self.lookup_published);
        }
        return result;
    }

    pub fn shutdown(self: *Discovery) void {
        if (self.stopped) return;
        _ = self.transport.cancelLookup();
        self.demand = .{};
        self.stopped = true;
    }

    fn startLookup(self: *Discovery, io: std.Io, now_ms: u64) Error!void {
        var target: d.types.NodeId = undefined;
        try std.Io.randomSecure(io, &target);
        // A missed revalidation PING can evict the last configured bootnode.
        if (self.transport.engine.routing.count() == 0) self.seedRouting();
        const seeds = try self.transport.startLookup(target, .{ .context = &self.context, .matches = matchesNetwork }, queries_max);
        // No seeds means no walk was started and no completion will arrive.
        if (seeds == 0) return self.scheduleNext(now_ms, true);
        self.query_due_ms = now_ms +| self.options.query_interval_ms;
        self.lookup_started_ms = now_ms;
        self.lookup_published = self.counters.candidates_published;
        self.counters.lookups_started +|= 1;
        std.log.scoped(.network_discovery).debug("lookup_started target={x} seeds={d}", .{ target, seeds });
    }

    fn scheduleNext(self: *Discovery, now_ms: u64, empty: bool) void {
        self.empty_lookups = if (empty) @min(self.empty_lookups +| 1, 6) else 0;
        const delay = self.options.query_interval_ms *| (@as(u64, 1) << self.empty_lookups);
        self.query_due_ms = now_ms +| delay;
    }

    fn publishResponse(self: *Discovery, response: *const d.Transport.Response, out: []adapter.Candidate, result: *Result) void {
        std.debug.assert(response.node_records.len <= d.types.findnode_result_max);
        if (response.terminal) {
            // FINDNODE(0) can return a newer ENR than the one used to contact this peer.
            var responder = &response.record;
            for (response.node_records) |*record| {
                if (record.sequence > responder.sequence and std.mem.eql(u8, &record.node_id, &response.peer.node_id)) responder = record;
            }
            // Revalidation may have refreshed routing after the lookup took its snapshot.
            const resident = self.transport.engine.routing.get(&response.peer.node_id);
            if (resident) |*node| {
                if (node.record.sequence > responder.sequence) responder = &node.record;
            }
            self.publish(responder, response.peer.address, out, result);
        }
        for (response.node_records) |*record| {
            if (std.mem.eql(u8, &record.node_id, &response.peer.node_id) or
                std.mem.eql(u8, &record.node_id, &self.transport.engine.localRecord().node_id)) continue;
            self.publish(record, response.peer.address, out, result);
        }
    }

    fn rejected(self: *Discovery, reason: Rejection) void {
        self.rejections[@backingInt(reason)] +|= 1;
    }

    fn publish(self: *Discovery, record: *const d.identity.enr.Record, source: d.types.Address, out: []adapter.Candidate, result: *Result) void {
        if (!self.demand.active()) return;
        var candidate = adapter.decode(record, &self.context) catch |err| {
            self.rejected(switch (err) {
                error.MissingEth2 => .missing_eth2,
                error.IncompatibleFork => .incompatible_fork,
                else => .invalid_enr,
            });
            return;
        };
        if (candidate.address_count == 0) {
            self.rejected(.no_quic);
            return;
        }
        var count: u8 = 0;
        var supported: u8 = 0;
        for (candidate.addresses[0..candidate.address_count]) |address| {
            if (!self.options.quic_mode.supports(address)) continue;
            supported += 1;
            if (!relayAllowed(source, address)) continue;
            candidate.addresses[count] = address;
            count += 1;
        }
        candidate.address_count = count;
        @memset(candidate.addresses[count..], .unspecified);
        if (count == 0) {
            self.rejected(if (supported == 0) .endpoint_family else .endpoint_scope);
            return;
        }
        if (!self.demand.matches(&candidate, &self.context)) {
            self.rejected(.demand);
            return;
        }
        if (result.candidates == out.len) {
            self.rejections[@backingInt(Rejection.output_capacity)] +|= 1;
            return;
        }
        out[result.candidates] = candidate;
        result.candidates += 1;
        self.counters.candidates_published +|= 1;
    }
};

pub fn advertisementFor(local: *const types.LocalState, schedule: local_state.ForkSchedule, endpoints: advertisement.Endpoints) adapter.LocalAdvertisement {
    return .{
        .fork = .{ .digest = local.fork.digest, .next_version = schedule.next_version, .next_epoch = schedule.next_epoch },
        .next_fork_digest = if (schedule.fulu_scheduled or local.fork.fork.gte(.fulu)) schedule.next_digest else null,
        .attnets = local.metadata.attnets,
        .syncnets = if (local.fork.fork.gte(.altair)) local.metadata.syncnets else null,
        .custody_group_count = local.metadata.custody_group_count,
        .ip4 = endpoints.ip4,
        .ip6 = endpoints.ip6,
        .udp = endpoints.udp,
        .udp6 = endpoints.udp6,
        .quic = endpoints.quic,
        .quic6 = endpoints.quic6,
    };
}
fn validateEndpointFamilies(endpoints: advertisement.Endpoints, quic: [2]bool, udp: *const SocketPair) error{InvalidAdvertisement}!void {
    if ((endpoints.quic != null and !quic[0]) or (endpoints.quic6 != null and !quic[1]) or
        (endpoints.udp != null and udp.values[0] == null) or (endpoints.ip6 != null and (endpoints.udp6 orelse endpoints.udp) != null and udp.values[1] == null)) return error.InvalidAdvertisement;
}

fn matchesNetwork(context_opaque: *const anyopaque, record: *const d.identity.enr.Record) bool {
    const context: *const types.ForkContext = @ptrCast(@alignCast(context_opaque));
    const eth2 = (record.fieldBytes("eth2") catch return false) orelse return false;
    if (eth2.len != 16 or !std.mem.eql(u8, eth2[0..4], &context.digest)) return false;
    return (record.fieldBytes("quic") catch return false) != null or (record.fieldBytes("quic6") catch return false) != null;
}

pub fn relayAllowed(source: d.types.Address, candidate: types.Address) bool {
    if (candidate.port() < d.Lookup.discovered_port_min) return false;
    if (candidate == .ip6 and types.Address.isIp6LinkLocal(candidate.ip6.octets)) return false;
    return source.relayAllowed(candidate);
}

test {
    _ = @import("discovery_test.zig");
    _ = @import("discovery_socket_test.zig");
}
