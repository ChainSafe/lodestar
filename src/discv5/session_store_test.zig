const std = @import("std");
const SessionStore = @import("SessionStore.zig");
const test_support = @import("test_support.zig");

const fakeEndpoint = test_support.fakeEndpoint;

test "session store keeps key direction and bounded nonces" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 2, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const read_key = @as([16]u8, @splat(0x11));
    const write_key = @as([16]u8, @splat(0x22));
    const active = SessionStore.Session{ .read_key = read_key, .write_key = write_key };
    table.install(peer, &active, 1);

    try std.testing.expectEqual(read_key, table.get(peer).?.value.read_key);
    try std.testing.expect(table.refresh(peer, 2));
    const first = table.outbound(peer, &(@as([8]u8, @splat(0x33))), 3).?;
    try std.testing.expectEqual(write_key, first.write_key);
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 1 }, first.nonce[0..4]);
    try std.testing.expectEqualSlices(u8, &(@as([8]u8, @splat(0x33))), first.nonce[4..]);
    const second = table.outbound(peer, &(@as([8]u8, @splat(0x44))), 4).?;
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 2 }, second.nonce[0..4]);
}

test "session store rejects zero and excessive configured capacities" {
    var table: SessionStore = undefined;
    try std.testing.expectError(
        error.InvalidCapacity,
        table.init(std.testing.allocator, 0, 1),
    );
    try std.testing.expectError(
        error.InvalidCapacity,
        table.init(std.testing.allocator, SessionStore.session_capacity_max + 1, 1),
    );
    try std.testing.expectError(
        error.InvalidCapacity,
        table.init(std.testing.allocator, 1, SessionStore.challenge_capacity_max + 1),
    );
}

test "nonce counter wraps and keeps the session" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const key = @as([16]u8, @splat(0x11));
    const active = SessionStore.Session{
        .read_key = key,
        .write_key = key,
        .nonce_counter = std.math.maxInt(u32),
    };
    table.install(peer, &active, 1);
    const wrapped = table.outbound(peer, &(@as([8]u8, @splat(0x22))), 2).?;
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 0 }, wrapped.nonce[0..4]);
    try std.testing.expectEqual(@as(usize, 1), table.sessions.count());
}

test "challenge churn preserves established sessions" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 2);
    defer table.deinit(std.testing.allocator);
    const established = fakeEndpoint(1, 9_001);
    const key = @as([16]u8, @splat(0x11));
    const active = SessionStore.Session{ .read_key = key, .write_key = key };
    table.install(established, &active, 1);
    const challenge = @as([63]u8, @splat(0x55));
    try std.testing.expect(table.putChallenge(fakeEndpoint(2, 9_002), &challenge, null, 2));
    try std.testing.expect(table.putChallenge(fakeEndpoint(3, 9_003), &challenge, null, 3));
    try std.testing.expect(table.putChallenge(fakeEndpoint(4, 9_004), &challenge, null, 4));

    try std.testing.expectEqual(@as(usize, 1), table.sessions.count());
    try std.testing.expectEqual(key, table.get(established).?.value.read_key);
    try std.testing.expect(table.findChallenge(fakeEndpoint(2, 9_002)) == null);
    try std.testing.expect(table.findChallenge(fakeEndpoint(3, 9_003)) != null);
    try std.testing.expect(table.findChallenge(fakeEndpoint(4, 9_004)) != null);
}

test "install preserves a challenge until explicit consumption" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 2, 2);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const challenge = @as([63]u8, @splat(0x55));
    try std.testing.expect(table.putChallenge(peer, &challenge, null, 10));
    var replacement = challenge;
    replacement[0] = 0x66;
    try std.testing.expect(!table.putChallenge(peer, &replacement, null, 11));
    try std.testing.expectEqual(challenge, table.findChallenge(peer).?.data);
    try std.testing.expectEqual(@as(usize, 0), table.expireChallenges(19, 10));
    const key = @as([16]u8, @splat(0x11));
    const active = SessionStore.Session{ .read_key = key, .write_key = key };
    table.install(peer, &active, 20);
    try std.testing.expectEqual(@as(usize, 1), table.challenges.items.len);
    table.removeChallenge(table.findChallenge(peer).?);
    try std.testing.expectEqual(@as(usize, 0), table.challenges.items.len);

    try std.testing.expect(table.putChallenge(fakeEndpoint(2, 9_002), &challenge, null, 30));
    try std.testing.expectEqual(@as(usize, 1), table.expireChallenges(40, 10));
    try std.testing.expectEqual(@as(usize, 0), table.challenges.items.len);
    try std.testing.expectEqual(@as(usize, 1), table.sessions.count());
}

test "idle session expiration is independent from challenges" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const key = @as([16]u8, @splat(0x11));
    const active = SessionStore.Session{ .read_key = key, .write_key = key };
    table.install(peer, &active, 10);
    const challenge = @as([63]u8, @splat(0x55));
    try std.testing.expect(table.putChallenge(fakeEndpoint(2, 9_002), &challenge, null, 15));
    try std.testing.expectEqual(key, table.get(peer).?.value.read_key);
    try std.testing.expectEqual(@as(usize, 1), table.expireSessions(20, 10));
    try std.testing.expectEqual(@as(usize, 0), table.sessions.count());
    try std.testing.expectEqual(@as(usize, 1), table.challenges.items.len);
}

test "reinstalling the same key cannot reset the outbound nonce counter" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const active = SessionStore.Session{
        .read_key = @as([16]u8, @splat(0x11)),
        .write_key = @as([16]u8, @splat(0x22)),
    };
    table.install(peer, &active, 1);
    const tail = @as([8]u8, @splat(0x33));
    _ = table.outbound(peer, &tail, 2).?;
    table.install(peer, &active, 3);
    const outbound = table.outbound(peer, &tail, 4).?;
    try std.testing.expectEqualSlices(u8, &.{ 0, 0, 0, 2 }, outbound.nonce[0..4]);
}

test "session transitions retain only the previous distinct read key" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const first = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x11)), .write_key = @as([16]u8, @splat(0x21)) };
    const second = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x12)), .write_key = @as([16]u8, @splat(0x22)) };
    const third = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x13)), .write_key = @as([16]u8, @splat(0x23)) };
    table.install(peer, &first, 1);
    try std.testing.expect(table.get(peer).?.alternate_read_key == null);
    table.install(peer, &second, 2);
    try std.testing.expectEqual(first.read_key, table.get(peer).?.alternate_read_key.?);
    table.install(peer, &second, 3);
    try std.testing.expectEqual(first.read_key, table.get(peer).?.alternate_read_key.?);
    table.install(peer, &third, 4);
    try std.testing.expectEqual(third.read_key, table.get(peer).?.value.read_key);
    try std.testing.expectEqual(second.read_key, table.get(peer).?.alternate_read_key.?);
    try std.testing.expectEqual(@as(usize, 1), table.expireSessions(14, 10));
    try std.testing.expect(table.get(peer) == null);
    table.install(peer, &first, 15);
    try std.testing.expect(table.get(peer).?.alternate_read_key == null);
}

test "next deadline chooses pending work and saturates at the clock limit" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 1);
    defer table.deinit(std.testing.allocator);
    const peer = fakeEndpoint(1, 9_001);
    const active = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x11)), .write_key = @as([16]u8, @splat(0x22)) };
    table.install(peer, &active, 40);
    try std.testing.expect(table.putChallenge(fakeEndpoint(2, 9_002), &(@as([63]u8, @splat(0x55))), null, 10));
    try std.testing.expectEqual(@as(?u64, 30), table.nextDeadlineMs(20, 100));
    try std.testing.expectEqual(@as(usize, 1), table.expireChallenges(30, 20));
    try std.testing.expectEqual(@as(?u64, 140), table.nextDeadlineMs(20, 100));
    const last = std.math.maxInt(u64);
    try std.testing.expect(table.refresh(peer, last - 5));
    try std.testing.expectEqual(@as(?u64, 140), table.nextDeadlineMs(20, 100));
    try std.testing.expectEqual(@as(usize, 0), table.expireSessions(last - 1, 100));
    try std.testing.expectEqual(@as(?u64, last), table.nextDeadlineMs(20, 100));
    try std.testing.expectEqual(@as(usize, 1), table.expireSessions(last, 100));
    try std.testing.expect(table.nextDeadlineMs(20, 100) == null);
}

test "a full session store evicts the least recently refreshed session" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 2, 1);
    defer table.deinit(std.testing.allocator);
    const active = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x11)), .write_key = @as([16]u8, @splat(0x22)) };
    table.install(fakeEndpoint(1, 9_001), &active, 1);
    table.install(fakeEndpoint(2, 9_002), &active, 2);
    try std.testing.expect(table.refresh(fakeEndpoint(1, 9_001), 3));
    table.install(fakeEndpoint(3, 9_003), &active, 4);
    try std.testing.expectEqual(@as(usize, 2), table.sessions.count());
    try std.testing.expect(table.hasSession(fakeEndpoint(1, 9_001)));
    try std.testing.expect(!table.hasSession(fakeEndpoint(2, 9_002)));
    try std.testing.expect(table.hasSession(fakeEndpoint(3, 9_003)));
}

test "reading a session key does not protect it from eviction" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 2, 1);
    defer table.deinit(std.testing.allocator);
    const active = SessionStore.Session{ .read_key = @as([16]u8, @splat(0x11)), .write_key = @as([16]u8, @splat(0x22)) };
    table.install(fakeEndpoint(1, 9_001), &active, 1);
    table.install(fakeEndpoint(2, 9_002), &active, 2);
    try std.testing.expectEqual(active.read_key, table.get(fakeEndpoint(1, 9_001)).?.value.read_key);
    table.install(fakeEndpoint(3, 9_003), &active, 3);
    try std.testing.expectEqual(@as(usize, 2), table.sessions.count());
    try std.testing.expect(!table.hasSession(fakeEndpoint(1, 9_001)));
    try std.testing.expect(table.hasSession(fakeEndpoint(2, 9_002)));
    try std.testing.expect(table.hasSession(fakeEndpoint(3, 9_003)));
}

test "removing a challenge that is not last keeps the other pending challenges" {
    var table: SessionStore = undefined;
    try table.init(std.testing.allocator, 1, 3);
    defer table.deinit(std.testing.allocator);
    for ([_]u8{ 1, 2, 3 }) |id| {
        try std.testing.expect(table.putChallenge(fakeEndpoint(id, 9_000 + @as(u16, id)), &@as([63]u8, @splat(id)), null, @as(u64, id) * 10));
    }
    try std.testing.expectEqual(@as(usize, 1), table.expireChallenges(15, 5));
    try std.testing.expect(table.findChallenge(fakeEndpoint(1, 9_001)) == null);
    try std.testing.expectEqual(@as([63]u8, @splat(3)), table.findChallenge(fakeEndpoint(3, 9_003)).?.data);
    table.removeChallenge(table.findChallenge(fakeEndpoint(3, 9_003)).?);
    try std.testing.expect(table.findChallenge(fakeEndpoint(3, 9_003)) == null);
    try std.testing.expectEqual(@as([63]u8, @splat(2)), table.findChallenge(fakeEndpoint(2, 9_002)).?.data);
}
