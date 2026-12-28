const std = @import("std");
const BoundedArray = @import("bounded_array").BoundedArray;
const Negotiator = @import("negotiate.zig").Negotiator;
const Engine = @import("quic/Engine.zig");
const limits = @import("quic/limits.zig");
const types = @import("types.zig");
const reqresp = @import("reqresp/protocol.zig");
const capability = @import("capabilities.zig");
const meshsub = @import("gossipsub/protocol.zig");

pub const Router = struct {
    negotiator: Negotiator,
    supported: BoundedArray(Negotiator.Protocol, capability.protocol_count) = .{},
    active_capabilities: capability.Directional = .{ .receive = .{}, .request = .{} },
    meshsub_candidates: BoundedArray(Negotiator.Protocol, meshsub.versions.len) = .{},
    /// The negotiator's results that `pump` translates. A field rather than a local so
    /// ReleaseSafe does not fill it every turn.
    raw_outcomes: [outcomes_per_pump]Negotiator.Outcome = undefined,

    pub const Protocol = @import("protocol.zig").Protocol;
    pub const outcomes_per_pump: usize = 16;

    /// The borrow of `leftover` ends at `releaseOutcomes()` or the next `pump()`, whichever
    /// comes first. Cancelling this stream also ends its borrow. The selected handler
    /// must copy or consume the bytes synchronously and handle any coalesced FIN.
    /// For a listener, the selection reply is queued in QUIC but may not have been sent.
    pub const Selection = struct { protocol: Protocol, leftover: []const u8, fin: bool };
    pub const Outcome = struct {
        stream: Engine.StreamHandle,
        direction: types.Direction,
        protocol: ?Protocol,
        result: union(enum) { ready: Selection, rejected, failed: Negotiator.Failure },
    };

    pub const Error = Negotiator.Error || error{ProtocolDisabled};
    pub const Options = struct {
        capabilities: ?capability.Directional = null,
        /// This and the next three options are passed to the negotiator; see `Negotiator.Options`.
        outbound_max: u16 = Negotiator.outbound_max_default,
        outbound_control_reserved: u16 = 0,
        inbound_per_connection_max: u16 = 16,
        inbound_connections: u16 = limits.connections_max_default,

        fn negotiation(options: Options) Negotiator.Options {
            return .{
                .outbound_max = options.outbound_max,
                .outbound_control_reserved = options.outbound_control_reserved,
                .inbound_per_connection_max = options.inbound_per_connection_max,
                .inbound_connections = options.inbound_connections,
            };
        }
    };

    pub fn validateOptions(options: Options) Error!void {
        try Negotiator.validateOptions(options.negotiation());
    }

    pub fn init(allocator: std.mem.Allocator, options: Options) Error!Router {
        var router: Router = .{ .negotiator = try Negotiator.init(allocator, options.negotiation()) };
        router.setCapabilities(initialCapabilities(options));
        return router;
    }

    pub fn deinit(self: *Router) void {
        self.negotiator.deinit();
        self.* = undefined;
    }

    pub fn initialCapabilities(options: Options) capability.Directional {
        return options.capabilities orelse .{ .receive = .{ .bits = .full }, .request = .{ .bits = .full } };
    }

    /// New outbound negotiations and unselected inbound proposals use the new capabilities.
    /// Outbound negotiations in progress keep their original candidate list, including
    /// later proposals. Selected streams retain their protocol.
    pub fn setCapabilities(self: *Router, active: capability.Directional) void {
        self.active_capabilities = active;
        self.supported.clear();
        self.meshsub_candidates.clear();
        for (std.enums.values(reqresp.Protocol)) |which| {
            if (active.receive.contains(.{ .reqresp = which })) {
                self.supported.appendAssumeCapacity(descriptor(.{ .reqresp = which }));
            }
        }
        for (meshsub.versions) |version| {
            const protocol: Protocol = .{ .meshsub = version };
            if (active.receive.contains(protocol)) {
                self.supported.appendAssumeCapacity(descriptor(protocol));
            }
            if (active.request.contains(protocol)) {
                self.meshsub_candidates.appendAssumeCapacity(descriptor(protocol));
            }
        }
        if (active.receive.contains(.identify)) {
            self.supported.appendAssumeCapacity(descriptor(.identify));
        }
        std.debug.assert(self.supported.count == active.receive.bits.count());
    }

    pub fn capabilities(self: *const Router) capability.Directional {
        return self.active_capabilities;
    }

    pub fn cancel(self: *Router, engine: *Engine, stream: Engine.StreamHandle) void {
        self.negotiator.cancel(engine, stream);
    }

    pub fn beginOutbound(
        self: *Router,
        engine: *Engine,
        conn: Engine.ConnectionHandle,
        protocol: Protocol,
        now: types.Now,
    ) Error!Engine.StreamHandle {
        if (!self.active_capabilities.request.contains(protocol)) return error.ProtocolDisabled;
        return self.negotiator.beginOutbound(engine, conn, &.{descriptor(protocol)}, now, .{
            .control = protocol == .reqresp and protocol.reqresp.isControl(),
        });
    }

    pub fn beginReqRespTimed(
        self: *Router,
        engine: *Engine,
        conn: Engine.ConnectionHandle,
        protocol: reqresp.Protocol,
        now: types.Now,
        timeout: std.Io.Duration,
        early_write: ?*@import("stream_io.zig").Outbox,
    ) Error!Engine.StreamHandle {
        if (!self.active_capabilities.request.contains(.{ .reqresp = protocol })) return error.ProtocolDisabled;
        if (timeout.nanoseconds <= 0) return error.InvalidLimits;
        const timeout_ms = now.deadlineMilliseconds(timeout) - now.millis();
        return self.negotiator.beginOutbound(engine, conn, &.{descriptor(.{ .reqresp = protocol })}, now, .{
            .control = protocol.isControl(),
            .timeout_ms = timeout_ms,
            .early_write = early_write,
        });
    }

    pub fn beginMeshsub(
        self: *Router,
        engine: *Engine,
        conn: Engine.ConnectionHandle,
        now: types.Now,
    ) Error!Engine.StreamHandle {
        if (self.meshsub_candidates.empty()) return error.ProtocolDisabled;
        return self.negotiator.beginOutbound(engine, conn, self.meshsub_candidates.constSlice(), now, .{});
    }

    pub fn transportEvents(
        self: *Router,
        engine: *Engine,
        events: []const Engine.Event,
        now: types.Now,
    ) void {
        for (events) |event| switch (event) {
            .stream_opened => |stream| {
                self.negotiator.acceptInbound(engine, stream, now) catch {
                    engine.closeStream(stream, types.app_error_negotiation_failed);
                };
            },
            .closed => |closed| self.negotiator.connectionClosed(engine, closed.conn),
            else => {},
        };
    }

    pub fn finishSelected(self: *Router, engine: *Engine, stream: Engine.StreamHandle, bytes: []const u8, now: types.Now) bool {
        return self.negotiator.finishSelected(engine, stream, bytes, now);
    }

    /// Ends the leftover borrows of the outcomes the last pump returned.
    pub fn releaseOutcomes(self: *Router) void {
        self.negotiator.releaseReported();
    }

    pub fn schedule(self: *const Router, outcome_capacity: usize) types.Schedule {
        return self.negotiator.schedule(outcome_capacity);
    }

    pub fn pump(self: *Router, engine: *Engine, now: types.Now, out: []Outcome) usize {
        std.debug.assert(out.len <= outcomes_per_pump);
        const raw = self.raw_outcomes[0..out.len];
        const count = self.negotiator.pump(engine, now, self.supported.constSlice(), raw);
        for (raw[0..count], out[0..count]) |result, *outcome| {
            if (result.direction == .inbound and result.result == .failed) {
                std.log.scoped(.network_quic).debug("inbound_negotiation_failed connection={d}:{d} stream={d} reason={s}", .{ result.stream.conn.index, result.stream.conn.generation, result.stream.id, @tagName(result.result.failed) });
            }
            const selected: ?Protocol = if (result.protocol_index) |index| Protocol.fromIndex(index) else null;
            outcome.* = .{
                .stream = result.stream,
                .direction = result.direction,
                .protocol = selected,
                .result = switch (result.result) {
                    .ready => |ready| blk: {
                        const protocol = selected.?;
                        if (engine.stream_capture) |capture| {
                            capture.selected(result.stream, protocol, result.direction, ready.leftover);
                        }
                        break :blk .{ .ready = .{
                            .protocol = protocol,
                            .leftover = ready.leftover,
                            .fin = ready.fin,
                        } };
                    },
                    .rejected => .rejected,
                    .failed => |failure| .{ .failed = failure },
                },
            };
        }
        return count;
    }

    fn descriptor(protocol: Protocol) Negotiator.Protocol {
        return .{ .id = protocol.id(), .index = protocol.index() };
    }

    comptime {
        std.debug.assert(capability.protocol_count <= Negotiator.supported_max);
    }
};

test {
    _ = @import("router_test.zig");
}
