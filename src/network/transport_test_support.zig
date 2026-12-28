const std = @import("std");
const Transport = @import("transport.zig").Transport;
const keys = @import("wire/keys.zig");
const Engine = @import("quic/Engine.zig");
const Event = Engine.Event;
const tls = @import("tls/context.zig");
const Now = @import("types.zig").Now;
const wait = @import("wait.zig");
const constants = @import("constants.zig");
const c = @import("quic/binding.zig").c;
const os = @import("builtin").os.tag;

pub const Node = struct {
    engine: Engine = undefined,
    transport: Transport = .{},

    pub fn init(self: *Node, seed: u8) !void {
        const key = try keys.KeyPair.fromSecretKey(&(@as([31]u8, @splat(0)) ++ [_]u8{seed}));
        try self.initHost(&key, .{}, .{ .bind = .{ .ip4 = .loopback(0) } });
        errdefer self.deinit();
        try singlePacketInitial(&self.transport);
    }

    pub fn initHost(self: *Node, host: *const keys.KeyPair, limits: Engine.Limits, options: Transport.Options) !void {
        self.engine = try initEngine(std.testing.allocator, std.testing.io, host, limits);
        errdefer self.engine.deinit();
        try self.transport.init(&self.engine, std.testing.io, options);
    }

    pub fn deinit(self: *Node) void {
        self.transport.deinit(std.testing.io);
        self.engine.deinit();
    }
};

pub fn initEngine(allocator: std.mem.Allocator, io: std.Io, host: *const keys.KeyPair, limits: Engine.Limits) !Engine {
    var serial: [8]u8 = undefined;
    try std.Io.randomSecure(io, &serial);
    var seed: [std.Random.DefaultCsprng.secret_seed_length]u8 = undefined;
    defer std.crypto.secureZero(u8, &seed);
    try std.Io.randomSecure(io, &seed);
    const now = try Now.read(io);
    var context = try tls.Context.init(host, now.unixSeconds(), serial);
    errdefer context.deinit();
    return Engine.init(allocator, .{ .tls = context, .limits = limits, .seed = &seed });
}

/// Packet accounting tests need one Initial per connection, independent of TLS key-share defaults.
pub fn singlePacketInitial(transport: *Transport) !void {
    try std.testing.expectEqual(@as(c_int, 1), c.SSL_CTX_set1_groups_list(transport.engine.tls.ssl_ctx, "X25519"));
}

pub fn awaitDatagrams(socket: std.Io.net.Socket, count: usize) !void {
    if (os != .macos) return;
    const p = std.posix;
    const so_numrcvpkt = 0x1112;
    for (0..2_000) |_| {
        var queued: c_int = 0;
        var len: p.socklen_t = @sizeOf(c_int);
        if (p.errno(p.system.getsockopt(socket.handle, p.SOL.SOCKET, so_numrcvpkt, std.mem.asBytes(&queued), &len)) != .SUCCESS) return error.DatagramCountUnavailable;
        if (queued >= count) return;
        try std.testing.io.sleep(.fromMilliseconds(1), .awake);
    }
    return error.DatagramsNotDelivered;
}

pub const Options = struct { wait_max: std.Io.Duration = .fromMilliseconds(constants.poll_interval_ms) };
pub const Error = Transport.AdvanceError || wait.Error || error{ClockOutOfRange};

pub const Input = struct {
    now: Now,
    ready: [2]bool = @splat(false),
    cancelled: bool = false,
};

pub const Result = struct {
    progress: Transport.Progress,
    events: usize = 0,
    cancelled: bool = false,
    failure: ?Error = null,

    pub fn unwrap(self: Result) Error!Transport.Progress {
        return (try self.check()).progress;
    }

    pub fn check(self: Result) Error!Result {
        if (self.failure) |err| return err;
        return self;
    }
};

/// Uses the same receive/advance/flush ordering as NetworkCore. Events caused by
/// flush remain pending for the next turn. Consume event borrows before advancing again.
pub fn advance(transport: *Transport, io: std.Io, input: Input, events: []Event) Result {
    const now = input.now;
    transport.engine.releaseReported();
    var result = Transport.Progress{ .now = now };
    var cancelled = input.cancelled;
    var failure: ?Error = if (cancelled) error.Canceled else null;
    if (!cancelled) transport.receive(io, &result, input.ready) catch |err| {
        cancelled = cancelled or err == error.Canceled;
        failure = failure orelse err;
    };
    transport.engine.advance(now);
    const polled = transport.engine.pollEvents(events);
    if (!cancelled) transport.flush(io, now, &result) catch |err| {
        cancelled = true;
        failure = failure orelse err;
    };
    return .{ .progress = result, .events = polled, .cancelled = cancelled, .failure = failure };
}

/// Requires OS sockets and the OS clock. The caller consumes event borrows before another turn
/// or teardown.
pub fn step(transport: *Transport, io: std.Io, events: []Event, options: Options) Result {
    const before = Now.read(io) catch |err| return .{
        .progress = .{ .now = Now.fromMilliseconds(.{ .mono_ms = 0, .unix_s = 0 }) },
        .failure = err,
    };
    const timeout = transport.engine.schedule(events.len).timeout(before.monotonic, options.wait_max);
    const ready = wait.poll(io, .{ .quic = transport.sockets.handles() }, timeout);
    var failure: ?Error = ready.failure;
    const read = Now.read(io) catch |err| blk: {
        failure = failure orelse err;
        break :blk before;
    };
    const now = read.floor(before);
    const advanced = advance(transport, io, .{
        .now = now,
        .ready = if (ready.failure != null) @splat(true) else ready.quic,
        .cancelled = ready.cancelled,
    }, events);
    if (advanced.failure) |err| failure = failure orelse err;
    var stepped = advanced;
    stepped.failure = failure;
    return stepped;
}
