const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const io = testing.io;
const xmss = @import("lean_xmss");
const xmss_signer = @import("root.zig");
const Signer = xmss_signer.Signer;

const seed: xmss.Seed = @splat(9);
const message: xmss.Message = @splat(42);

fn create(parent: std.Io.Dir, log_leaves: u6) !*Signer {
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, log_leaves, .none);
    errdefer tree.deinit(allocator);
    return Signer.create(allocator, io, parent, &seed, &tree);
}

fn openWithHistory(parent: std.Io.Dir, used: []const xmss.LeafRange) !*Signer {
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .none);
    defer tree.deinit(allocator);
    try xmss_signer.importLeafHistory(allocator, io, parent, &tree.public_key, used);
    try xmss_signer.installTreeCache(allocator, io, parent, &tree);
    return Signer.open(allocator, io, parent, &seed, &tree.public_key);
}

test "create and open allow the caller to erase the seed before signing" {
    for ([_]bool{ false, true }) |reopen| {
        errdefer std.debug.print("reopen = {}\n", .{reopen});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        var input = seed;
        var tree = try xmss.SigningTree.generate(allocator, io, &input, 1, .none);
        const key = tree.public_key;
        var signer = Signer.create(allocator, io, tmp.dir, &input, &tree) catch |err| {
            tree.deinit(allocator);
            return err;
        };
        if (reopen) {
            signer.deinit(allocator, io);
            signer = try Signer.open(allocator, io, tmp.dir, &input, &key);
        }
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
}

test "signing needs no allocator after creation or reopening with sparse history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var failing = testing.FailingAllocator.init(allocator, .{});
    const gpa = failing.allocator();
    const key = blk: {
        var tree = try xmss.SigningTree.generate(gpa, io, &seed, 11, .none);
        const active = Signer.create(gpa, io, tmp.dir, &seed, &tree) catch |err| {
            tree.deinit(gpa);
            return err;
        };
        defer active.deinit(gpa, io);
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        try testing.expectEqual(0, (try active.sign(io, &message)).leafIndex());
        try testing.expect(!failing.has_induced_failure);
        break :blk active.publicKey();
    };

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

test "opening prepares the next unused subtree without consuming the leaf" {
    const NoReads = struct {
        fn read(_: ?*anyopaque, _: std.Io.File, _: []const []u8, _: u64) std.Io.File.ReadPositionalError!usize {
            return error.InputOutput;
        }
    };
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = blk: {
        const signer = try create(tmp.dir, 11);
        defer signer.deinit(allocator, io);
        break :blk signer.publicKey();
    };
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
    hooks.fileReadPositional = NoReads.read;
    const no_reads: std.Io = .{ .userdata = io.userdata, .vtable = &hooks };
    const sig = try active.sign(no_reads, &message);
    try testing.expectEqual(1026, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "reopening skips the unused leaves in the last reservation" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = blk: {
        const signer = try create(tmp.dir, 11);
        defer signer.deinit(allocator, io);
        const key = signer.publicKey();
        for (0..2) |index| {
            errdefer std.debug.print("expected leaf {d}\n", .{index});
            const sig = try signer.sign(io, &message);
            try testing.expectEqual(index, sig.leafIndex());
            try testing.expect(xmss.verify(&key, &message, &sig));
        }
        break :blk key;
    };
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "a one-leaf key stays exhausted after reopening" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const key = blk: {
        const signer = try create(tmp.dir, 0);
        defer signer.deinit(allocator, io);
        try testing.expectEqual(1, try signer.remainingLeaves(io));
        const sig = try signer.sign(io, &message);
        try testing.expectEqual(0, sig.leafIndex());
        try testing.expect(xmss.verify(&signer.publicKey(), &message, &sig));
        try testing.expectEqual(0, try signer.remainingLeaves(io));
        try testing.expectError(error.KeyExhausted, signer.sign(io, &message));
        break :blk signer.publicKey();
    };
    try testing.expectError(error.KeyExhausted, Signer.open(allocator, io, tmp.dir, &seed, &key));
}

test "failed subtree preparation consumes the selected leaf" {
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
        try testing.expectError(error.KeyExhausted, signer.sign(io, &message));
    }
    try testing.expectError(error.KeyExhausted, Signer.open(allocator, io, tmp.dir, &seed, &key));
}

test "a damaged later group fails at rollover and a retry uses a fresh leaf" {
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
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
    defer dir.close(io);
    const file = try dir.openFile(io, "tree", .{ .mode = .read_write });
    defer file.close(io);
    const offset = 16 + 256 * @sizeOf(xmss.Hash);
    var original: [1]u8 = undefined;
    try testing.expectEqual(1, try file.readPositionalAll(io, &original, offset));
    try file.writePositionalAll(io, &.{original[0] ^ 1}, offset);
    const active = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer active.deinit(allocator, io);
    const first = try active.sign(io, &message);
    try testing.expectEqual(boundary - 1, first.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &first));
    try testing.expectError(error.InvalidCache, active.sign(io, &message));
    try testing.expectEqual(1, try active.remainingLeaves(io));
    try file.writePositionalAll(io, &original, offset);
    const last = try active.sign(io, &message);
    try testing.expectEqual(boundary + 1, last.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &last));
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

test "a wrong seed and a damaged cache leave the key available for recovery" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .none);
    const bad_seed: xmss.Seed = @splat(10);
    const signer = blk: {
        errdefer tree.deinit(allocator);
        try testing.expectError(error.WrongSeed, Signer.create(allocator, io, tmp.dir, &bad_seed, &tree));
        break :blk try Signer.create(allocator, io, tmp.dir, &seed, &tree);
    };
    const key = signer.publicKey();
    {
        defer signer.deinit(allocator, io);
        _ = try signer.sign(io, &message);
    }
    try testing.expectError(error.InvalidCache, Signer.open(allocator, io, tmp.dir, &bad_seed, &key));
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

test "opening an untagged root-only cache preserves the file and leaf history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const leaves = try xmss.LeafRange.forKey(11);
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .none);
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
}

test "open releases the lock and intermediate allocations on allocation failure" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const signer = try create(tmp.dir, 1);
    const key = signer.publicKey();
    signer.deinit(allocator, io);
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
    const key = blk: {
        const signer = try create(tmp.dir, 11);
        defer signer.deinit(allocator, io);
        var hooks = io.vtable.*;
        hooks.fileSync = Failure.syncDirectory;
        const failing_io: std.Io = .{ .userdata = io.userdata, .vtable = &hooks };
        try testing.expectError(error.InputOutput, signer.sign(failing_io, &message));
        try testing.expectError(error.SignerStateUnknown, signer.remainingLeaves(io));
        try testing.expectError(error.SignerStateUnknown, signer.sign(io, &message));
        break :blk signer.publicKey();
    };
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, &key);
    defer signer.deinit(allocator, io);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(1024, sig.leafIndex());
    try testing.expect(xmss.verify(&key, &message, &sig));
}

test "create transfers ownership of the tree only on success" {
    try testing.checkAllAllocationFailures(allocator, struct {
        fn run(gpa: std.mem.Allocator) !void {
            var tmp = testing.tmpDir(.{});
            defer tmp.cleanup();
            var tree = try xmss.SigningTree.generate(gpa, io, &seed, 0, .none);
            const signer = Signer.create(gpa, io, tmp.dir, &seed, &tree) catch |err| {
                tree.deinit(gpa);
                return err;
            };
            defer signer.deinit(gpa, io);
        }
    }.run, .{});
}
