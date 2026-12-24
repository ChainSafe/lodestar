const std = @import("std");
const testing = std.testing;
const allocator = testing.allocator;
const io = testing.io;
const xmss = @import("lean_xmss");
const Range = xmss.LeafRange;
const signer = @import("root.zig");
const Signer = signer.Signer;
const key: xmss.PublicKey = .{ .root = @splat(4), .parameter = @splat(9) };
const seed: xmss.Seed = @splat(6);
const message: xmss.Message = @splat(1);

fn expectRanges(parent: std.Io.Dir, pk: *const xmss.PublicKey, expected: []const Range) !void {
    const actual = try signer.exportLeafHistory(allocator, io, parent, pk);
    defer allocator.free(actual);
    try testing.expectEqualSlices(Range, expected, actual);
}

fn provision(parent: std.Io.Dir, tree: *const xmss.SigningTree) !void {
    try signer.create(io, parent, &tree.public_key);
    try signer.installTreeCache(allocator, io, parent, tree);
}

test "open distinguishes an absent key, a missing cache and lost history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try testing.expectError(error.KeyNotFound, Signer.open(allocator, io, tmp.dir, &seed, &key));
    try signer.create(io, tmp.dir, &key);
    try expectRanges(tmp.dir, &key, &.{});
    try testing.expectError(error.MissingTreeCache, Signer.open(allocator, io, tmp.dir, &seed, &key));

    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
    defer dir.close(io);
    try dir.deleteFile(io, "state");
    try testing.expectError(error.InvalidSignerState, Signer.open(allocator, io, tmp.dir, &seed, &key));
}

test "offline import unions sparse, unsorted histories without a seed or tree" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const sparse = [_]Range{
        .{ .first = 1610645504, .last = 1611415504 },
        .{ .first = 0, .last = 0 },
        .{ .first = 32768, .last = 35776 },
    };
    try signer.importLeafHistory(allocator, io, tmp.dir, &key, &sparse);
    try expectRanges(tmp.dir, &key, &.{ sparse[1], sparse[2], sparse[0] });
    const additions = [_]Range{
        .{ .first = 35777, .last = 35780 },
        .{ .first = 30000, .last = 34000 },
        .{ .first = 30000, .last = 34000 },
        .{ .first = 1, .last = 3 },
    };
    try signer.importLeafHistory(allocator, io, tmp.dir, &key, &additions);
    try signer.importLeafHistory(allocator, io, tmp.dir, &key, &sparse);
    try signer.importLeafHistory(allocator, io, tmp.dir, &key, &.{});
    try expectRanges(tmp.dir, &key, &.{
        .{ .first = 0, .last = 3 },
        .{ .first = 30000, .last = 35780 },
        sparse[0],
    });
}

test "a full import leaves room for the local prefix and round trips after signing" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var destination = testing.tmpDir(.{});
    defer destination.cleanup();
    const log_leaves = 11;
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, log_leaves, .none);
    defer tree.deinit(allocator);
    const pk = tree.public_key;
    try provision(tmp.dir, &tree);
    const imported = try allocator.alloc(Range, 1 << 20);
    defer allocator.free(imported);
    for (imported, 0..) |*range, i| {
        const index: u32 = @intCast(2048 + 2 * i);
        range.* = .{ .first = index, .last = index };
    }
    try signer.importLeafHistory(allocator, io, tmp.dir, &pk, imported);
    const extra = [_]Range{.{ .first = 1030, .last = 1030 }};
    try testing.expectError(error.TooManyRanges, signer.importLeafHistory(allocator, io, tmp.dir, &pk, &extra));
    try signer.importLeafHistory(allocator, io, destination.dir, &pk, imported);
    try testing.expectError(error.TooManyRanges, signer.importLeafHistory(allocator, io, destination.dir, &pk, &extra));
    {
        const reopened = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
        defer reopened.deinit(allocator, io);
        try testing.expectEqual(0, (try reopened.sign(io, &message)).leafIndex());
    }
    const history = try signer.exportLeafHistory(allocator, io, tmp.dir, &pk);
    defer allocator.free(history);
    try testing.expectEqual(imported.len + 1, history.len);
    try testing.expectEqual(Range{ .first = 0, .last = 1023 }, history[0]);
    try testing.expectEqualSlices(Range, imported, history[1..]);
    try testing.expectError(error.TooManyRanges, signer.importLeafHistory(allocator, io, tmp.dir, &pk, &extra));
    try expectRanges(tmp.dir, &pk, history);
    try signer.importLeafHistory(allocator, io, destination.dir, &pk, history);
    try expectRanges(destination.dir, &pk, history);
    try signer.installTreeCache(allocator, io, destination.dir, &tree);
    const migrated = try Signer.open(allocator, io, destination.dir, &seed, &pk);
    defer migrated.deinit(allocator, io);
    try testing.expectEqual(1024, (try migrated.sign(io, &message)).leafIndex());
}

test "offline access requires a stopped signer and exports abandoned reservations" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .none);
    defer tree.deinit(allocator);
    const pk = tree.public_key;
    try provision(tmp.dir, &tree);
    {
        const active = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectError(error.SignerInUse, signer.importLeafHistory(allocator, io, tmp.dir, &pk, &.{.all}));
        try testing.expectError(error.SignerInUse, signer.exportLeafHistory(allocator, io, tmp.dir, &pk));
    }
    try expectRanges(tmp.dir, &pk, &.{});
    {
        const active = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectEqual(0, (try active.sign(io, &message)).leafIndex());
    }
    try testing.expectError(error.PathAlreadyExists, signer.create(io, tmp.dir, &pk));
    try expectRanges(tmp.dir, &pk, &.{.{ .first = 0, .last = 1023 }});
    try signer.importLeafHistory(allocator, io, tmp.dir, &pk, &.{.{ .first = 1015, .last = 1030 }});
    const reopened = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
    defer reopened.deinit(allocator, io);
    try testing.expectEqual(1031, (try reopened.sign(io, &message)).leafIndex());
}

test "signing skips imported leaves within a reservation and across subtrees" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 11, .none);
    defer tree.deinit(allocator);
    const pk = tree.public_key;
    try provision(tmp.dir, &tree);
    try signer.importLeafHistory(allocator, io, tmp.dir, &pk, &.{
        .{ .first = 0, .last = 1018 },
        .{ .first = 1022, .last = 1027 },
        .{ .first = 1040, .last = 2047 },
        .{ .first = 1020, .last = 1020 },
        .{ .first = 1030, .last = 1034 },
    });
    {
        const active = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectEqual(9, try active.remainingLeaves(io));
        for ([_]u32{ 1019, 1021, 1028 }, 1..) |index, signed| {
            errdefer std.debug.print("expected leaf {d}\n", .{index});
            const sig = try active.sign(io, &message);
            try testing.expectEqual(index, sig.leafIndex());
            try testing.expect(xmss.verify(&pk, &message, &sig));
            try testing.expectEqual(9 - signed, try active.remainingLeaves(io));
        }
    }
    try expectRanges(tmp.dir, &pk, &.{ .{ .first = 0, .last = 1034 }, .{ .first = 1040, .last = 2047 } });
    {
        const active = try Signer.open(allocator, io, tmp.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectEqual(5, try active.remainingLeaves(io));
        try testing.expectEqual(1035, (try active.sign(io, &message)).leafIndex());
    }
    try signer.importLeafHistory(allocator, io, tmp.dir, &pk, &.{.all});
    try testing.expectError(error.KeyExhausted, Signer.open(allocator, io, tmp.dir, &seed, &pk));
}

test "reversed ranges, missing state and damaged state never overwrite history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const valid = [_]Range{.{ .first = 4, .last = 8 }};
    const bad = [_]Range{ .{ .first = 12, .last = 13 }, .{ .first = 11, .last = 10 } };
    try testing.expectError(error.InvalidRange, signer.importLeafHistory(allocator, io, tmp.dir, &key, &bad));
    try testing.expectError(error.KeyNotFound, signer.exportLeafHistory(allocator, io, tmp.dir, &key));
    try signer.importLeafHistory(allocator, io, tmp.dir, &key, &valid);
    try testing.expectError(error.InvalidRange, signer.importLeafHistory(allocator, io, tmp.dir, &key, &bad));
    try expectRanges(tmp.dir, &key, &valid);
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(key.root ++ key.parameter, .lower), .{});
    defer dir.close(io);
    try dir.writeFile(io, .{ .sub_path = "state", .data = "broken" });
    try testing.expectError(error.InvalidSignerState, signer.importLeafHistory(allocator, io, tmp.dir, &key, &valid));
    try dir.deleteFile(io, "state");
    try testing.expectError(error.InvalidSignerState, signer.importLeafHistory(allocator, io, tmp.dir, &key, &valid));
    try testing.expectError(error.InvalidSignerState, signer.exportLeafHistory(allocator, io, tmp.dir, &key));
}

test "migration transfers reservations and installs the public tree without resetting history" {
    var source = testing.tmpDir(.{});
    defer source.cleanup();
    var dest = testing.tmpDir(.{});
    defer dest.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 12, .none);
    defer tree.deinit(allocator);
    const pk = tree.public_key;
    try provision(source.dir, &tree);
    {
        const active = try Signer.open(allocator, io, source.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectEqual(0, (try active.sign(io, &message)).leafIndex());
    }
    const history = try signer.exportLeafHistory(allocator, io, source.dir, &pk);
    defer allocator.free(history);
    try signer.importLeafHistory(allocator, io, dest.dir, &pk, history);
    try testing.expectError(error.MissingTreeCache, Signer.open(allocator, io, dest.dir, &seed, &pk));
    try signer.installTreeCache(allocator, io, dest.dir, &tree);
    try signer.installTreeCache(allocator, io, dest.dir, &tree);
    try expectRanges(dest.dir, &pk, history);
    {
        const active = try Signer.open(allocator, io, dest.dir, &seed, &pk);
        defer active.deinit(allocator, io);
        try testing.expectError(error.SignerInUse, signer.installTreeCache(allocator, io, dest.dir, &tree));
        const sig = try active.sign(io, &message);
        try testing.expectEqual(1024, sig.leafIndex());
        try testing.expect(xmss.verify(&pk, &message, &sig));
    }
    const updated = try signer.exportLeafHistory(allocator, io, dest.dir, &pk);
    defer allocator.free(updated);
    try signer.importLeafHistory(allocator, io, source.dir, &pk, updated);
    const resumed = try Signer.open(allocator, io, source.dir, &seed, &pk);
    defer resumed.deinit(allocator, io);
    try testing.expectEqual(2048, (try resumed.sign(io, &message)).leafIndex());
}

test "cache installation releases the lock and leaves the tree with the caller on allocation failure" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 1, .none);
    defer tree.deinit(allocator);
    try signer.create(io, tmp.dir, &tree.public_key);
    try testing.checkAllAllocationFailures(allocator, signer.installTreeCache, .{ io, tmp.dir, &tree });
    const active = try Signer.open(allocator, io, tmp.dir, &seed, &tree.public_key);
    defer active.deinit(allocator, io);
    try testing.expectEqual(2, try active.remainingLeaves(io));
}

test "offline operations release allocations and the key lock on failure" {
    try testing.checkAllAllocationFailures(allocator, struct {
        fn run(gpa: std.mem.Allocator) !void {
            var tmp = testing.tmpDir(.{});
            defer tmp.cleanup();
            const first: Range = .{ .first = 24, .last = 26 };
            const second: Range = .{ .first = 120, .last = 125 };
            try signer.importLeafHistory(gpa, io, tmp.dir, &key, &.{first});
            try signer.importLeafHistory(gpa, io, tmp.dir, &key, &.{second});
            const exported = try signer.exportLeafHistory(gpa, io, tmp.dir, &key);
            defer gpa.free(exported);
            try testing.expectEqualSlices(Range, &.{ first, second }, exported);
        }
    }.run, .{});
}
