const std = @import("std");
const WorkerPool = @import("WorkerPool.zig");

const Counter = struct {
    validated: std.atomic.Value(u32) = .init(0),
    notified: std.atomic.Value(u32) = .init(0),

    fn validate(ctx: *anyopaque, slot: *WorkerPool.Slot) void {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        slot.results[0].committee_size = @intCast(slot.count);
        _ = self.validated.fetchAdd(1, .monotonic);
    }

    fn notify(ctx: *anyopaque) void {
        const self: *Counter = @ptrCast(@alignCast(ctx));
        _ = self.notified.fetchAdd(1, .monotonic);
    }
};

test "every submitted slot is validated, collected once and can be reused" {
    var counter: Counter = .{};
    const pool = try WorkerPool.create(std.testing.allocator, std.testing.io, 3, &counter, Counter.validate, Counter.notify);
    defer pool.destroy();

    for (0..3) |round| {
        var submitted: usize = 0;
        while (pool.acquire()) |index| {
            pool.slots[index].count = index + round;
            pool.submit(index);
            submitted += 1;
        }
        try std.testing.expectEqual(WorkerPool.max_slots, submitted);

        var seen: u32 = 0;
        var out: [WorkerPool.max_slots]u8 = undefined;
        while (@popCount(seen) < WorkerPool.max_slots) {
            const n = pool.collect(&out);
            for (out[0..n]) |index| {
                try std.testing.expect(seen & (@as(u32, 1) << @intCast(index)) == 0);
                seen |= @as(u32, 1) << @intCast(index);
                try std.testing.expectEqual(index + round, pool.slots[index].results[0].committee_size);
                pool.release(index);
            }
            if (n == 0) try std.Thread.yield();
        }
    }
    try std.testing.expectEqual(3 * WorkerPool.max_slots, counter.validated.load(.monotonic));
    try std.testing.expect(counter.notified.load(.monotonic) >= 1);
}

test "destroy finishes submitted slots" {
    var counter: Counter = .{};
    const pool = try WorkerPool.create(std.testing.allocator, std.testing.io, 2, &counter, Counter.validate, Counter.notify);
    for (0..5) |_| pool.submit(pool.acquire().?);
    pool.destroy();
    try std.testing.expectEqual(5, counter.validated.load(.monotonic));
}
