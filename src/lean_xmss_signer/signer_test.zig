const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const io = testing.io;
const xmss = @import("lean_xmss");
const xmss_signer = @import("root.zig");
const Signer = xmss_signer.Signer;

const seed: xmss.Seed = @splat(9);
const message: xmss.Message = @splat(42);

fn provision(parent: std.Io.Dir, log_leaves: u6) !xmss.PublicKey {
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, log_leaves, .{});
    defer tree.deinit(allocator);
    try xmss_signer.create(io, parent, &tree.public_key);
    try xmss_signer.installTreeCache(allocator, io, parent, &tree);
    return tree.public_key;
}

fn openWithHistory(parent: std.Io.Dir, used: []const xmss.LeafRange) !*Signer {
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .{});
    defer tree.deinit(allocator);
    try xmss_signer.importLeafHistory(allocator, io, parent, &tree.public_key, used);
    try xmss_signer.installTreeCache(allocator, io, parent, &tree);
    return Signer.open(allocator, io, parent, &seed, &tree.public_key);
}

test "the caller can erase the seed after opening" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 1);
    var input = seed;
    const signer = try Signer.open(allocator, io, tmp.dir, &input, &key);
    defer signer.deinit(allocator, io);
    try testing.expectEqual(seed, input);
    std.crypto.secureZero(u8, &input);
    for ([_]u32{ 0, 1 }) |index| {
        errdefer std.debug.print("expected leaf {d}\n", .{index});
        const sig = try signer.sign(io, &message);
        try testing.expectEqual(index, sig.leafIndex());
        try testing.expect(xmss.verify(&key, &message, &sig));
    }
}

test "signing needs no allocator with empty or sparse history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 11);
    var failing = testing.FailingAllocator.init(allocator, .{});
    const gpa = failing.allocator();
    {
        const active = try Signer.open(gpa, io, tmp.dir, &seed, &key);
        defer active.deinit(gpa, io);
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        try testing.expectEqual(0, (try active.sign(io, &message)).leafIndex());
        try testing.expect(!failing.has_induced_failure);
    }

    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, &key, &.{
        .{ .first = 1025, .last = 1026 },
        .{ .first = 1029, .last = 1030 },
        .{ .first = 1033, .last = 2047 },
    });
    failing = testing.FailingAllocator.init(allocator, .{});
    const active = try Signer.open(gpa, io, tmp.dir, &seed, &key);
    defer active.deinit(gpa, io);
    failing.fail_index = failing.alloc_index;
    failing.resize_fail_index = failing.resize_index;
    for ([_]u32{ 1024, 1027, 1028, 1031, 1032 }) |index| {
        errdefer std.debug.print("expected leaf {d}\n", .{index});
        const sig = try active.sign(io, &message);
        try testing.expectEqual(index, sig.leafIndex());
        try testing.expect(xmss.verify(&key, &message, &sig));
    }
    try testing.expectError(error.KeyExhausted, active.sign(io, &message));
    try testing.expect(!failing.has_induced_failure);
}

fn failRead(_: ?*anyopaque, _: std.Io.File, _: []const []u8, _: u64) std.Io.File.ReadPositionalError!usize {
    return error.InputOutput;
}

test "opening prepares the next unused subtree without consuming the leaf" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 11);
    const history = [_]xmss.LeafRange{.{ .first = 0, .last = 1025 }};
    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, &key, &history);
    const idle = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    idle.deinit(allocator, io);
    const exported = try xmss_signer.exportLeafHistory(allocator, io, tmp.dir, &key);
    defer allocator.free(exported);
    try testing.expectEqualSlices(xmss.LeafRange, &history, exported);

    const active = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer active.deinit(allocator, io);
    var hooks = io.vtable.*;
    hooks.fileReadPositional = failRead;
    const no_reads: std.Io = .{ .userdata = io.userdata, .vtable = &hooks };
    const sig = try active.sign(no_reads, &message);
    try testing.expectEqual(1026, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "reopening skips the unused leaves in the last reservation" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 11);
    {
        const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
        defer signer.deinit(allocator, io);
        for (0..2) |index| {
            errdefer std.debug.print("expected leaf {d}\n", .{index});
            const sig = try signer.sign(io, &message);
            try testing.expectEqual(index, sig.leafIndex());
            try testing.expect(xmss.verify(&key, &message, &sig));
        }
    }
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "a one-leaf key stays exhausted after reopening" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 0);
    {
        const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
        defer signer.deinit(allocator, io);
        try testing.expectEqual(1, try signer.remainingLeaves(io));
        const sig = try signer.sign(io, &message);
        try testing.expectEqual(0, sig.leafIndex());
        try testing.expect(xmss.verify(&signer.publicKey(), &message, &sig));
        try testing.expectEqual(0, try signer.remainingLeaves(io));
        try testing.expectError(error.KeyExhausted, signer.sign(io, &message));
    }
    try testing.expectError(error.WrongSeed, Signer.open(allocator, io, tmp.dir, &@splat(10), &key));
    try testing.expectError(error.KeyExhausted, Signer.open(allocator, io, tmp.dir, &seed, &key));
}

test "a shorter cache range cannot make a key appear exhausted" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 1, .{});
    defer tree.deinit(allocator);
    const key = &tree.public_key;
    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, key, &.{.{ .first = 0, .last = 0 }});
    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree);
    {
        const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
        defer dir.close(io);
        const file = try dir.openFile(io, "tree", .{ .mode = .read_write });
        defer file.close(io);
        // One- and two-leaf trees have the same cache length.
        try file.writePositionalAll(io, &.{0}, 4);
    }
    try testing.expectError(error.InvalidCache, Signer.open(allocator, io, tmp.dir, &seed, key));
    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree);
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1, sig.leafIndex());
    try testing.expect(xmss.verify(key, &message, &sig));
}

test "a cache read failure at rollover leaves the entire next subtree available after reopening" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = blk: {
        const signer = try openWithHistory(tmp.dir, &.{.{ .first = 0, .last = 1022 }});
        defer signer.deinit(allocator, io);
        try testing.expectEqual(1023, (try signer.sign(io, &message)).leafIndex());
        var hooks = io.vtable.*;
        hooks.fileReadPositional = failRead;
        const no_reads: std.Io = .{ .userdata = io.userdata, .vtable = &hooks };
        try testing.expectError(error.InputOutput, signer.sign(no_reads, &message));
        try testing.expectEqual(1024, try signer.remainingLeaves(io));
        break :blk signer.publicKey();
    };
    const reopened = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer reopened.deinit(allocator, io);
    try testing.expectEqual(1024, try reopened.remainingLeaves(io));
    const sig = try reopened.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "a mismatched subtree root leaves the selected leaf unreserved" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const first = try xmss.SigningTree.subtreeRoot(&seed, 11, 0);
    var second = try xmss.SigningTree.subtreeRoot(&seed, 11, 1);
    second[0] ^= 1;
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, 11, &.{ first, second });
    defer tree.deinit(allocator);
    const key = tree.public_key;
    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, &key, &.{
        .{ .first = 0, .last = 1022 },
        .{ .first = 1025, .last = 2047 },
    });
    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree);
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    {
        defer signer.deinit(allocator, io);
        try testing.expectEqual(1023, (try signer.sign(io, &message)).leafIndex());
        try testing.expectError(error.SignatureFault, signer.sign(io, &message));
        try testing.expectEqual(1, try signer.remainingLeaves(io));
    }
    try testing.expectError(error.SignatureFault, Signer.open(allocator, io, tmp.dir, &seed, &key));
}

test "reinstalling the cache after a failed rollover preserves the first leaf of the next subtree" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const boundary = 1 << 18;
    // Only the two subtrees on either side of the cache boundary are used.
    var roots: [512]xmss.Hash = @splat(@splat(0));
    roots[255] = try xmss.SigningTree.subtreeRoot(&seed, 19, 255);
    roots[256] = try xmss.SigningTree.subtreeRoot(&seed, 19, 256);
    var tree = try xmss.SigningTree.fromSubtrees(allocator, &seed, 19, &roots);
    defer tree.deinit(allocator);
    const key = tree.public_key;
    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, &key, &.{
        .{ .first = 0, .last = boundary - 2 },
        .{ .first = boundary + 2, .last = tree.leaves.last },
    });
    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree);
    {
        const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
        defer dir.close(io);
        const cache = try dir.readFileAlloc(io, "tree", allocator, .limited(16 * 1024));
        defer allocator.free(cache);
        const offset = std.mem.find(u8, cache, &roots[256]) orelse return error.SubtreeRootNotFound;
        cache[offset] ^= 1;
        try dir.writeFile(io, .{ .sub_path = "tree", .data = cache });
    }
    {
        const active = try Signer.open(allocator, io, tmp.dir, &seed, &key);
        defer active.deinit(allocator, io);
        const first = try active.sign(io, &message);
        try testing.expectEqual(boundary - 1, first.leafIndex());
        try testing.expect(xmss.verify(&key, &message, &first));
        try testing.expectError(error.InvalidCache, active.sign(io, &message));
        try testing.expectEqual(2, try active.remainingLeaves(io));
        try testing.expectError(error.SignerInUse, xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree));
    }

    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &tree);
    const reopened = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer reopened.deinit(allocator, io);
    try testing.expectEqual(2, try reopened.remainingLeaves(io));
    const retry = try reopened.sign(io, &message);
    try testing.expectEqual(boundary, retry.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &retry));
}

test "reopening after a partial reservation skips to the next subtree" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = blk: {
        const signer = try openWithHistory(tmp.dir, &.{.{ .first = 0, .last = 1020 }});
        defer signer.deinit(allocator, io);
        try testing.expectEqual(1021, (try signer.sign(io, &message)).leafIndex());
        break :blk signer.publicKey();
    };
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "concurrent signatures cross a subtree boundary without repeating a leaf" {
    const Job = struct {
        input: xmss.Message,
        result: anyerror!xmss.Signature = undefined,

        fn run(job: *@This(), signer: *Signer) void {
            job.result = signer.sign(io, &job.input);
        }
    };
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const first = 1022;
    var jobs: [36]Job = undefined;
    const signer = try openWithHistory(tmp.dir, &.{
        .{ .first = 0, .last = first - 1 },
        .{ .first = first + jobs.len, .last = 2047 },
    });
    defer signer.deinit(allocator, io);
    var group: std.Io.Group = .init;
    errdefer group.cancel(io);
    for (&jobs, 0..) |*job, i| {
        job.* = .{ .input = @splat(@intCast(i)) };
        group.async(io, Job.run, .{ job, signer });
    }
    try group.await(io);
    var seen: [jobs.len]bool = @splat(false);
    for (&jobs, 0..) |*job, i| {
        errdefer std.debug.print("signing request {d}\n", .{i});
        const sig = try job.result;
        try testing.expect(xmss.verify(&signer.publicKey(), &job.input, &sig));
        const index = sig.leafIndex();
        try testing.expect(index >= first and index < first + jobs.len);
        try testing.expect(!seen[index - first]);
        seen[index - first] = true;
    }
    try testing.expectError(error.KeyExhausted, signer.sign(io, &message));
}

test "open distinguishes a wrong seed from a damaged cache and preserves reservations" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 11);
    const bad_seed: xmss.Seed = @splat(10);
    {
        const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
        defer signer.deinit(allocator, io);
        _ = try signer.sign(io, &message);
    }
    try testing.expectError(error.WrongSeed, Signer.open(allocator, io, tmp.dir, &bad_seed, &key));
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
    defer dir.close(io);
    var bytes: [128]u8 = undefined;
    const cache = try dir.readFile(io, "tree", &bytes);
    try testing.expectEqual(96, cache.len);
    for ([_]usize{ 0, 8, 16, 56, 76 }) |offset| {
        errdefer std.debug.print("damaged cache byte {d}\n", .{offset});
        bytes[offset] ^= 1;
        defer bytes[offset] ^= 1;
        try dir.writeFile(io, .{ .sub_path = "tree", .data = cache });
        try testing.expectError(error.InvalidCache, Signer.open(allocator, io, tmp.dir, &seed, &key));
    }
    try dir.writeFile(io, .{ .sub_path = "tree", .data = cache[0 .. cache.len - 1] });
    try testing.expectError(error.InvalidCache, Signer.open(allocator, io, tmp.dir, &seed, &key));
    try dir.writeFile(io, .{ .sub_path = "tree", .data = cache });
    const reopened = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer reopened.deinit(allocator, io);
    try testing.expectEqual(1024, (try reopened.sign(io, &message)).leafIndex());
}

test "an invalid cache can be replaced without losing reservations" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var work = testing.tmpDir(.{});
    defer work.cleanup();
    const options: xmss.SigningTree.GenerateOptions = .{ .checkpoint_dir = work.dir };
    const leaves = try xmss.LeafRange.forKey(11);
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, options);
    defer tree.deinit(allocator);
    const key = &tree.public_key;
    const used = [_]xmss.LeafRange{.{ .first = 0, .last = 1024 }};
    try xmss_signer.importLeafHistory(allocator, io, tmp.dir, key, &used);
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
    defer dir.close(io);
    var legacy: [48]u8 = undefined;
    std.mem.writeInt(u32, legacy[0..4], leaves.first, .little);
    std.mem.writeInt(u32, legacy[4..8], leaves.last, .little);
    @memcpy(legacy[8..], std.mem.sliceAsBytes(tree.nodesAtHeight(10)));
    try dir.writeFile(io, .{ .sub_path = "tree", .data = &legacy });
    try testing.expectError(error.InvalidCache, Signer.open(allocator, io, tmp.dir, &seed, key));

    var bytes: [128]u8 = undefined;
    try testing.expectEqualSlices(u8, &legacy, try dir.readFile(io, "tree", &bytes));
    const history = try xmss_signer.exportLeafHistory(allocator, io, tmp.dir, key);
    defer allocator.free(history);
    try testing.expectEqualSlices(xmss.LeafRange, &used, history);

    var restored = try xmss.SigningTree.generate(allocator, io, &seed, 11, options);
    defer restored.deinit(allocator);
    try testing.expectEqual(key.*, restored.public_key);
    try xmss_signer.installTreeCache(allocator, io, tmp.dir, &restored);
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1025, sig.leafIndex());
    try testing.expect(xmss.verify(key, &message, &sig));
}

test "open releases the lock and intermediate allocations on allocation failure" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 1);
    try testing.checkAllAllocationFailures(allocator, struct {
        fn run(gpa: std.mem.Allocator, dir: std.Io.Dir, pk: *const xmss.PublicKey) !void {
            const opened = try Signer.open(gpa, io, dir, &seed, pk);
            defer opened.deinit(gpa, io);
        }
    }.run, .{ tmp.dir, &key });
}

test "a failed reservation never returns a signature and disables the signer until reopened" {
    const Failure = struct {
        fn syncDirectory(_: ?*anyopaque, file: std.Io.File) std.Io.File.SyncError!void {
            const stat = file.stat(io) catch return error.Unexpected;
            if (stat.kind == .directory) return error.InputOutput;
            return file.sync(io);
        }
    };
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = try provision(tmp.dir, 11);
    {
        const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
        defer signer.deinit(allocator, io);
        var hooks = io.vtable.*;
        hooks.fileSync = Failure.syncDirectory;
        const failing_io: std.Io = .{ .userdata = io.userdata, .vtable = &hooks };
        try testing.expectError(error.InputOutput, signer.sign(failing_io, &message));
        try testing.expectError(error.SignerStateUnknown, signer.remainingLeaves(io));
        try testing.expectError(error.SignerStateUnknown, signer.sign(io, &message));
    }
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}
