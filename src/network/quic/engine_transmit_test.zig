const std = @import("std");
const constants = @import("../constants.zig");
const Engine = @import("Engine.zig");
const support = @import("test_support.zig");

const Pair = support.Pair;
const ConnectionHandle = Engine.ConnectionHandle;

const turns_max = 32;
const budget_max = 64;
/// quiche measures a timer's remaining time on its own clock, so the two engines' keys differ by
/// the real time between their calls.
const deadline_tolerance_ns = 50 * std.time.ns_per_ms;

const Scenario = struct {
    name: []const u8,
    dials: u8 = 0,
    bulk: bool = false,
    burst_max: u16,
    budget: u16,
    /// Turn 0 fails the connection of this datagram right after producing it.
    fail_at: ?usize = null,
};

const Turn = struct {
    owners: [budget_max]ConnectionHandle = undefined,
    count: usize = 0,
};

fn prepare(pair: *Pair, scenario: Scenario) !void {
    try pair.init(.{}, .{});
    errdefer pair.deinit();
    if (scenario.bulk) {
        const handles = try support.connectPair(pair);
        try pair.pump();
        const stream = try pair.client.openStream(handles.client);
        const bulk: [64 * 1_024]u8 = @splat(0xab);
        _ = try pair.client.write(stream, &bulk, false);
    }
    for (0..scenario.dials) |_| _ = try pair.dial();
}

/// The send loop Transport.flush ran before transmitIterator.
fn sendTurnOracle(engine: *Engine, now: Engine.Now, scenario: Scenario, fail_at: ?usize) Turn {
    var turn: Turn = .{};
    var buffer: [constants.datagram_size_max]u8 = undefined;
    for (0..engine.dirtyCount() + scenario.budget) |_| {
        if (turn.count == scenario.budget) break;
        const conn = engine.nextDirty() orelse break;
        var burst: u16 = 0;
        const drained = while (burst < scenario.burst_max and turn.count < scenario.budget) : (burst += 1) {
            _ = engine.sendOne(conn, now, &buffer) orelse break true;
            turn.owners[turn.count] = conn;
            if (fail_at == turn.count) _ = engine.failSend(conn);
            turn.count += 1;
        } else false;
        engine.finishBurst(conn, now, drained);
    }
    engine.finishFlush(now);
    return turn;
}

fn sendTurnPolled(engine: *Engine, now: Engine.Now, scenario: Scenario, fail_at: ?usize, backlog: *bool) Turn {
    var turn: Turn = .{};
    var buffer: [constants.datagram_size_max]u8 = undefined;
    var transmits = engine.transmitIterator(scenario.burst_max);
    for (0..scenario.budget) |_| {
        const transmit = transmits.next(now, &buffer) orelse break;
        turn.owners[turn.count] = transmit.conn;
        if (fail_at == turn.count) _ = engine.failSend(transmit.conn);
        turn.count += 1;
    }
    transmits.finish(now);
    backlog.* = engine.backlog();
    return turn;
}

fn expectSameTurns(scenario: Scenario) !void {
    var oracle: Pair = .{};
    try prepare(&oracle, scenario);
    defer oracle.deinit();
    var polled: Pair = .{};
    try prepare(&polled, scenario);
    defer polled.deinit();
    try expectSameTurnsFrom(&oracle, &polled, scenario);
}

/// Runs flush turns on both pairs until the oracle has no backlog; at least one turn.
fn expectSameTurnsFrom(oracle: *Pair, polled: *Pair, scenario: Scenario) !void {
    const now = oracle.now;
    var turn_index: usize = 0;
    while (turn_index < turns_max and oracle.client.backlog()) : (turn_index += 1) {
        const fail_at = if (turn_index == 0) scenario.fail_at else null;
        const expected = sendTurnOracle(&oracle.client, now, scenario, fail_at);
        var backlog = false;
        const actual = sendTurnPolled(&polled.client, now, scenario, fail_at, &backlog);
        errdefer std.debug.print("scenario {s} turn {d}\n", .{ scenario.name, turn_index });
        try std.testing.expectEqual(expected.count, actual.count);
        for (expected.owners[0..expected.count], actual.owners[0..actual.count], 0..) |want, got, index| {
            errdefer std.debug.print("datagram {d}\n", .{index});
            try std.testing.expectEqual(want, got);
        }
        try std.testing.expectEqual(oracle.client.backlog(), backlog);
        try expectSameDeadlines(&oracle.client, &polled.client);
    }
    try std.testing.expect(turn_index > 0);
    try std.testing.expect(!oracle.client.backlog());
    try std.testing.expect(!polled.client.backlog());
}

fn expectSameDeadlines(expected: *const Engine, actual: *const Engine) !void {
    try expectCloseDeadline(expected.nextDeadlineNs(), actual.nextDeadlineNs());
    for (0..expected.registry.slots.len) |index| {
        errdefer std.debug.print("slot {d}\n", .{index});
        try expectCloseDeadline(expected.registry.timers.get(@intCast(index)), actual.registry.timers.get(@intCast(index)));
    }
}

fn expectCloseDeadline(expected: ?u64, actual: ?u64) !void {
    try std.testing.expectEqual(expected == null, actual == null);
    const want = expected orelse return;
    const got = actual.?;
    try std.testing.expect(@max(want, got) - @min(want, got) <= deadline_tolerance_ns);
}

test "transmitIterator sends the same connections per turn as the burst loop it replaced" {
    const scenarios = [_]Scenario{
        .{ .name = "many connections, few datagrams", .dials = 5, .burst_max = 2, .budget = 3 },
        .{ .name = "one connection over the turn budget", .bulk = true, .burst_max = 16, .budget = 5 },
        .{ .name = "burst limit below a connection's output", .bulk = true, .dials = 2, .burst_max = 2, .budget = 16 },
        .{ .name = "open connection fails mid-burst", .bulk = true, .dials = 2, .burst_max = 4, .budget = 16, .fail_at = 1 },
        .{ .name = "turn ends mid-burst", .bulk = true, .dials = 1, .burst_max = 4, .budget = 3 },
    };
    for (scenarios) |scenario| try expectSameTurns(scenario);
}

test "reportSendFailure drops unreachable authenticated output and fails everything else" {
    var pair: Pair = .{};
    try pair.init(.{}, .{});
    defer pair.deinit();
    const handles = try support.connectPair(&pair);
    const handshake = try pair.dial();
    var transmits = pair.client.transmitIterator(1);
    try std.testing.expectEqual(.dropped, transmits.reportSendFailure(handles.client, .destination_unreachable));
    try std.testing.expectEqual(.closed, transmits.reportSendFailure(handles.client, .other));
    try std.testing.expectEqual(.already_closed, transmits.reportSendFailure(handles.client, .other));
    try std.testing.expectEqual(.closed, transmits.reportSendFailure(handshake, .destination_unreachable));
    transmits.finish(pair.now);
}

const DialScenario = struct {
    name: []const u8,
    /// Connections dirty before the dial under test.
    others: u8 = 0,
    burst_max: u16,
    budget: u16,
};

fn prepareDials(pair: *Pair, dials: usize) !void {
    try pair.init(.{}, .{});
    errdefer pair.deinit();
    for (0..dials) |_| _ = try pair.dial();
}

/// The send Transport.dialPeer ran before transmitIteratorFor: one burst, then sent.
fn dialSendOracle(engine: *Engine, conn: ConnectionHandle, now: Engine.Now, burst_max: u16, budget: u16) usize {
    var buffer: [constants.datagram_size_max]u8 = undefined;
    var count: usize = 0;
    const drained = while (count < burst_max and count < budget) : (count += 1) {
        _ = engine.sendOne(conn, now, &buffer) orelse break true;
    } else false;
    engine.finishBurst(conn, now, drained);
    engine.finishFlush(now);
    return count;
}

fn dialSendPolled(engine: *Engine, conn: ConnectionHandle, now: Engine.Now, burst_max: u16, budget: u16) !usize {
    var buffer: [constants.datagram_size_max]u8 = undefined;
    var count: usize = 0;
    var transmits = engine.transmitIteratorFor(conn, burst_max);
    for (0..budget) |_| {
        const transmit = transmits.next(now, &buffer) orelse break;
        try std.testing.expectEqual(conn, transmit.conn);
        count += 1;
    }
    transmits.finish(now);
    return count;
}

fn expectSameDial(scenario: DialScenario) !void {
    errdefer std.debug.print("dial scenario {s}\n", .{scenario.name});
    var oracle: Pair = .{};
    try prepareDials(&oracle, scenario.others);
    defer oracle.deinit();
    var polled: Pair = .{};
    try prepareDials(&polled, scenario.others);
    defer polled.deinit();
    const now = oracle.now;

    const oracle_conn = try oracle.dial();
    const polled_conn = try polled.dial();
    try std.testing.expectEqual(oracle_conn, polled_conn);

    const expected = dialSendOracle(&oracle.client, oracle_conn, now, scenario.burst_max, scenario.budget);
    const actual = try dialSendPolled(&polled.client, polled_conn, now, scenario.burst_max, scenario.budget);
    try std.testing.expectEqual(expected, actual);
    try std.testing.expect(actual > 0);
    try std.testing.expectEqual(oracle.client.backlog(), polled.client.backlog());
    try std.testing.expectEqual(oracle.client.dirtyCount(), polled.client.dirtyCount());
    try expectSameDeadlines(&oracle.client, &polled.client);

    // The dial's place in the dirty queue shows in the following flush turns.
    try expectSameTurnsFrom(&oracle, &polled, .{ .name = scenario.name, .burst_max = scenario.burst_max, .budget = 4 });
}

test "transmitIteratorFor sends and requeues the dial like the burst it replaced" {
    const scenarios = [_]DialScenario{
        .{ .name = "dial drains behind dirty peers", .others = 3, .burst_max = 16, .budget = 64 },
        .{ .name = "dial cut by budget", .others = 2, .burst_max = 16, .budget = 1 },
    };
    for (scenarios) |scenario| try expectSameDial(scenario);
}
