const std = @import("std");
const ActiveCalls = @import("ActiveCalls.zig");
const crypto = @import("identity/crypto.zig");
const Engine = @import("Engine.zig");
const enr = @import("identity/enr.zig");
const RoutingTable = @import("RoutingTable.zig");
const SessionStore = @import("SessionStore.zig");
const types = @import("types.zig");

pub const ManualIo = struct {
    sockets: [2]bool = @splat(false),
    now_ms: u64 = 0,
    receive_advance_ms: u64 = 0,
    receive_failure: ?std.Io.Batch.AwaitConcurrentError = null,
    datagram: ?struct { from: types.Address, bytes: []const u8, truncated: bool = false } = null,
    poll_ms: ?i64 = null,
    sent_packets: usize = 0,

    pub fn io(self: *ManualIo) std.Io {
        const vtable = comptime blk: {
            var value = std.Io.failing.vtable.*;
            value.now = now;
            value.netBindIp = bind;
            value.netClose = close;
            value.randomSecure = random;
            value.operate = send;
            value.batchAwaitConcurrent = receive;
            value.batchCancel = cancel;
            break :blk value;
        };
        return .{ .userdata = self, .vtable = &vtable };
    }

    fn bind(context: ?*anyopaque, address: *const std.Io.net.IpAddress, options: std.Io.net.IpAddress.BindOptions) std.Io.net.IpAddress.BindError!std.Io.net.Socket {
        const self: *ManualIo = @ptrCast(@alignCast(context.?));
        std.debug.assert(address.* == .ip4 and address.getPort() == 0);
        std.debug.assert(options.mode == .dgram and options.protocol == .udp);
        for (&self.sockets, 0..) |*live, i| {
            if (live.*) continue;
            live.* = true;
            var bound = address.*;
            bound.ip4.port = @intCast(9_001 + i);
            return .{ .handle = @intCast(i + 1), .address = bound };
        }
        return error.SystemResources;
    }

    fn close(context: ?*anyopaque, sockets: []const std.Io.net.Socket) void {
        const self: *ManualIo = @ptrCast(@alignCast(context.?));
        for (sockets) |socket| {
            const handle = socket.handle;
            std.debug.assert(handle > 0 and handle <= self.sockets.len);
            const live = &self.sockets[@intCast(handle - 1)];
            std.debug.assert(live.*);
            live.* = false;
        }
    }

    fn now(context: ?*anyopaque, _: std.Io.Clock) std.Io.Timestamp {
        const self: *ManualIo = @ptrCast(@alignCast(context.?));
        return .{ .nanoseconds = @as(i96, self.now_ms) * std.time.ns_per_ms };
    }

    fn random(_: ?*anyopaque, bytes: []u8) std.Io.RandomSecureError!void {
        @memset(bytes, 0x11);
    }

    fn send(context: ?*anyopaque, operation: std.Io.Operation) std.Io.Cancelable!std.Io.Operation.Result {
        if (operation != .net_send) return std.Io.failingOperate(context, operation);
        const self: *ManualIo = @ptrCast(@alignCast(context.?));
        self.sent_packets += operation.net_send.messages.len;
        return .{ .net_send = .{ null, operation.net_send.messages.len } };
    }

    fn receive(context: ?*anyopaque, batch: *std.Io.Batch, timeout: std.Io.Timeout) std.Io.Batch.AwaitConcurrentError!void {
        const self: *ManualIo = @ptrCast(@alignCast(context.?));
        self.poll_ms = timeout.duration.raw.toMilliseconds();
        self.now_ms += self.receive_advance_ms;
        if (self.receive_failure) |err| return err;
        const datagram = self.datagram orelse return error.Timeout;
        self.datagram = null;
        std.debug.assert(batch.storage.len == 1);
        std.debug.assert(batch.submitted.head == std.Io.Operation.OptionalIndex.fromIndex(0));
        const operation = batch.storage[0].submission.operation.net_receive;
        std.debug.assert(datagram.bytes.len <= operation.data_buffer.len);
        @memcpy(operation.data_buffer[0..datagram.bytes.len], datagram.bytes);
        operation.message_buffer[0] = .{
            .from = datagram.from.toNetwork(),
            .data = operation.data_buffer[0..datagram.bytes.len],
            .control = &.{},
            .flags = .{ .eor = false, .trunc = datagram.truncated, .ctrunc = false, .oob = false, .errqueue = false },
        };
        batch.storage[0] = .{ .completion = .{ .node = .{ .next = .none }, .result = .{ .net_receive = .{ null, 1 } } } };
        batch.submitted = .empty;
        batch.completed = .{ .head = .fromIndex(0), .tail = .fromIndex(0) };
    }

    fn cancel(_: ?*anyopaque, batch: *std.Io.Batch) void {
        std.debug.assert(batch.pending.head == .none);
    }
};

pub fn keyPair(value: u8) !crypto.KeyPair {
    return crypto.keyPairFromSecret(&(@as([32]u8, @splat(value))));
}

pub fn address4(a: u8, b: u8, c: u8, d: u8, port: u16) types.Address {
    return .{ .ip4 = .{ .octets = .{ a, b, c, d }, .port = port } };
}

pub fn address6(octets: [16]u8, port: u16) types.Address {
    return .{ .ip6 = .{ .octets = octets, .port = port } };
}

pub fn loopback(id: u8, port: u16) types.Address {
    return address4(127, 0, 0, id, port);
}

pub fn endpoint(rec: *const enr.Record) types.Endpoint {
    return .{ .node_id = rec.node_id, .address = rec.endpoint().? };
}

pub fn fakeEndpoint(id: u8, port: u16) types.Endpoint {
    return .{ .node_id = @as([32]u8, @splat(id)), .address = loopback(id, port) };
}

pub fn fakeRecord(node_id: types.NodeId, address: types.Address, sequence: u64) enr.Record {
    var rec = std.mem.zeroes(enr.Record);
    rec.node_id = node_id;
    rec.sequence = sequence;
    switch (address) {
        .ip4 => |value| {
            rec.ip4 = value.octets;
            rec.udp = value.port;
        },
        .ip6 => |value| {
            rec.ip6 = value.octets;
            rec.udp6 = value.port;
        },
    }
    return rec;
}

pub fn installSession(core: *Engine, peer: types.Endpoint, key_byte: u8) void {
    const key = @as([16]u8, @splat(key_byte));
    const active = SessionStore.Session{ .read_key = key, .write_key = key };
    core.channel.sessions.install(peer, &active, 0);
}

/// Stops new revalidation PINGs so they cannot mix with the traffic a test is about.
pub fn pauseRevalidation(core: *Engine) void {
    for (&core.revalidation.schedules) |*schedule| schedule.due_ms = std.math.maxInt(u64);
}

pub fn callCount(calls: *const ActiveCalls) usize {
    var count_value: usize = 0;
    for (calls.entries) |entry| count_value += @intFromBool(entry != null);
    return count_value;
}

pub fn replacementCount(table: *const RoutingTable) usize {
    var count_value: usize = 0;
    for (table.num_replacements) |length| count_value += length;
    return count_value;
}

pub fn seed(value: u8) [std.Random.DefaultCsprng.secret_seed_length]u8 {
    return @splat(value);
}

pub fn engineConfig() Engine.Config {
    return .{
        .session_capacity = 4,
        .call_capacity = 4,
        .call_timeout_ms = 100,
        .challenge_timeout_ms = 100,
        .session_idle_timeout_ms = 1_000,
    };
}

pub fn channelConfig() SessionStore.Config {
    return .{
        .session_capacity = 4,
        .challenge_capacity = 4,
        .challenge_timeout_ms = 100,
        .session_idle_timeout_ms = 1_000,
    };
}

pub fn hexBytes(comptime encoded: []const u8) *const [encoded.len / 2]u8 {
    const bytes = comptime blk: {
        @setEvalBranchQuota(10_000);
        var result: [encoded.len / 2]u8 = undefined;
        _ = std.fmt.hexToBytes(&result, encoded) catch unreachable;
        break :blk result;
    };
    return &bytes;
}
