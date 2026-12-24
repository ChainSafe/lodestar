//! A store manages the leaf history and tree cache for one key.
//!
//! `takeLeaf` records the entire reservation as used on disk before
//! returning its first leaf. The store tracks progress through that
//! range in memory, so reopening skips any unused leaves in it.

const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const xmss = @import("lean_xmss");
const LeafUsage = @import("LeafUsage.zig");
const leaf_history = @import("leaf_history.zig");
const TreeCache = @import("TreeCache.zig");
const Store = @This();

dir: Io.Dir,
lock: Io.File,
key: xmss.PublicKey,
usage: LeafUsage = .{},
remaining: ?xmss.LeafRange = null,
failed: bool = false,

fn keyName(key: *const xmss.PublicKey) [80]u8 {
    return std.fmt.bytesToHex(leaf_history.keyId(key), .lower);
}

fn acquire(io: Io, parent: Io.Dir, name: []const u8, key: *const xmss.PublicKey) !Store {
    const dir = parent.openDir(io, name, .{ .follow_symlinks = false }) catch |err| switch (err) {
        error.FileNotFound => return error.KeyNotFound,
        else => return err,
    };
    errdefer dir.close(io);
    // Lock the directory because each commit replaces `state`. A lock on
    // `state` would stay with the old file. Open "." because `openDir`
    // can return a path-only descriptor that cannot be locked or synced.
    const lock = try dir.openFile(io, ".", .{});
    errdefer lock.close(io);
    if (!try lock.tryLock(io, .exclusive)) return error.SignerInUse;
    return .{ .dir = dir, .lock = lock, .key = key.* };
}

fn release(self: *const Store, io: Io) void {
    self.lock.close(io);
    self.dir.close(io);
}

pub fn create(io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !void {
    try publish(io, parent, key, &.{});
}

/// Keep the directory locked across the rename. Even an empty destination
/// may belong to a key whose history was lost.
fn publish(io: Io, parent: Io.Dir, key: *const xmss.PublicKey, ranges: []const xmss.LeafRange) !void {
    var random: [16]u8 = undefined;
    io.random(&random);
    const tmp = ".tmp-".* ++ std.fmt.bytesToHex(random, .lower);
    const store = blk: {
        try parent.createDir(io, &tmp, .fromMode(0o700));
        errdefer parent.deleteTree(io, &tmp) catch {};
        const staged = try acquire(io, parent, &tmp, key);
        errdefer staged.release(io);
        try staged.writeHistory(io, ranges);
        try parent.renamePreserve(&tmp, parent, &keyName(key), io);
        break :blk staged;
    };
    defer store.release(io);
    try store.syncParent(io, parent);
}

pub fn open(allocator: Allocator, io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !Store {
    var store = try lockAndReadHistory(allocator, io, parent, key);
    errdefer store.close(allocator, io);
    // The publisher may have stopped between the rename and the parent sync.
    try store.syncParent(io, parent);
    return store;
}

fn lockAndReadHistory(allocator: Allocator, io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !Store {
    var store = try acquire(io, parent, &keyName(key), key);
    errdefer store.release(io);
    const file = try store.openState(io);
    defer file.close(io);
    store.usage = try leaf_history.read(allocator, io, file, key);
    return store;
}

fn openState(self: *const Store, io: Io) !Io.File {
    return self.dir.openFile(io, "state", .{
        .follow_symlinks = false,
        .allow_directory = false,
    }) catch |err| switch (err) {
        error.FileNotFound => return error.InvalidSignerState,
        else => return err,
    };
}

pub fn installTreeCache(allocator: Allocator, io: Io, parent: Io.Dir, tree: *const xmss.SigningTree) !void {
    var store = try lockAndReadHistory(allocator, io, parent, &tree.public_key);
    defer store.close(allocator, io);
    var tmp = try store.dir.createFileAtomic(io, "tree", .{ .replace = true });
    defer tmp.deinit(io);
    try TreeCache.write(io, tmp.file, tree);
    try tmp.file.sync(io);
    try tmp.replace(io);
    try store.sync(io);
}

pub fn openTree(self: *const Store, io: Io) !Io.File {
    return self.dir.openFile(io, "tree", .{
        .follow_symlinks = false,
        .allow_directory = false,
    }) catch |err| switch (err) {
        error.FileNotFound => return error.MissingTreeCache,
        else => return err,
    };
}

pub fn close(self: *Store, allocator: Allocator, io: Io) void {
    self.usage.deinit(allocator);
    self.release(io);
    self.* = undefined;
}

pub fn remainingLeaves(self: *const Store, leaves: xmss.LeafRange) error{SignerStateUnknown}!u64 {
    if (self.failed) return error.SignerStateUnknown;
    var count = self.usage.unreservedCount(leaves);
    if (self.remaining) |range| count += @as(u64, range.last) - range.first + 1;
    return count;
}

/// This does not reserve the index. Call `takeLeaf` before signing.
pub fn nextLeaf(self: *const Store, leaves: xmss.LeafRange) !u32 {
    if (self.failed) return error.SignerStateUnknown;
    if (self.remaining) |remaining| return remaining.first;
    return self.usage.nextLeaf(leaves);
}

/// Pass the key's full leaf range on every call.
pub fn takeLeaf(self: *Store, io: Io, leaves: xmss.LeafRange) !u32 {
    if (self.failed) return error.SignerStateUnknown;
    if (self.remaining == null) {
        const reserved = try self.usage.reserveNext(leaves);
        try self.commit(io);
        self.remaining = reserved;
    }

    const remaining = &self.remaining.?;
    const index = remaining.first;
    if (index == remaining.last) {
        self.remaining = null;
    } else {
        remaining.first += 1;
    }
    return index;
}

pub fn exportLeafHistory(allocator: Allocator, io: Io, parent: Io.Dir, key: *const xmss.PublicKey) ![]xmss.LeafRange {
    var store = try lockAndReadHistory(allocator, io, parent, key);
    defer store.close(allocator, io);
    return store.usage.ranges.toOwnedSlice(allocator);
}

pub fn importLeafHistory(
    allocator: Allocator,
    io: Io,
    parent: Io.Dir,
    key: *const xmss.PublicKey,
    ranges: []const xmss.LeafRange,
) !void {
    var store = lockAndReadHistory(allocator, io, parent, key) catch |err| switch (err) {
        error.KeyNotFound => {
            var usage: LeafUsage = .{};
            defer usage.deinit(allocator);
            try usage.merge(allocator, ranges);
            return publish(io, parent, key, usage.ranges.items);
        },
        else => return err,
    };
    defer store.close(allocator, io);
    try store.usage.merge(allocator, ranges);
    try store.commit(io);
    try store.syncParent(io, parent);
}

// A commit can fail before or after the rename. On error, reload `state`
// before reserving more leaves.
fn commit(self: *Store, io: Io) !void {
    errdefer self.failed = true;
    try self.writeHistory(io, self.usage.ranges.items);
}

fn writeHistory(self: *const Store, io: Io, ranges: []const xmss.LeafRange) !void {
    var tmp = try self.dir.createFileAtomic(io, "state", .{ .replace = true });
    defer tmp.deinit(io);

    try leaf_history.write(io, tmp.file, &self.key, ranges);
    try tmp.file.sync(io);
    try tmp.replace(io);
    try self.sync(io);
}

fn sync(self: *const Store, io: Io) !void {
    try self.lock.sync(io);
    try self.flushDrive(io);
}

fn syncParent(self: *const Store, io: Io, parent: Io.Dir) !void {
    const root = try parent.openFile(io, ".", .{});
    defer root.close(io);
    try root.sync(io);
    try self.flushDrive(io);
}

fn flushDrive(self: *const Store, io: Io) !void {
    if (@import("builtin").os.tag == .macos) {
        // Darwin's fsync can leave writes in the drive cache.
        const file = try self.openState(io);
        defer file.close(io);
        if (std.c.fcntl(file.handle, std.c.F.FULLFSYNC, @as(c_int, 0)) != 0) return error.FullSyncFailed;
    }
}

test {
    _ = @import("Store_test.zig");
}
