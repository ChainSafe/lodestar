const std = @import("std");
const testing = std.testing;
const io = testing.io;
const allocator = testing.allocator;
const Io = std.Io;
const xmss = @import("lean_xmss");
const Store = @import("Store.zig");
const key: xmss.PublicKey = .{ .root = @splat(2), .parameter = @splat(7) };

fn openEmpty(parent: Io.Dir) !Store {
    try Store.create(io, parent, &key);
    return Store.open(allocator, io, parent, &key);
}

test "exclusive ownership survives replacement of the state file" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var store = try openEmpty(tmp.dir);
    defer store.close(allocator, io);
    _ = try store.takeLeaf(io, .all);
    try testing.expectError(error.SignerInUse, Store.open(allocator, io, tmp.dir, &key));
}

test "missing history cannot be recreated by opening or creating the same key" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &@splat(1), 0, .none);
    defer tree.deinit(allocator);
    const pk = &tree.public_key;
    try Store.create(io, tmp.dir, pk);
    try Store.installTreeCache(allocator, io, tmp.dir, &tree);
    {
        var store = try Store.open(allocator, io, tmp.dir, pk);
        defer store.close(allocator, io);
        _ = try store.takeLeaf(io, tree.leaves);
        try store.dir.deleteFile(io, "state");
    }
    try testing.expectError(error.InvalidSignerState, Store.open(allocator, io, tmp.dir, pk));
    try testing.expectError(error.PathAlreadyExists, Store.create(io, tmp.dir, pk));
    try testing.expectError(error.InvalidSignerState, Store.installTreeCache(allocator, io, tmp.dir, &tree));
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(tree.public_key.root ++ tree.public_key.parameter, .lower), .{});
    defer dir.close(io);
    try dir.deleteFile(io, "tree");
    try testing.expectError(error.PathAlreadyExists, Store.create(io, tmp.dir, pk));
    try testing.expectError(error.InvalidSignerState, Store.importLeafHistory(allocator, io, tmp.dir, pk, &.{}));
}

const Fault = enum {
    partial_write,
    file_sync,
    rename,
    directory_sync,

    fn inject(fault: Fault, hooks: *Io.VTable) Io {
        hooks.* = io.vtable.*;
        switch (fault) {
            .partial_write => hooks.fileWritePositional = partialWrite,
            .file_sync => hooks.fileSync = failFileSync,
            .rename => hooks.dirRename = failRename,
            .directory_sync => hooks.fileSync = failDirectorySync,
        }
        return .{ .userdata = io.userdata, .vtable = hooks };
    }

    fn expectedError(fault: Fault) error{ NoSpaceLeft, InputOutput } {
        return switch (fault) {
            .partial_write, .rename => error.NoSpaceLeft,
            .file_sync, .directory_sync => error.InputOutput,
        };
    }

    fn partialWrite(
        _: ?*anyopaque,
        file: Io.File,
        _: []const u8,
        data: []const []const u8,
        _: usize,
        offset: u64,
    ) Io.File.WritePositionalError!usize {
        if (offset != 0) return error.NoSpaceLeft;
        return file.writePositional(io, &.{data[0][0..12]}, 0);
    }

    fn failFileSync(_: ?*anyopaque, _: Io.File) Io.File.SyncError!void {
        return error.InputOutput;
    }

    fn failRename(_: ?*anyopaque, _: Io.Dir, _: []const u8, _: Io.Dir, _: []const u8) Io.Dir.RenameError!void {
        return error.NoSpaceLeft;
    }

    fn failDirectorySync(_: ?*anyopaque, file: Io.File) Io.File.SyncError!void {
        const stat = file.stat(io) catch return error.Unexpected;
        if (stat.kind == .directory) return error.InputOutput;
        return file.sync(io);
    }
};

test "only the first leaf of a fresh subtree requires a commit" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var store = try openEmpty(tmp.dir);
    defer store.close(allocator, io);
    try testing.expectEqual(0, try store.takeLeaf(io, .all));

    var hooks: Io.VTable = undefined;
    const failing_io = Fault.partial_write.inject(&hooks);
    for (1..1024) |i| {
        errdefer std.debug.print("expected leaf {d}\n", .{i});
        try testing.expectEqual(i, try store.takeLeaf(failing_io, .all));
    }
    try testing.expectError(error.NoSpaceLeft, store.takeLeaf(failing_io, .all));
    try testing.expectError(error.SignerStateUnknown, store.takeLeaf(io, .all));
}

test "failed reservations require reopening at the last published state" {
    const leaves = try xmss.LeafRange.forKey(12);
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        {
            try Store.importLeafHistory(allocator, io, tmp.dir, &key, &.{.{ .first = 0, .last = 1022 }});
            var store = try Store.open(allocator, io, tmp.dir, &key);
            defer store.close(allocator, io);
            try testing.expectEqual(1023, try store.takeLeaf(io, leaves));
            var hooks: Io.VTable = undefined;
            const failing_io = fault.inject(&hooks);
            try testing.expectError(fault.expectedError(), store.takeLeaf(failing_io, leaves));
            try testing.expectError(error.SignerStateUnknown, store.takeLeaf(io, leaves));
        }
        var reopened = try Store.open(allocator, io, tmp.dir, &key);
        defer reopened.close(allocator, io);
        const next: u32 = if (fault == .directory_sync) 2048 else 1024;
        try testing.expectEqual(next, try reopened.takeLeaf(io, leaves));
    }
}

test "failure before the directory rename leaves no key directory" {
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        var tmp = testing.tmpDir(.{ .iterate = true });
        defer tmp.cleanup();
        var hooks: Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.create(failing_io, tmp.dir, &key));
        var entries = tmp.dir.iterate();
        try testing.expectEqual(null, try entries.next(io));
        var store = try openEmpty(tmp.dir);
        defer store.close(allocator, io);
        try testing.expectEqual(0, try store.takeLeaf(io, .all));
    }
}

test "a failed first import leaves no empty directory blocking a retry" {
    const history = [_]xmss.LeafRange{.{ .first = 0, .last = 1023 }};
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        var hooks: Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &history));
        try testing.expectError(error.KeyNotFound, Store.open(allocator, io, tmp.dir, &key));
        try Store.importLeafHistory(allocator, io, tmp.dir, &key, &history);
        var reopened = try Store.open(allocator, io, tmp.dir, &key);
        defer reopened.close(allocator, io);
        try testing.expectEqual(1024, try reopened.nextLeaf(.all));
    }
}

test "failed imports preserve the complete old or merged history" {
    const local: xmss.LeafRange = .{ .first = 70, .last = 85 };
    const incoming: xmss.LeafRange = .{ .first = 10, .last = 13 };
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        try Store.importLeafHistory(allocator, io, tmp.dir, &key, &.{local});
        var hooks: Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &.{incoming}));
        var reopened = try Store.open(allocator, io, tmp.dir, &key);
        defer reopened.close(allocator, io);
        const ranges: []const xmss.LeafRange = if (fault == .directory_sync) &.{ incoming, local } else &.{local};
        try testing.expectEqualSlices(xmss.LeafRange, ranges, reopened.usage.ranges.items);
    }
}

test "an unsupported exclusive rename leaves the key unpublished" {
    const Failure = struct {
        fn rename(_: ?*anyopaque, _: Io.Dir, _: []const u8, _: Io.Dir, _: []const u8) Io.Dir.RenamePreserveError!void {
            return error.OperationUnsupported;
        }
    };
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var hooks = io.vtable.*;
    hooks.dirRenamePreserve = Failure.rename;
    const failing_io: Io = .{ .userdata = io.userdata, .vtable = &hooks };
    try testing.expectError(error.OperationUnsupported, Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &.{.all}));
    var entries = tmp.dir.iterate();
    try testing.expectEqual(null, try entries.next(io));
}

test "retrying a competing first import merges both histories" {
    const Race = struct {
        const winning = [_]xmss.LeafRange{.{ .first = 10, .last = 12 }};

        fn rename(_: ?*anyopaque, src: Io.Dir, from: []const u8, dest: Io.Dir, to: []const u8) Io.Dir.RenamePreserveError!void {
            // Publish a second import after the first has staged its history.
            Store.importLeafHistory(allocator, io, dest, &key, &winning) catch return error.Unexpected;
            return src.renamePreserve(from, dest, to, io);
        }
    };
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var hooks = io.vtable.*;
    hooks.dirRenamePreserve = Race.rename;
    const racing_io: Io = .{ .userdata = io.userdata, .vtable = &hooks };
    const incoming = [_]xmss.LeafRange{.{ .first = 20, .last = 21 }};
    try testing.expectError(error.PathAlreadyExists, Store.importLeafHistory(allocator, racing_io, tmp.dir, &key, &incoming));
    const winner = try Store.exportLeafHistory(allocator, io, tmp.dir, &key);
    defer allocator.free(winner);
    try testing.expectEqualSlices(xmss.LeafRange, &Race.winning, winner);

    try Store.importLeafHistory(allocator, io, tmp.dir, &key, &incoming);
    const merged = try Store.exportLeafHistory(allocator, io, tmp.dir, &key);
    defer allocator.free(merged);
    try testing.expectEqualSlices(xmss.LeafRange, &.{ Race.winning[0], incoming[0] }, merged);
}

fn failParentSync(_: ?*anyopaque, file: Io.File) Io.File.SyncError!void {
    const stat = file.stat(io) catch return error.Unexpected;
    if (stat.kind == .directory) {
        // Only the key directory contains a state file at sync time.
        const dir: Io.Dir = .{ .handle = file.handle };
        dir.access(io, "state", .{}) catch |err| switch (err) {
            error.FileNotFound => return error.InputOutput,
            else => return error.Unexpected,
        };
    }
    return file.sync(io);
}

test "a parent sync failure preserves the history and blocks signing until sync succeeds" {
    const Signer = @import("root.zig").Signer;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const seed: xmss.Seed = @splat(3);
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 1, .none);
    defer tree.deinit(allocator);
    var hooks = io.vtable.*;
    hooks.fileSync = failParentSync;
    const failing_io: Io = .{ .userdata = io.userdata, .vtable = &hooks };
    const pk = &tree.public_key;
    try testing.expectError(error.InputOutput, Store.create(failing_io, tmp.dir, pk));
    try testing.expectError(error.PathAlreadyExists, Store.create(io, tmp.dir, pk));
    try testing.expectError(error.MissingTreeCache, Signer.open(allocator, io, tmp.dir, &seed, pk));
    try Store.installTreeCache(allocator, io, tmp.dir, &tree);
    try testing.expectError(error.InputOutput, Signer.open(allocator, failing_io, tmp.dir, &seed, pk));
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, pk);
    defer signer.deinit(allocator, io);
    try testing.expectEqual(2, try signer.remainingLeaves(io));
    try testing.expectEqual(0, (try signer.sign(io, &@splat(0))).leafIndex());
}

test "a first import can be inspected and retried after a parent sync failure" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var hooks = io.vtable.*;
    hooks.fileSync = failParentSync;
    const failing_io: Io = .{ .userdata = io.userdata, .vtable = &hooks };
    const used = [_]xmss.LeafRange{.{ .first = 0, .last = 1023 }};
    try testing.expectError(error.InputOutput, Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &used));
    const history = try Store.exportLeafHistory(allocator, failing_io, tmp.dir, &key);
    defer allocator.free(history);
    try testing.expectEqualSlices(xmss.LeafRange, &used, history);
    try testing.expectError(error.InputOutput, Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &used));
    try Store.importLeafHistory(allocator, io, tmp.dir, &key, &used);
    var store = try Store.open(allocator, io, tmp.dir, &key);
    defer store.close(allocator, io);
    try testing.expectEqualSlices(xmss.LeafRange, &used, store.usage.ranges.items);
    try testing.expectError(error.MissingTreeCache, store.openTree(io));
}

test "a partial first cache write can be retried without recreating the key" {
    const Signer = @import("root.zig").Signer;
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const seed: xmss.Seed = @splat(3);
    var tree = try xmss.SigningTree.generate(allocator, io, &seed, 1, .none);
    defer tree.deinit(allocator);
    const pk = &tree.public_key;
    try testing.expectError(error.KeyNotFound, Store.installTreeCache(allocator, io, tmp.dir, &tree));
    try Store.create(io, tmp.dir, pk);

    var hooks: Io.VTable = undefined;
    const failing_io = Fault.partial_write.inject(&hooks);
    try testing.expectError(error.NoSpaceLeft, Store.installTreeCache(allocator, failing_io, tmp.dir, &tree));
    try testing.expectError(error.MissingTreeCache, Signer.open(allocator, io, tmp.dir, &seed, pk));
    try Store.installTreeCache(allocator, io, tmp.dir, &tree);
    const signer = try Signer.open(allocator, io, tmp.dir, &seed, pk);
    defer signer.deinit(allocator, io);
    const message: xmss.Message = @splat(1);
    const sig = try signer.sign(io, &message);
    try testing.expectEqual(0, sig.leafIndex());
    try testing.expect(xmss.verify(pk, &message, &sig));
}

test "cache replacement preserves state across write, rename and sync failures" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var tree = try xmss.SigningTree.generate(allocator, io, &@splat(4), 2, .none);
    defer tree.deinit(allocator);
    const pk = &tree.public_key;
    try Store.importLeafHistory(allocator, io, tmp.dir, pk, &.{.{ .first = 0, .last = 1 }});
    try Store.installTreeCache(allocator, io, tmp.dir, &tree);
    const dir = try tmp.dir.openDir(io, &std.fmt.bytesToHex(pk.root ++ pk.parameter, .lower), .{});
    defer dir.close(io);
    var original: [128]u8 = undefined;
    const cache = try dir.readFile(io, "tree", &original);
    var record: [128]u8 = undefined;
    const history = try dir.readFile(io, "state", &record);
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        const old = "damaged cache";
        try dir.writeFile(io, .{ .sub_path = "tree", .data = old });
        var hooks: Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.installTreeCache(allocator, failing_io, tmp.dir, &tree));
        var bytes: [128]u8 = undefined;
        const expected = if (fault == .directory_sync) cache else old;
        try testing.expectEqualSlices(u8, expected, try dir.readFile(io, "tree", &bytes));
        try testing.expectEqualSlices(u8, history, try dir.readFile(io, "state", &bytes));
        try Store.installTreeCache(allocator, io, tmp.dir, &tree);
        try testing.expectEqualSlices(u8, cache, try dir.readFile(io, "tree", &bytes));
        try testing.expectEqualSlices(u8, history, try dir.readFile(io, "state", &bytes));
    }

    try dir.writeFile(io, .{ .sub_path = "tree", .data = "old" });
    try dir.writeFile(io, .{ .sub_path = "state", .data = "broken" });
    try testing.expectError(error.InvalidSignerState, Store.installTreeCache(allocator, io, tmp.dir, &tree));
    var bytes: [128]u8 = undefined;
    try testing.expectEqualSlices(u8, "old", try dir.readFile(io, "tree", &bytes));
}
