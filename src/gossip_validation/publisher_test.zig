const std = @import("std");
const Publisher = @import("Publisher.zig").Publisher;

const Value = struct {
    allocator: std.mem.Allocator,
    id: u64,
    freed: *std.atomic.Value(u64),

    fn create(allocator: std.mem.Allocator, id: u64, freed: *std.atomic.Value(u64)) !*Value {
        const self = try allocator.create(Value);
        self.* = .{ .allocator = allocator, .id = id, .freed = freed };
        return self;
    }

    pub fn deinit(self: *Value) void {
        _ = self.freed.fetchAdd(1, .monotonic);
        self.allocator.destroy(self);
    }
};

test "a held snapshot outlives its replacement and is freed after release" {
    const allocator = std.testing.allocator;
    const io = std.testing.io;
    var freed: std.atomic.Value(u64) = .init(0);
    var publisher: Publisher(Value) = .init(allocator);
    defer publisher.deinit();

    try std.testing.expectEqual(null, publisher.acquire(io));

    try publisher.publish(io, try Value.create(allocator, 1, &freed));
    const held = publisher.acquire(io).?;

    try publisher.publish(io, try Value.create(allocator, 2, &freed));
    try std.testing.expectEqual(0, freed.load(.monotonic));
    try std.testing.expectEqual(1, held.value.id);

    try publisher.publish(io, try Value.create(allocator, 3, &freed));
    try std.testing.expectEqual(1, freed.load(.monotonic));

    Publisher(Value).release(held);
    publisher.reclaim();
    try std.testing.expectEqual(2, freed.load(.monotonic));
    try std.testing.expectEqual(0, publisher.retired.items.len);
}

const Worker = struct {
    publisher: *Publisher(Value),
    io: std.Io,
    stop: *const std.atomic.Value(bool),
    last: u64 = 0,
    acquired: u64 = 0,
    out_of_order: bool = false,

    fn run(self: *Worker) void {
        while (!self.stop.load(.acquire)) {
            const entry = self.publisher.acquire(self.io) orelse continue;
            defer Publisher(Value).release(entry);
            const id = entry.value.id;
            if (id < self.last) self.out_of_order = true;
            self.last = id;
            self.acquired += 1;
        }
    }
};

test "workers race the owner's publishes and every value is freed exactly once" {
    const allocator = std.heap.smp_allocator;
    const io = std.testing.io;
    var freed: std.atomic.Value(u64) = .init(0);
    var publisher: Publisher(Value) = .init(allocator);
    var stop: std.atomic.Value(bool) = .init(false);

    var workers: [4]Worker = undefined;
    var threads: [workers.len]std.Thread = undefined;
    var spawned: usize = 0;
    defer {
        stop.store(true, .release);
        for (threads[0..spawned]) |thread| thread.join();
    }
    for (&workers, &threads) |*worker, *thread| {
        worker.* = .{ .publisher = &publisher, .io = io, .stop = &stop };
        thread.* = try std.Thread.spawn(.{}, Worker.run, .{worker});
        spawned += 1;
    }

    const publishes = 5000;
    for (0..publishes) |id| try publisher.publish(io, try Value.create(allocator, id, &freed));
    stop.store(true, .release);
    for (threads[0..spawned]) |thread| thread.join();
    spawned = 0;

    publisher.deinit();
    try std.testing.expectEqual(publishes, freed.load(.monotonic));
    for (workers) |worker| try std.testing.expect(!worker.out_of_order);
}
