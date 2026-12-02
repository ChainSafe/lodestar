const std = @import("std");
const testing = std.testing;

const Node = @import("Node.zig");
const Gindex = @import("gindex.zig").Gindex;
const Snapshots = @import("Snapshots.zig");

fn initPool(pool_size: u32) !Node.Pool {
    return Node.Pool.init(.{ .page_allocator = testing.allocator, .allocator = testing.allocator, .pool_size = pool_size });
}

fn leafUint(pool: *const Node.Pool, root: Node.Id, gindex: Gindex) !u64 {
    const leaf = try root.getNodeShared(pool, gindex);
    return std.mem.readInt(u64, (try leaf.getRootShared(pool))[0..8], .little);
}

test "a replaced root stays readable until its reader releases it" {
    var pool = try initPool(64);
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    var snapshots = Snapshots.init(&pool);
    const zero2: Node.Id = @enumFromInt(2);
    const leaf_gindex = Gindex.fromDepth(2, 1);

    const first = try zero2.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(1));
    try snapshots.publish(first);
    const pinned = snapshots.acquire(0);
    try testing.expectEqual(first, pinned);

    const second = try first.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(2));
    try snapshots.publish(second);
    snapshots.reclaim();
    try testing.expect(!pool.nodes.items(.state)[@intFromEnum(first)].isFree());
    try testing.expectEqual(1, try leafUint(&pool, pinned, leaf_gindex));

    snapshots.release(0);
    snapshots.reclaim();
    try testing.expect(pool.nodes.items(.state)[@intFromEnum(first)].isFree());
    try testing.expectEqual(2, try leafUint(&pool, snapshots.acquire(1), leaf_gindex));
    snapshots.release(1);

    snapshots.deinit();
    try testing.expectEqual(baseline, pool.getNodesInUse());
}

test "publish refuses a root when every retired slot is held" {
    var pool = try initPool(1024);
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    var snapshots = Snapshots.init(&pool);
    const leaf_gindex = Gindex.fromDepth(1, 0);
    var root = try (@as(Node.Id, @enumFromInt(1))).setNode(&pool, leaf_gindex, try pool.createLeafFromUint(0));
    try snapshots.publish(root);
    _ = snapshots.acquire(0);

    for (1..Snapshots.max_retired + 1) |value| {
        root = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(value));
        try snapshots.publish(root);
    }
    const refused = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(0));
    try testing.expectError(error.RetiredFull, snapshots.publish(refused));
    pool.unref(refused);

    snapshots.release(0);
    snapshots.deinit();
    try testing.expectEqual(baseline, pool.getNodesInUse());
}

const Counted = struct {
    released: u32 = 0,

    var instances: [4]Counted = @splat(.{});

    fn release(attachment: *anyopaque) void {
        const self: *Counted = @ptrCast(@alignCast(attachment));
        self.released += 1;
    }
};

test "an attachment is released once, after its root's last reader" {
    var pool = try initPool(64);
    defer pool.deinit();
    const baseline = pool.getNodesInUse();
    Counted.instances = @splat(.{});
    const counted = &Counted.instances;

    var snapshots = Snapshots.initWithAttachments(&pool, Counted.release);
    const leaf_gindex = Gindex.fromDepth(1, 0);
    var root = try (@as(Node.Id, @enumFromInt(1))).setNode(&pool, leaf_gindex, try pool.createLeafFromUint(0));
    try snapshots.publishWith(root, &counted[0]);
    const pinned = snapshots.acquireWith(0);
    try testing.expectEqual(root, pinned.root);
    try testing.expectEqual(@as(*anyopaque, &counted[0]), pinned.attachment.?);

    root = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(1));
    try snapshots.publishWith(root, &counted[1]);
    snapshots.reclaim();
    try testing.expectEqual(0, counted[0].released);

    snapshots.release(0);
    root = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(2));
    try snapshots.publishWith(root, &counted[2]);
    snapshots.reclaim();
    try testing.expectEqual(1, counted[0].released);
    try testing.expectEqual(1, counted[1].released);
    try testing.expectEqual(0, counted[2].released);

    snapshots.deinit();
    try testing.expectEqual(1, counted[2].released);
    try testing.expectEqual(baseline, pool.getNodesInUse());
}

test "a refused publish leaves the attachment with the caller" {
    var pool = try initPool(1024);
    defer pool.deinit();
    Counted.instances = @splat(.{});
    const counted = &Counted.instances;

    var snapshots = Snapshots.initWithAttachments(&pool, Counted.release);
    const leaf_gindex = Gindex.fromDepth(1, 0);
    var root = try (@as(Node.Id, @enumFromInt(1))).setNode(&pool, leaf_gindex, try pool.createLeafFromUint(0));
    try snapshots.publish(root);
    _ = snapshots.acquire(0);
    for (1..Snapshots.max_retired + 1) |value| {
        root = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(value));
        try snapshots.publish(root);
    }
    const refused = try root.setNode(&pool, leaf_gindex, try pool.createLeafFromUint(0));
    try testing.expectError(error.RetiredFull, snapshots.publishWith(refused, &counted[3]));
    pool.unref(refused);
    try testing.expectEqual(0, counted[3].released);

    snapshots.release(0);
    snapshots.deinit();
    try testing.expectEqual(0, counted[3].released);
}

test "getRootShared refuses a lazy root" {
    var pool = try initPool(8);
    defer pool.deinit();

    const branch = try pool.createBranch(try pool.createLeafFromUint(1), try pool.createLeafFromUint(2));
    defer pool.unref(branch);
    try testing.expectError(error.LazyRoot, branch.getRootShared(&pool));
    try testing.expectEqualSlices(u8, branch.getRoot(&pool), try branch.getRootShared(&pool));
}

const stress_depth = 8;
const stress_leaves = 1 << stress_depth;
const stress_versions = 4000;
const stress_readers = 4;

/// Version `v` writes `v` into leaf 0 and into leaf `1 + v % (stress_leaves - 1)`, so a reader
/// that sees one version must find both leaves equal.
const Stress = struct {
    pool: *Node.Pool,
    snapshots: *Snapshots,
    done: std.atomic.Value(bool) = .init(false),
    failures: std.atomic.Value(u32) = .init(0),
    reads: std.atomic.Value(u64) = .init(0),

    fn write(self: *Stress) !void {
        var root: Node.Id = @enumFromInt(stress_depth);
        for (1..stress_versions + 1) |version| {
            const first = try root.setNode(self.pool, Gindex.fromDepth(stress_depth, 0), try self.pool.createLeafFromUint(version));
            const both = try first.setNode(
                self.pool,
                Gindex.fromDepth(stress_depth, 1 + version % (stress_leaves - 1)),
                try self.pool.createLeafFromUint(version),
            );
            self.pool.unref(first);
            while (true) {
                self.snapshots.publish(both) catch |err| switch (err) {
                    error.RetiredFull => {
                        try std.Thread.yield();
                        continue;
                    },
                    else => return err,
                };
                break;
            }
            root = both;
        }
    }

    fn read(self: *Stress, reader: u32) void {
        while (!self.done.load(.acquire)) {
            const root = self.snapshots.acquire(reader);
            defer self.snapshots.release(reader);
            self.check(root) catch {
                _ = self.failures.fetchAdd(1, .monotonic);
            };
            _ = self.reads.fetchAdd(1, .monotonic);
        }
    }

    fn check(self: *Stress, root: Node.Id) !void {
        _ = try root.getRootShared(self.pool);
        const version = try leafUint(self.pool, root, Gindex.fromDepth(stress_depth, 0));
        if (version == 0) return;
        const paired = try leafUint(self.pool, root, Gindex.fromDepth(stress_depth, 1 + version % (stress_leaves - 1)));
        if (paired != version) return error.TornSnapshot;
    }
};

test "readers see whole snapshots while the writer replaces them" {
    var pool = try initPool(1 << 16);
    defer pool.deinit();
    const baseline = pool.getNodesInUse();

    var snapshots = Snapshots.init(&pool);
    var stress: Stress = .{ .pool = &pool, .snapshots = &snapshots };
    try snapshots.publish(@enumFromInt(stress_depth));

    var threads: [stress_readers]std.Thread = undefined;
    var spawned: usize = 0;
    defer {
        stress.done.store(true, .release);
        for (threads[0..spawned]) |thread| thread.join();
    }
    for (&threads, 0..) |*thread, reader| {
        thread.* = try std.Thread.spawn(.{}, Stress.read, .{ &stress, @as(u32, @intCast(reader)) });
        spawned += 1;
    }
    const written = stress.write();
    stress.done.store(true, .release);
    for (threads) |thread| thread.join();
    spawned = 0;
    try written;

    try testing.expectEqual(0, stress.failures.load(.monotonic));
    try testing.expect(stress.reads.load(.monotonic) > 0);
    snapshots.deinit();
    try testing.expectEqual(baseline, pool.getNodesInUse());
}
