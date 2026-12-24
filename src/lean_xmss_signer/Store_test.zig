const std = @import("std");
const testing = std.testing;
const io = testing.io;
const allocator = testing.allocator;
const xmss = @import("lean_xmss");
const Store = @import("Store.zig");
const key: xmss.PublicKey = .{ .root = @splat(2), .parameter = @splat(7) };

fn openEmpty(parent: std.Io.Dir) !Store {
    try Store.importLeafHistory(allocator, io, parent, &key, &.{});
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
    {
        var store = try Store.create(allocator, io, tmp.dir, &tree);
        defer store.close(allocator, io);
        _ = try store.takeLeaf(io, tree.leaves);
        try store.dir.deleteFile(io, "state");
    }
    try testing.expectError(error.FileNotFound, Store.open(allocator, io, tmp.dir, &tree.public_key));
    try testing.expectError(error.PathAlreadyExists, Store.create(allocator, io, tmp.dir, &tree));
}

const Fault = enum {
    partial_write,
    file_sync,
    rename,
    directory_sync,

    fn inject(fault: Fault, hooks: *std.Io.VTable) std.Io {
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
        file: std.Io.File,
        _: []const u8,
        data: []const []const u8,
        _: usize,
        offset: u64,
    ) std.Io.File.WritePositionalError!usize {
        if (offset != 0) return error.NoSpaceLeft;
        return file.writePositional(io, &.{data[0][0..12]}, 0);
    }

    fn failFileSync(_: ?*anyopaque, _: std.Io.File) std.Io.File.SyncError!void {
        return error.InputOutput;
    }

    fn failRename(_: ?*anyopaque, _: std.Io.Dir, _: []const u8, _: std.Io.Dir, _: []const u8) std.Io.Dir.RenameError!void {
        return error.NoSpaceLeft;
    }

    fn failDirectorySync(_: ?*anyopaque, file: std.Io.File) std.Io.File.SyncError!void {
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

    var hooks: std.Io.VTable = undefined;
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
            var hooks: std.Io.VTable = undefined;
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

test "failed creation can be retried before state is published" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var hooks: std.Io.VTable = undefined;
    const failing_io = Fault.rename.inject(&hooks);
    var tree = try xmss.SigningTree.generate(allocator, io, &@splat(1), 0, .none);
    defer tree.deinit(allocator);
    try testing.expectError(error.NoSpaceLeft, Store.create(allocator, failing_io, tmp.dir, &tree));
    try testing.expectError(error.FileNotFound, Store.open(allocator, io, tmp.dir, &tree.public_key));
    var store = try Store.create(allocator, io, tmp.dir, &tree);
    defer store.close(allocator, io);
    try testing.expectEqual(0, try store.takeLeaf(io, tree.leaves));
}

test "a failed first import leaves no empty directory blocking a retry" {
    const history = [_]xmss.LeafRange{.{ .first = 0, .last = 1023 }};
    for (std.enums.values(Fault)) |fault| {
        errdefer std.debug.print("failure at {s}\n", .{@tagName(fault)});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        var hooks: std.Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &history));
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
        var hooks: std.Io.VTable = undefined;
        const failing_io = fault.inject(&hooks);
        try testing.expectError(fault.expectedError(), Store.importLeafHistory(allocator, failing_io, tmp.dir, &key, &.{incoming}));
        var reopened = try Store.open(allocator, io, tmp.dir, &key);
        defer reopened.close(allocator, io);
        const ranges: []const xmss.LeafRange = if (fault == .directory_sync) &.{ incoming, local } else &.{local};
        try testing.expectEqualSlices(xmss.LeafRange, ranges, reopened.usage.ranges.items);
    }
}
