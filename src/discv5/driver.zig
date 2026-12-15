const std = @import("std");
const Transport = @import("Transport.zig");
const ActiveCalls = @import("ActiveCalls.zig");

pub const Options = struct {
    wait_max: std.Io.Duration = .fromMilliseconds(100),
    deadline: ?std.Io.Clock.Timestamp = null,
};

/// Standalone std.Io driver. Waiting receives at most one datagram; protocol advancement uses
/// the clock read after that wait. Dual-family sockets require Io concurrency support.
pub fn step(transport: *Transport, io: std.Io, expired_calls_out: []ActiveCalls.Expired, options: Options) Transport.Error!Transport.AdvanceResult {
    if (expired_calls_out.len == 0) return error.MissingExpiryStorage;
    const before_stamp = std.Io.Clock.Timestamp.now(io, .awake);
    const before: u64 = @intCast(@divTrunc(before_stamp.raw.nanoseconds, std.time.ns_per_ms));
    var deadline = before_stamp.addDuration(.{ .clock = .awake, .raw = .fromSeconds(1) });
    if (options.deadline) |limit| {
        std.debug.assert(limit.clock == .awake);
        if (limit.compare(.lt, deadline)) deadline = limit;
    }
    const engine_deadline: std.Io.Clock.Timestamp = .{
        .clock = .awake,
        .raw = .fromNanoseconds(@as(i96, transport.engine.nextDeadlineMs()) * std.time.ns_per_ms),
    };
    if (engine_deadline.compare(.lt, deadline)) deadline = engine_deadline;
    std.debug.assert(options.wait_max.nanoseconds >= 0);
    const wait_ns = @min(options.wait_max.nanoseconds, std.time.ns_per_s, @max(0, before_stamp.durationTo(deadline).raw.nanoseconds));
    const wait_ms: u64 = @intCast(@divCeil(wait_ns, std.time.ns_per_ms));
    var ready: [2]bool = @splat(true);
    const input: Transport.Input = if (wait_ms == 0)
        transport.receive(io, &ready)
    else if (transport.sockets.receiveDatagram(io, &transport.receive_buffer, .{ .duration = .{
        .raw = .fromMilliseconds(@intCast(wait_ms)),
        .clock = .awake,
    } })) |packet| packet else |err| err;
    return transport.advance(io, @max(before, Transport.monotonicMilliseconds(io)), expired_calls_out, input);
}

test {
    _ = @import("driver_test.zig");
}
