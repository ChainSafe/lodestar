const std = @import("std");
const testing = std.testing;

const SplitMix64 = @import("rng.zig").SplitMix64;
const timers = @import("timers.zig");
const Timers = timers.Timers;
const Token = timers.Token;

test "timers fire in deadline order, ties in arming order" {
    var t = try Timers(u32).init(testing.allocator, 8, 0);
    defer t.deinit(testing.allocator);
    try testing.expectEqual(@as(?u64, null), t.nextDeadline());

    _ = try t.arm(30, 3);
    _ = try t.arm(10, 1);
    _ = try t.arm(20, 2);
    _ = try t.arm(10, 11);
    _ = try t.arm(10, 12);
    try testing.expectEqual(@as(?u64, 10), t.nextDeadline());
    try testing.expectEqual(@as(usize, 5), t.len());

    try testing.expect(t.popDue(9) == null);
    try testing.expectEqual(@as(u32, 1), t.popDue(10).?.event);
    try testing.expectEqual(@as(u32, 11), t.popDue(10).?.event);
    try testing.expectEqual(@as(u32, 12), t.popDue(25).?.event);
    const fired = t.popDue(25).?;
    try testing.expectEqual(@as(u32, 2), fired.event);
    try testing.expectEqual(@as(u64, 20), fired.deadline);
    try testing.expect(t.popDue(25) == null);
    try testing.expectEqual(@as(?u64, 30), t.nextDeadline());
}

test "a full table refuses and a stale token does nothing" {
    var t = try Timers(u8).init(testing.allocator, 2, 0);
    defer t.deinit(testing.allocator);
    const a = try t.arm(5, 'a');
    const b = try t.arm(6, 'b');
    try testing.expect(t.isFull());
    try testing.expectError(error.Full, t.arm(7, 'c'));

    try testing.expect(t.cancel(a));
    try testing.expect(!t.cancel(a));
    try testing.expect(!t.isArmed(a));
    try testing.expectEqual(@as(?u64, 6), t.deadlineOf(b));

    const c = try t.arm(1, 'c');
    try testing.expectEqual(a.slot, c.slot);
    try testing.expect(!a.eql(c));
    try testing.expect(!t.cancel(a));
    try testing.expect(t.isArmed(c));

    const fired = t.popDue(1).?;
    try testing.expect(fired.token.eql(c));
    try testing.expect(!t.cancel(c));
    try testing.expect(!t.cancel(.{ .slot = 99, .generation = 0 }));
    try testing.expectEqual(@as(usize, 1), t.len());
}

test "no capacity" {
    var t = try Timers(u8).init(testing.allocator, 0, 0);
    defer t.deinit(testing.allocator);
    try testing.expectError(error.Full, t.arm(1, 0));
    try testing.expect(t.popDue(100) == null);
}

const Model = struct {
    const Entry = struct { token: Token, deadline: u64, sequence: u64, event: u64 };

    entries: std.ArrayList(Entry) = .empty,
    sequence: u64 = 0,

    fn first(self: *const Model) ?usize {
        var best: ?usize = null;
        for (self.entries.items, 0..) |entry, i| {
            const b = best orelse {
                best = i;
                continue;
            };
            const held = self.entries.items[b];
            if (entry.deadline < held.deadline or
                (entry.deadline == held.deadline and entry.sequence < held.sequence)) best = i;
        }
        return best;
    }
};

test "timers agree with a model" {
    const gpa = testing.allocator;
    const cap = 48;
    var t = try Timers(u64).init(gpa, cap, 0);
    defer t.deinit(gpa);
    var model: Model = .{};
    defer model.entries.deinit(gpa);
    var stale: std.ArrayList(Token) = .empty;
    defer stale.deinit(gpa);
    var rng = SplitMix64.init(0x7133);
    var now: u64 = 0;

    for (0..20_000) |step| {
        const op = rng.nextU64() % 10;
        if (op < 5) {
            const deadline = now + rng.nextU64() % 40;
            const event = rng.nextU64();
            if (t.arm(deadline, event)) |token| {
                try testing.expect(model.entries.items.len < cap);
                try model.entries.append(gpa, .{
                    .token = token,
                    .deadline = deadline,
                    .sequence = model.sequence,
                    .event = event,
                });
                model.sequence += 1;
            } else |_| {
                try testing.expectEqual(@as(usize, cap), model.entries.items.len);
            }
        } else if (op < 7) {
            if (model.entries.items.len > 0) {
                const at: usize = @intCast(rng.nextU64() % model.entries.items.len);
                const entry = model.entries.swapRemove(at);
                try testing.expect(t.cancel(entry.token));
                try stale.append(gpa, entry.token);
            }
        } else if (op < 8) {
            if (stale.items.len > 0) {
                const token = stale.items[@intCast(rng.nextU64() % stale.items.len)];
                try testing.expect(!t.cancel(token));
                try testing.expect(!t.isArmed(token));
            }
        } else {
            now += rng.nextU64() % 12;
            for (0..cap + 1) |_| {
                const fired = t.popDue(now);
                const at = model.first();
                const due = at != null and model.entries.items[at.?].deadline <= now;
                if (!due) {
                    try testing.expect(fired == null);
                    break;
                }
                const entry = model.entries.swapRemove(at.?);
                try testing.expect(fired.?.token.eql(entry.token));
                try testing.expectEqual(entry.deadline, fired.?.deadline);
                try testing.expectEqual(entry.event, fired.?.event);
                try stale.append(gpa, entry.token);
            } else return error.TestUnexpectedResult;
        }
        try testing.expectEqual(model.entries.items.len, t.len());
        const at = model.first();
        const expected: ?u64 = if (at) |i| model.entries.items[i].deadline else null;
        try testing.expectEqual(expected, t.nextDeadline());
        if (step % 512 == 0) stale.clearRetainingCapacity();
    }
}

test "a failed allocation at init leaks nothing" {
    const Init = struct {
        fn run(allocator: std.mem.Allocator) !void {
            var t = try Timers(u64).init(allocator, 16, 0);
            t.deinit(allocator);
        }
    };
    try testing.checkAllAllocationFailures(testing.allocator, Init.run, .{});
}

test "a reserved slot is armed whatever else is, and no token is given out twice" {
    var t = try Timers(u8).init(testing.allocator, 1, 1);
    defer t.deinit(testing.allocator);
    const general = try t.arm(5, 1);
    try testing.expect(t.isFull());
    try testing.expectError(error.Full, t.arm(6, 2));
    const reserved = t.armReserved(3, 9);
    try testing.expectEqual(@as(usize, 1), t.len());
    try testing.expectEqual(@as(usize, 1), t.capacity());
    try testing.expectEqual(@as(u8, 9), t.popDue(3).?.event);
    // The reserved slot is free again for the reserved, and for no other.
    try testing.expectError(error.Full, t.arm(6, 2));
    _ = t.armReserved(7, 9);
    try testing.expect(t.cancel(general) and !t.cancel(reserved));

    // A generation past 32 bits goes on: it does not come round to a
    // token given out before.
    for (t.slots) |*slot| slot.generation += std.math.maxInt(u32) - 1;
    const before = try t.arm(1, 1);
    try testing.expect(t.cancel(before));
    const wide = try t.arm(1, 1);
    try testing.expect(t.cancel(wide));
    const after = try t.arm(1, 1);
    try testing.expectEqual(before.slot, after.slot);
    try testing.expect(after.generation > std.math.maxInt(u32));
    try testing.expect(!t.cancel(before) and !t.cancel(wide) and t.isArmed(after));
}
