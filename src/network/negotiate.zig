const std = @import("std");
const time = @import("time.zig");
const Engine = @import("quic/Engine.zig");
const index_list = @import("index_list.zig");
const multistream = @import("wire/multistream.zig");
const stream_io = @import("stream_io.zig");
const types = @import("types.zig");
const DeadlineHeap = @import("deadline_heap.zig").DeadlineHeap;
const limits = @import("quic/limits.zig");

const assert = std.debug.assert;
const Handle = Engine.Handle;
const StreamHandle = Engine.StreamHandle;
const StreamError = Engine.StreamError;

pub const Negotiator = struct {
    /// Increases each time a negotiation is released, in either direction, and never decreases.
    /// Callers refused with `NegotiationTableFull` can retry when it changes.
    release_revision: u64 = 0,
    allocator: std.mem.Allocator,
    /// One item per stream being negotiated; unused items are `.free`.
    /// `negotiations[0..outbound_max]` is for outbound streams, shared by all connections.
    /// After that, each connection has `inbound_per_connection_max` items of its own for inbound
    /// streams.
    negotiations: []Negotiation,
    /// How many concurrent outbound negotiations are kept for control requests such as Status,
    /// Ping and Goodbye, so ordinary requests cannot block them by using the whole limit.
    outbound_control_reserved: u16 = 0,
    /// How many inbound streams one connection may negotiate at once. Further streams are refused.
    inbound_per_connection_max: u16,
    /// How many outbound negotiations may be open at once across all connections, control requests
    /// included.
    outbound_max: u16,
    /// Negotiations that can progress now: new, handed a stream event, or cut short.
    ready: index_list.List = .{},
    /// Outcomes waiting for output capacity, in completion order.
    pending: index_list.List = .{},
    /// Delivered outcomes whose leftover bytes stay borrowed until `releaseReported`.
    reported: index_list.List = .{},
    /// Unfinished negotiations keyed on started_ms + timeout_ms.
    timeouts: DeadlineHeap,
    /// Total times `pump` has advanced a negotiation.
    visits: u64 = 0,

    /// How many outbound negotiations may be open at once when the caller does not choose a limit.
    pub const outbound_max_default: u16 = 256;
    /// The largest `outbound_max` a caller may configure. This bounds the memory reserved for
    /// outbound negotiations, which is all allocated at init.
    pub const outbound_max_ceiling: u16 = 4_096;
    /// Fails a negotiation that takes longer. `beginOutbound` callers can set their own limit.
    pub const negotiate_timeout_ms: u64 = 10_000;
    /// How many protocols this node can offer to accept on an inbound stream.
    pub const supported_max = multistream.supported_max;
    pub const Protocol = multistream.Protocol;
    /// Received bytes one negotiation can hold, enough for two of the longest messages. Up to this
    /// many leftover bytes are handed to the selected protocol.
    pub const inbox_capacity: usize = 2 * multistream.message_length_max;
    /// Bytes one negotiation can queue to send, enough for four of the longest messages. Also limits
    /// the final response given to `finishSelected`.
    pub const outbox_capacity: usize = multistream.listener_write_max;

    pub const Error = error{ NegotiationTableFull, InvalidLimits } || multistream.Error ||
        StreamError || std.mem.Allocator.Error;

    pub const Failure = enum { timeout, malformed, stream_closed, transport, overflow, exhausted };

    /// For a listener, the selection reply is queued in QUIC but may not have been sent.
    /// Resetting the write side can discard it; use `finishSelected` to end with a final response.
    pub const Ready = struct {
        /// Bytes read past the negotiation that belong to the selected protocol. Borrowed until
        /// `releaseReported`, so copy or consume them before then.
        leftover: []const u8,
        /// The peer finished or reset its side; nothing follows `leftover`.
        fin: bool,
    };

    pub const Outcome = struct {
        stream: StreamHandle,
        direction: types.Direction = .inbound,
        protocol_index: ?u8 = null,
        result: Result,

        pub const Result = union(enum) {
            ready: Ready,
            rejected,
            failed: Failure,
        };
    };

    const State = enum { free, negotiating, pending, reported };
    const candidates_max = multistream.proposals_max;

    const Role = union(enum) {
        dialer: multistream.Dialer,
        listener: multistream.Listener,
    };

    const Negotiation = struct {
        state: State = .free,
        control: bool = false,
        stream: StreamHandle = undefined,
        started_ms: u64 = 0,
        timeout_ms: u64 = negotiate_timeout_ms,
        role: Role = undefined,
        selected: ?u8 = null,
        candidates: [candidates_max]Protocol = undefined,
        candidates_len: u8 = 0,
        candidate: u8 = 0,
        pending_result: Outcome.Result = undefined,
        /// The peer finished or reset its side, so it will send nothing more.
        fin_seen: bool = false,
        /// `finishSelected` is sending the final response; the negotiation is released once QUIC has
        /// accepted it, or on failure.
        finishing_selected: bool = false,
        /// Send progress through `out_buffer`.
        outbox: stream_io.Outbox = .{},
        /// Holds the bytes `outbox` is sending.
        out_buffer: [outbox_capacity]u8 = undefined,
        inbox: stream_io.Inbox(inbox_capacity) = .{},
        /// On `ready` while negotiating and able to progress without a new stream event.
        ready_link: index_list.Link = .{},
        /// On `pending` or `reported`, matching the state.
        outcome_link: index_list.Link = .{},
    };

    pub const Options = struct {
        /// How many outbound negotiations may be open at once across all connections.
        outbound_max: u16 = outbound_max_default,
        /// How many of `outbound_max` are kept for control requests.
        outbound_control_reserved: u16 = 0,
        /// How many inbound streams one connection may negotiate at once.
        inbound_per_connection_max: u16 = 16,
        /// The engine's `connections_max`; each connection has its own inbound negotiation limit.
        /// TODO: reject a value below the engine's `connections_max` at setup. A smaller value
        /// refuses every inbound stream on the connections past it.
        inbound_connections: u16 = limits.connections_max_default,
    };

    pub fn validateOptions(options: Options) Error!void {
        const outbound_max = options.outbound_max;
        if (options.outbound_control_reserved > outbound_max) return error.InvalidLimits;
        if (options.inbound_per_connection_max == 0 or options.inbound_per_connection_max > limits.peer_streams_bidi or
            options.inbound_connections > limits.connections_max_ceiling) return error.InvalidLimits;
        if (outbound_max == 0 or outbound_max > outbound_max_ceiling) {
            return error.InvalidLimits;
        }
    }

    pub fn init(allocator: std.mem.Allocator, options: Options) Error!Negotiator {
        try validateOptions(options);
        const outbound_max = options.outbound_max;
        const negotiations = try allocator.alloc(Negotiation, @as(usize, outbound_max) + @as(usize, options.inbound_connections) * options.inbound_per_connection_max);
        errdefer allocator.free(negotiations);
        @memset(negotiations, .{});
        const timeouts = try DeadlineHeap.init(allocator, @intCast(negotiations.len));
        return .{
            .allocator = allocator,
            .negotiations = negotiations,
            .timeouts = timeouts,
            .outbound_max = outbound_max,
            .outbound_control_reserved = options.outbound_control_reserved,
            .inbound_per_connection_max = options.inbound_per_connection_max,
        };
    }

    pub fn deinit(self: *Negotiator) void {
        self.timeouts.deinit(self.allocator);
        self.allocator.free(self.negotiations);
        self.* = undefined;
    }

    pub fn negotiatingCount(self: *const Negotiator) usize {
        var count: usize = 0;
        for (self.negotiations) |*negotiation| {
            if (negotiation.state == .negotiating) count += 1;
        }
        assert(count <= self.negotiations.len);
        return count;
    }

    /// Copies the bounded offer list; protocol strings must outlive negotiation.
    pub fn beginOutbound(
        self: *Negotiator,
        engine: *Engine,
        conn: Handle,
        protocols: []const Protocol,
        now: types.Now,
        options: struct { control: bool = false, timeout_ms: u64 = negotiate_timeout_ms },
    ) Error!StreamHandle {
        const timeout_ms = options.timeout_ms;
        const control = options.control;
        if (timeout_ms == 0) return error.InvalidLimits;
        if (protocols.len == 0 or protocols.len > candidates_max) return error.InvalidLimits;
        for (protocols) |protocol| {
            if (protocol.id.len > multistream.protocol_id_length_max) return error.TooLong;
        }
        const index = self.findFreeOutbound(control) orelse return error.NegotiationTableFull;
        const negotiation = &self.negotiations[index];
        assert(negotiation.state == .free);
        const dialer = try multistream.Dialer.init(protocols[0].id);
        @memcpy(negotiation.candidates[0..protocols.len], protocols);
        negotiation.candidates_len = @intCast(protocols.len);
        negotiation.candidate = 0;
        const hello = try dialer.initialWrite(&negotiation.out_buffer);
        const stream = try engine.openStream(conn);
        engine.bindStream(stream, routeOf(index)) catch unreachable;
        negotiation.control = control;
        negotiation.stream = stream;
        negotiation.started_ms = now.millis();
        negotiation.timeout_ms = timeout_ms;
        negotiation.role = .{ .dialer = dialer };
        negotiation.selected = null;
        negotiation.fin_seen = false;
        negotiation.finishing_selected = false;
        negotiation.inbox = .{};
        negotiation.outbox = .{};
        negotiation.outbox.queue(hello, false);
        self.begin(index);
        assert(negotiation.outbox.bytes.len == hello.len);
        return stream;
    }

    pub fn acceptInbound(
        self: *Negotiator,
        engine: *Engine,
        stream: StreamHandle,
        now: types.Now,
    ) Error!void {
        const first = @as(usize, self.outbound_max) + @as(usize, stream.conn.index) * self.inbound_per_connection_max;
        if (first >= self.negotiations.len) return error.InvalidLimits;
        for (first..first + self.inbound_per_connection_max) |index| {
            if (self.negotiations[index].state != .free) continue;
            self.initInbound(engine, index, stream, now);
            return;
        }
        return error.NegotiationTableFull;
    }

    fn initInbound(self: *Negotiator, engine: *Engine, index: usize, stream: StreamHandle, now: types.Now) void {
        const negotiation = &self.negotiations[index];
        assert(negotiation.state == .free);
        // A stale handle has no events to route; its negotiation fails on the first read.
        engine.bindStream(stream, routeOf(index)) catch {};
        negotiation.stream = stream;
        negotiation.started_ms = now.millis();
        negotiation.timeout_ms = negotiate_timeout_ms;
        negotiation.control = false;
        negotiation.role = .{ .listener = .{} };
        negotiation.selected = null;
        negotiation.fin_seen = false;
        negotiation.finishing_selected = false;
        negotiation.inbox = .{};
        negotiation.outbox = .{};
        self.begin(index);
    }

    fn begin(self: *Negotiator, index: usize) void {
        const negotiation = &self.negotiations[index];
        assert(!negotiation.ready_link.linked and !negotiation.outcome_link.linked);
        negotiation.state = .negotiating;
        self.timeouts.set(@intCast(index), negotiation.started_ms +| negotiation.timeout_ms);
        self.markReady(index);
    }

    fn markReady(self: *Negotiator, index: usize) void {
        assert(self.negotiations[index].state == .negotiating);
        _ = self.ready.insert(self.negotiations, "ready_link", @intCast(index));
    }

    /// Records an outcome for delivery. A pending outcome may be replaced by a later failure.
    fn settle(self: *Negotiator, index: usize, result: Outcome.Result) void {
        const negotiation = &self.negotiations[index];
        assert(negotiation.state == .negotiating or negotiation.state == .pending);
        if (negotiation.ready_link.linked) self.ready.remove(self.negotiations, "ready_link", @intCast(index));
        self.timeouts.clear(@intCast(index));
        negotiation.pending_result = result;
        if (negotiation.state == .negotiating) self.pending.append(self.negotiations, "outcome_link", @intCast(index));
        negotiation.state = .pending;
    }

    fn release(self: *Negotiator, index: usize) void {
        const negotiation = &self.negotiations[index];
        if (negotiation.state != .free) self.release_revision += 1;
        if (negotiation.ready_link.linked) self.ready.remove(self.negotiations, "ready_link", @intCast(index));
        switch (negotiation.state) {
            .pending => self.pending.remove(self.negotiations, "outcome_link", @intCast(index)),
            .reported => self.reported.remove(self.negotiations, "outcome_link", @intCast(index)),
            .negotiating, .free => {},
        }
        self.timeouts.clear(@intCast(index));
        negotiation.state = .free;
    }

    /// Handles a stream event routed to `negotiations[index]`. The event is dropped if that item no
    /// longer holds the stream.
    pub fn streamReady(self: *Negotiator, index: u24, stream: StreamHandle) void {
        if (index >= self.negotiations.len) return;
        const negotiation = &self.negotiations[index];
        if (negotiation.state != .negotiating or !std.meta.eql(negotiation.stream, stream)) return;
        self.markReady(index);
    }

    pub fn schedule(self: *const Negotiator, outcome_capacity: usize) types.Schedule {
        return .{
            .runnable = self.ready.len > 0 or self.reported.len > 0 or
                // With no room for outcomes, `pump` cannot deliver any and the caller would spin.
                (self.pending.len > 0 and outcome_capacity > 0),
            .deadline = time.optionalMilliseconds(if (self.timeouts.peek()) |top| top.deadline else null),
        };
    }

    /// Keeps a selected listener's negotiation open until a bounded final response and FIN are queued.
    /// Call before releasing the outcome borrow; `bytes` are copied and may be stack-owned.
    pub fn finishSelected(self: *Negotiator, engine: *Engine, stream: StreamHandle, bytes: []const u8, now: types.Now) bool {
        if (bytes.len > outbox_capacity) return false;
        var index = self.reported.head;
        while (index != index_list.none) : (index = self.negotiations[index].outcome_link.next) {
            const negotiation = &self.negotiations[index];
            if (!std.meta.eql(negotiation.stream, stream)) continue;
            if (negotiation.role != .listener or negotiation.pending_result != .ready) return false;
            engine.bindStream(stream, routeOf(index)) catch return false;
            self.reported.remove(self.negotiations, "outcome_link", index);
            @memcpy(negotiation.out_buffer[0..bytes.len], bytes);
            negotiation.outbox.queue(negotiation.out_buffer[0..bytes.len], true);
            negotiation.finishing_selected = true;
            negotiation.started_ms = now.millis();
            self.begin(index);
            return true;
        }
        return false;
    }

    /// Ends the leftover borrows of every delivered outcome, freeing their negotiations.
    pub fn releaseReported(self: *Negotiator) void {
        var released: usize = 0;
        while (self.reported.pop(self.negotiations, "outcome_link")) |index| : (released += 1) {
            assert(released < self.negotiations.len);
            assert(self.negotiations[index].state == .reported);
            self.negotiations[index].state = .free;
            self.release_revision += 1;
        }
    }

    pub fn pump(
        self: *Negotiator,
        engine: *Engine,
        now: types.Now,
        supported: []const Protocol,
        outcomes: []Outcome,
    ) usize {
        assert(supported.len <= supported_max);
        self.releaseReported();
        // An expired negotiation fails on its next advance.
        var expired: usize = 0;
        while (self.timeouts.popDue(now.millis())) |index| : (expired += 1) {
            assert(expired < self.negotiations.len);
            self.markReady(index);
        }
        // Negotiations re-marked while serviced wait for the next pump.
        const serviced = self.ready.len;
        for (0..serviced) |_| {
            const index = self.ready.pop(self.negotiations, "ready_link").?;
            self.visits += 1;
            if (self.advance(engine, index, now, supported)) |outcome| self.settle(index, outcome.result);
        }
        var count: usize = 0;
        while (count < outcomes.len) : (count += 1) {
            const index = self.pending.pop(self.negotiations, "outcome_link") orelse break;
            const negotiation = &self.negotiations[index];
            assert(negotiation.state == .pending);
            outcomes[count] = .{
                .stream = negotiation.stream,
                .direction = direction(negotiation),
                .protocol_index = switch (negotiation.role) {
                    .dialer => negotiation.candidates[negotiation.candidate].index,
                    .listener => negotiation.selected,
                },
                .result = negotiation.pending_result,
            };
            negotiation.state = .reported;
            self.reported.append(self.negotiations, "outcome_link", index);
        }
        assert(count <= outcomes.len);
        if (@import("builtin").is_test) self.checkInvariants(engine, now);
        return count;
    }

    pub fn connectionClosed(self: *Negotiator, engine: *Engine, conn: Handle) void {
        for (self.negotiations, 0..) |*negotiation, index| {
            if (negotiation.state != .negotiating and negotiation.state != .pending) continue;
            if (!std.meta.eql(negotiation.stream.conn, conn)) continue;
            if (negotiation.finishing_selected) {
                engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
                self.release(index);
            } else self.settle(index, fail(engine, negotiation, .stream_closed).result);
        }
    }

    pub fn cancel(self: *Negotiator, engine: *Engine, stream: StreamHandle) void {
        const bound = engine.route(stream);
        if (bound != null and bound.?.owner == .negotiation) {
            const index = bound.?.row;
            if (index < self.negotiations.len and self.negotiations[index].state != .free and std.meta.eql(self.negotiations[index].stream, stream)) self.release(index);
        } else for (self.negotiations, 0..) |*negotiation, index| {
            if (negotiation.state == .free or !std.meta.eql(negotiation.stream, stream)) continue;
            self.release(index);
        }
        engine.closeStream(stream, types.app_error_negotiation_failed);
    }

    /// Cancels current negotiations and ends outcome borrows. Future admission remains enabled.
    pub fn cancelAll(self: *Negotiator, engine: *Engine) void {
        for (self.negotiations, 0..) |*negotiation, index| {
            if (negotiation.state == .free) continue;
            engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
            self.release(index);
        }
    }

    fn findFreeOutbound(self: *Negotiator, control: bool) ?usize {
        if (!control and self.outbound_control_reserved > 0) {
            var ordinary: usize = 0;
            for (self.negotiations[0..self.outbound_max]) |*negotiation| {
                if (negotiation.state != .free and !negotiation.control) ordinary += 1;
            }
            if (ordinary >= self.outbound_max - self.outbound_control_reserved) return null;
        }
        for (self.negotiations[0..self.outbound_max], 0..) |*negotiation, index| {
            if (negotiation.state == .free) return index;
        }
        return null;
    }

    /// Returns an outcome when negotiation ended. One that can progress without a new
    /// stream event goes back on `ready`.
    fn advance(self: *Negotiator, engine: *Engine, index: usize, now: types.Now, supported: []const Protocol) ?Outcome {
        const negotiation = &self.negotiations[index];
        assert(negotiation.state == .negotiating);
        if (negotiation.finishing_selected) {
            self.finishSelectedWrite(engine, index, now);
            return null;
        }
        const waited_ms = now.millis() -| negotiation.started_ms;
        if (waited_ms >= negotiation.timeout_ms) return fail(engine, negotiation, .timeout);
        const flushed = negotiation.outbox.pump(engine, negotiation.stream) catch |err|
            return failStream(engine, negotiation, err);
        if (flushed != .done) {
            if (flushed == .yielded) self.markReady(index);
            return null;
        }
        if (negotiation.selected != null) return readyOutcome(negotiation);
        if (negotiation.inbox.free() == 0) return fail(engine, negotiation, .overflow);
        const read = negotiation.inbox.fill(engine, negotiation.stream) catch |err|
            return failStream(engine, negotiation, err);
        if (negotiation.inbox.len == 0 and !read.fin) return null;
        if (read.fin) negotiation.fin_seen = true;
        var again = read.len > 0;
        switch (negotiation.role) {
            .dialer => |*dialer| {
                const outcome = dialer.feed(negotiation.inbox.slice()) catch
                    return fail(engine, negotiation, .malformed);
                negotiation.inbox.drop(outcome.consumed);
                switch (outcome.status) {
                    .accepted => return readyOutcome(negotiation),
                    .rejected => {
                        if (!negotiation.fin_seen and negotiation.candidate + 1 < negotiation.candidates_len) {
                            if (proposeNext(engine, negotiation, dialer)) |failed| return failed;
                            self.markReady(index);
                            return null;
                        }
                        engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
                        return .{ .stream = negotiation.stream, .result = .rejected };
                    },
                    .pending => {},
                }
            },
            .listener => |*listener| {
                const outcome = listener.feed(negotiation.inbox.slice(), supported, &negotiation.out_buffer) catch
                    return fail(engine, negotiation, .malformed);
                negotiation.inbox.drop(outcome.consumed);
                if (outcome.write.len > 0) {
                    negotiation.outbox.queue(outcome.write, false);
                    again = true;
                }
                switch (outcome.status) {
                    .selected => |selected| {
                        negotiation.selected = selected;
                        const replied = negotiation.outbox.pump(engine, negotiation.stream) catch |err|
                            return failStream(engine, negotiation, err);
                        if (replied == .yielded) self.markReady(index);
                        return if (replied == .done) readyOutcome(negotiation) else null;
                    },
                    .failed => return fail(engine, negotiation, .exhausted),
                    .pending => {},
                }
            },
        }
        if (read.fin) return fail(engine, negotiation, .stream_closed);
        if (again) self.markReady(index);
        return null;
    }

    fn finishSelectedWrite(self: *Negotiator, engine: *Engine, index: usize, now: types.Now) void {
        const negotiation = &self.negotiations[index];
        if (now.millis() -| negotiation.started_ms >= negotiation.timeout_ms) {
            engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
            self.release(index);
            return;
        }
        const progress = negotiation.outbox.pump(engine, negotiation.stream) catch {
            engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
            self.release(index);
            return;
        };
        switch (progress) {
            .blocked => {},
            .yielded => self.markReady(index),
            .done => {
                engine.shutdown(negotiation.stream, .read, 0);
                self.release(index);
            },
        }
    }

    /// Test builds check, after every pump, that the lists and the heap match the negotiation states,
    /// that none with work is off `ready`, and that each live stream routes to its negotiation.
    fn checkInvariants(self: *const Negotiator, engine: *const Engine, now: types.Now) void {
        var marked: usize = 0;
        var outcomes: usize = 0;
        for (self.negotiations, 0..) |*negotiation, index| {
            marked += @intFromBool(negotiation.ready_link.linked);
            outcomes += @intFromBool(negotiation.outcome_link.linked);
            assert(!negotiation.ready_link.linked or negotiation.state == .negotiating);
            assert(negotiation.outcome_link.linked == (negotiation.state == .pending or negotiation.state == .reported));
            const key = self.timeouts.get(@intCast(index));
            if (negotiation.state != .negotiating) {
                assert(key == null);
                continue;
            }
            assert(key.? == negotiation.started_ms +| negotiation.timeout_ms);
            // An expired negotiation is serviced by the pump that sees its key due.
            assert(key.? > now.millis() or negotiation.ready_link.linked);
            const bound = engine.route(negotiation.stream) orelse continue;
            assert(bound.owner == .negotiation and bound.row == index);
            if (negotiation.ready_link.linked) continue;
            const stream = engine.streamWaits(negotiation.stream) orelse continue;
            if (!negotiation.outbox.idle()) {
                assert(stream.write_waiting);
            } else if (negotiation.selected == null) assert(!stream.read_open);
        }
        assert(marked == self.ready.len);
        assert(outcomes == self.pending.len + self.reported.len);
    }

    fn routeOf(index: usize) types.Route {
        return .{ .owner = .negotiation, .row = @intCast(index) };
    }

    /// Returns a failure when the next proposal cannot be encoded.
    fn proposeNext(engine: *Engine, negotiation: *Negotiation, dialer: *multistream.Dialer) ?Outcome {
        assert(negotiation.candidate + 1 < negotiation.candidates_len);
        negotiation.candidate += 1;
        dialer.* = .{
            .protocol = negotiation.candidates[negotiation.candidate].id,
            .header_seen = true,
        };
        const proposal = multistream.encodeMessage(dialer.protocol, &negotiation.out_buffer) catch
            return fail(engine, negotiation, .transport);
        negotiation.outbox.queue(proposal, false);
        return null;
    }

    fn direction(negotiation: *const Negotiation) types.Direction {
        return switch (negotiation.role) {
            .dialer => .outbound,
            .listener => .inbound,
        };
    }

    fn readyOutcome(negotiation: *const Negotiation) Outcome {
        assert(negotiation.outbox.idle());
        return .{ .stream = negotiation.stream, .result = .{ .ready = .{
            .leftover = negotiation.inbox.slice(),
            .fin = negotiation.fin_seen,
        } } };
    }

    fn fail(engine: *Engine, negotiation: *const Negotiation, failure: Failure) Outcome {
        engine.closeStream(negotiation.stream, types.app_error_negotiation_failed);
        return .{ .stream = negotiation.stream, .result = .{ .failed = failure } };
    }

    fn failStream(engine: *Engine, negotiation: *const Negotiation, err: StreamError) Outcome {
        const failure: Failure = switch (err) {
            error.StaleHandle, error.UnknownStream, error.StreamStopped => .stream_closed,
            else => .transport,
        };
        return fail(engine, negotiation, failure);
    }

    comptime {
        // Memory budget per item, not a wire limit.
        assert(@sizeOf(Negotiation) <= 1_536);
        assert(supported_max < std.math.maxInt(u8));
        assert(outbound_max_default <= outbound_max_ceiling);
        assert(2 * multistream.message_length_max <= outbox_capacity);
    }
};

test {
    _ = @import("negotiate_test.zig");
}
