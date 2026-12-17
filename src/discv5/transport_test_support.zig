const std = @import("std");
const net = std.Io.net;
const Engine = @import("Engine.zig");
const Transport = @import("Transport.zig");
const RoutingTable = @import("RoutingTable.zig");
const SessionStore = @import("SessionStore.zig");
const SocketPair = @import("udp").SocketPair;
const enr = @import("identity/enr.zig");
const types = @import("types.zig");
const support = @import("test_support.zig");
const keyPair = support.keyPair;
const endpoint = support.endpoint;
const address4 = support.address4;
const fakeRecord = support.fakeRecord;

pub const Pair = struct {
    io: std.Io,
    record_a: enr.Record,
    record_b: enr.Record,
    transport_a: Transport,
    transport_b: Transport,

    pub fn init(self: *Pair, io: std.Io, call_timeout_ms: u64, install_session: bool) !void {
        self.io = io;
        const loopback = net.IpAddress{ .ip4 = .loopback(0) };
        self.transport_a.sockets = try SocketPair.bind(io, .single(loopback));
        errdefer self.transport_a.sockets.close(io);
        self.transport_b.sockets = try SocketPair.bind(io, .single(loopback));
        errdefer self.transport_b.sockets.close(io);

        const key_a = try keyPair(0x11);
        const key_b = try keyPair(0x22);
        self.record_a = try enr.Record.initTrusted(&key_a, 1, self.transport_a.sockets.localAddress());
        self.record_b = try enr.Record.initTrusted(&key_b, 1, self.transport_b.sockets.localAddress());
        const config = Engine.Config{
            .session_capacity = 4,
            .challenge_capacity = 4,
            .call_capacity = 4,
            .call_timeout_ms = call_timeout_ms,
            .challenge_timeout_ms = 1_000,
            .session_idle_timeout_ms = std.math.maxInt(u64),
        };
        try self.transport_a.init(std.testing.allocator, io, self.transport_a.sockets, key_a, self.record_a, config);
        errdefer self.transport_a.engine.deinit(std.testing.allocator);
        try self.transport_b.init(std.testing.allocator, io, self.transport_b.sockets, key_b, self.record_b, config);
        errdefer self.transport_b.engine.deinit(std.testing.allocator);

        support.pauseRevalidation(&self.transport_a.engine);
        support.pauseRevalidation(&self.transport_b.engine);

        if (install_session) {
            const peer_a = endpoint(&self.record_a);
            const peer_b = endpoint(&self.record_b);
            const session_key = @as([16]u8, @splat(0x55));
            const active = SessionStore.Session{
                .read_key = session_key,
                .write_key = session_key,
            };
            self.transport_a.engine.channel.sessions.install(peer_b, &active, 0);
            self.transport_b.engine.channel.sessions.install(peer_a, &active, 0);
        }
    }

    pub fn deinit(self: *Pair) void {
        self.transport_b.deinit(std.testing.allocator, self.io);
        self.transport_a.deinit(std.testing.allocator, self.io);
    }
};
