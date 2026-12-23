const std = @import("std");
const schedule_test_support = @import("../schedule_test_support.zig");
const d = @import("discv5");
const adapter = @import("enr.zig");

const support = @import("discovery_test_support.zig");
const Node = support.Node;
const handoff = support.handoff;

test "peer discovery independent local nodes confirm signed candidates and stop foreground discovery" {
    const io = std.testing.io;
    var b: Node = undefined;
    try b.init(io, 2, 9002, &.{});
    defer b.deinit();
    var a: Node = undefined;
    try a.init(io, 1, 9001, &.{ .bootstrap = &.{b.transport.engine.localRecord().*} });
    defer a.deinit();
    const now = d.driver.monotonicMilliseconds(io);
    const controller = &a.owner;
    try controller.request(.{ .general = true });
    var output: [1]adapter.Candidate = undefined;
    var found = false;
    for (0..100) |_| {
        const tick = d.driver.monotonicMilliseconds(io);
        const result = try support.advance(controller, io, tick, &output);
        if (result.failure) |failure| return failure.cause;
        const remote = try d.driver.step(b.transport, io, .{ .wait_max = .fromMilliseconds(10) });
        if (remote.failure) |failure| return failure.cause;
        for (output[0..result.candidates]) |candidate| {
            try adapter.requireIdentity(b.transport.engine.localRecord(), &candidate.peer);
            try std.testing.expectEqual(@as(u16, 9002), candidate.addresses[0].port());
            found = true;
        }
        if (found) break;
    }
    try std.testing.expect(found);
    try std.testing.expectEqual(@as(u64, 1), controller.counters.candidates_published);
    try std.testing.expect(controller.counters.lookups_started > 0);
    try handoff(&output[0]);
    const background = a.transport.engine.revalidation.schedules;
    const active = support.callCount(&a.transport.engine.calls);
    const foreground = if (a.transport.engine.lookup) |*lookup| lookup.waiting_count else 0;
    controller.shutdown();
    controller.shutdown();
    try std.testing.expect(a.transport.engine.lookup == null);
    try std.testing.expectEqual(active - foreground, support.callCount(&a.transport.engine.calls));
    try std.testing.expectEqualDeep(background, a.transport.engine.revalidation.schedules);
    try std.testing.expect(schedule_test_support.wakeupMilliseconds(controller.schedule(), now) == null);
    try std.testing.expectError(error.Stopped, controller.request(.{ .general = true }));
}

test "dual-stack discovery confirms both families in one routing table" {
    const io = std.testing.io;
    var ipv4: Node = undefined;
    try ipv4.init(io, 92, null, &.{});
    defer ipv4.deinit();
    var ipv6: Node = undefined;
    try ipv6.init(io, 93, null, &.{ .bindings = .{ .ip6 = .loopback(0) } });
    defer ipv6.deinit();
    var hub: Node = undefined;
    try hub.init(io, 91, null, &.{ .bindings = .{ .dual = .{ .ip4 = .loopback(0), .ip6 = .loopback(0) } }, .bootstrap = &.{ ipv4.transport.engine.localRecord().*, ipv6.transport.engine.localRecord().* } });
    defer hub.deinit();
    const controller = &hub.owner;
    try controller.request(.{ .general = true });
    for (0..400) |_| {
        const tick = d.driver.monotonicMilliseconds(io);
        const result = try support.advance(controller, io, tick, &.{});
        if (result.failure) |failure| return failure.cause;
        for ([_]*Node{ &ipv4, &ipv6 }) |node| {
            const remote = try d.driver.step(node.transport, io, .{ .wait_max = .fromMilliseconds(10) });
            if (remote.failure) |failure| return failure.cause;
        }
        if (hub.transport.engine.routing.get(&ipv4.transport.engine.localRecord().node_id).?.last_verified_ms != null and
            hub.transport.engine.routing.get(&ipv6.transport.engine.localRecord().node_id).?.last_verified_ms != null) break;
    }
    try std.testing.expectEqual(@as(usize, 2), hub.transport.engine.routing.count());
    try std.testing.expect(hub.transport.engine.routing.get(&ipv4.transport.engine.localRecord().node_id).?.last_verified_ms != null);
    try std.testing.expect(hub.transport.engine.routing.get(&ipv6.transport.engine.localRecord().node_id).?.last_verified_ms != null);
    try std.testing.expect(hub.transport.engine.routing.get(&ipv4.transport.engine.localRecord().node_id).?.peer.address == .ip4);
    try std.testing.expect(hub.transport.engine.routing.get(&ipv6.transport.engine.localRecord().node_id).?.peer.address == .ip6);
}

test "IPv6-only discovery bootstraps a dual-stack record over IPv6" {
    const io = std.testing.io;
    var seed: Node = undefined;
    try seed.init(io, 95, null, &.{ .bindings = .{ .ip6 = .loopback(0) }, .alternate_ip4 = .{ 127, 0, 0, 1 } });
    defer seed.deinit();
    var node: Node = undefined;
    try node.init(io, 94, null, &.{ .bindings = .{ .ip6 = .loopback(0) }, .bootstrap = &.{seed.transport.engine.localRecord().*} });
    defer node.deinit();
    const controller = &node.owner;
    try controller.request(.{ .general = true });
    for (0..100) |_| {
        const tick = d.driver.monotonicMilliseconds(io);
        const result = try support.advance(controller, io, tick, &.{});
        if (result.failure) |failure| return failure.cause;
        const response = try d.driver.step(seed.transport, io, .{ .wait_max = .fromMilliseconds(10) });
        if (response.failure) |failure| return failure.cause;
        if (node.transport.engine.routing.get(&seed.transport.engine.localRecord().node_id).?.last_verified_ms != null) break;
    }
    try std.testing.expect(node.transport.engine.routing.get(&seed.transport.engine.localRecord().node_id).?.peer.address == .ip6);
    try std.testing.expect(node.transport.engine.routing.get(&seed.transport.engine.localRecord().node_id).?.last_verified_ms != null);
}
