const std = @import("std");
const binding_mod = @import("binding.zig");
const net_test = @import("binding_net_test.zig");
const writer_test = @import("writer_test.zig");

const testing = std.testing;
const Inspector = writer_test.Inspector;
const Stage = net_test.Stage;
const slot: u64 = 10;
const root: [32]u8 = @splat(0x42);

test "a block removed mid-transfer ends the group it alone committed" {
    var stage: Stage = .{};
    try stage.init(3, net_test.steppedOptions(.committed), false, 36);
    defer stage.deinit();
    const net = &stage.net;
    const group = stage.encoded.id();
    const commitment: binding_mod.Commitment = .{ .group_id = stage.encoded.groupId() };
    for (0..3) |a| stage.binding(a).blockInstalled(root, slot, commitment, stage.binding(a).clock_ns);
    // Fewer than K chunks reach node 1 from the publisher, and none from node 2.
    try testing.expect(stage.encoded.k() >= 2);
    var few: Inspector = .{ .lose_from = 1, .lose_count = 1 << 40 };
    var none: Inspector = .{ .lose_from = 0, .lose_count = 1 << 40 };
    net.link(0, 1).tap = few.tap();
    net.link(2, 1).tap = none.tap();
    try stage.publish(0);
    const receiver = stage.binding(1);
    for (0..2_000) |_| {
        if (receiver.counters.chunks_kept >= 1) break;
        try net.pump();
    } else return error.TestNothingKept;
    try testing.expect(receiver.pool.accounting().frames_held >= 1);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_started);

    receiver.blockRemoved(root, receiver.clock_ns);
    try testing.expect(receiver.node.ended(&group));
    try testing.expectEqual(@as(usize, 0), receiver.chores_len);
    try net.pumpFor(400);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_taken);
    try testing.expectEqual(@as(u32, 0), receiver.pool.accounting().held());
    try testing.expect(receiver.nextBody() == null);
    // The block is still the chain's at the others.
    try testing.expect(!stage.binding(2).node.ended(&group));
    receiver.audit();
}

test "a bid that commits no descriptor authenticates no group under the committed domain" {
    var stage: Stage = .{};
    try stage.init(2, net_test.steppedOptions(.committed), false, 37);
    defer stage.deinit();
    const group = stage.encoded.id();
    const publisher = stage.binding(0);
    const receiver = stage.binding(1);
    publisher.blockInstalled(root, slot, .{ .group_id = stage.encoded.groupId() }, publisher.clock_ns);
    receiver.blockInstalled(root, slot, .none, receiver.clock_ns);
    try testing.expect(receiver.mirror.commitment(&root) == .none);
    try stage.publish(0);
    try stage.net.pumpFor(600);
    try testing.expectEqual(@as(u64, 0), receiver.counters.decodes_started);
    try testing.expect(receiver.nextBody() == null);
    for (0..stage.encoded.n()) |index| try testing.expect(!receiver.node.accepted(&group, @intCast(index)));
    receiver.audit();
}
