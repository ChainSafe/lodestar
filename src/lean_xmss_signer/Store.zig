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

fn acquire(io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !Store {
    const name = std.fmt.bytesToHex(key.asBytes().*, .lower);
    const dir = try parent.openDir(io, &name, .{ .follow_symlinks = false });
    errdefer dir.close(io);
    // Lock the directory because each commit replaces `state`. A lock on
    // `state` would stay with the old file. Open "." because `openDir`
    // can return a path-only descriptor that cannot be locked or synced.
    const lock = try dir.openFile(io, ".", .{});
    errdefer lock.close(io);
    if (!try lock.tryLock(io, .exclusive)) return error.SignerInUse;
    return .{ .dir = dir, .lock = lock, .key = key.* };
}

fn createDirectory(io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !Store {
    const name = std.fmt.bytesToHex(key.asBytes().*, .lower);
    try parent.createDir(io, &name, .fromMode(0o700));
    errdefer parent.deleteDir(io, &name) catch {};

    // Sync the parent so the key directory survives a crash after signing.
    const root = try parent.openFile(io, ".", .{});
    defer root.close(io);
    try root.sync(io);
    return acquire(io, parent, key);
}

fn abortCreate(self: *Store, allocator: Allocator, io: Io, parent: Io.Dir) void {
    const name = std.fmt.bytesToHex(self.key.asBytes().*, .lower);
    self.close(allocator, io);
    parent.deleteDir(io, &name) catch {};
}

pub fn create(allocator: Allocator, io: Io, parent: Io.Dir, tree: *const xmss.SigningTree) !Store {
    var store = try createDirectory(io, parent, &tree.public_key);
    errdefer store.abortCreate(allocator, io, parent);
    store.usage = try LeafUsage.init(allocator, 0);
    {
        try store.writeTree(io, tree);
        errdefer store.dir.deleteFile(io, "tree") catch {};
        try store.replaceHistory(io);
    }
    // Once the rename succeeds, a sync failure must leave both files in place.
    try store.sync(io);
    return store;
}

pub fn open(allocator: Allocator, io: Io, parent: Io.Dir, key: *const xmss.PublicKey) !Store {
    var store = try acquire(io, parent, key);
    errdefer store.close(allocator, io);
    try store.readHistory(allocator, io);
    return store;
}

fn readHistory(self: *Store, allocator: Allocator, io: Io) !void {
    const file = try self.dir.openFile(io, "state", .{ .follow_symlinks = false, .allow_directory = false });
    defer file.close(io);
    self.usage = try leaf_history.read(allocator, io, file, &self.key);
}

fn writeTree(self: *const Store, io: Io, tree: *const xmss.SigningTree) !void {
    std.debug.assert(std.mem.eql(u8, self.key.asBytes(), tree.public_key.asBytes()));
    try self.usage.checkPrefix(tree.leaves.first);
    var tmp = try self.dir.createFileAtomic(io, "tree", .{ .replace = false });
    defer tmp.deinit(io);
    try TreeCache.write(io, tmp.file, tree);
    try tmp.file.sync(io);
    try tmp.link(io);
}

pub fn installTreeCache(allocator: Allocator, io: Io, parent: Io.Dir, tree: *const xmss.SigningTree) !void {
    var store = try open(allocator, io, parent, &tree.public_key);
    defer store.close(allocator, io);
    try store.writeTree(io, tree);
    try store.sync(io);
}

pub fn openTree(self: *const Store, io: Io) !Io.File {
    return self.dir.openFile(io, "tree", .{ .follow_symlinks = false, .allow_directory = false });
}

pub fn close(self: *Store, allocator: Allocator, io: Io) void {
    self.usage.deinit(allocator);
    self.lock.close(io);
    self.dir.close(io);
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
    return (try self.usage.nextGap(leaves)).first;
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
    var store = try open(allocator, io, parent, key);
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
    // Only a missing directory permits a new history. A missing `state`
    // file in an existing directory could mean lost reservations.
    var store = acquire(io, parent, key) catch |err| switch (err) {
        error.FileNotFound => {
            var fresh = try createDirectory(io, parent, key);
            errdefer fresh.abortCreate(allocator, io, parent);
            try fresh.usage.merge(allocator, ranges);
            try fresh.commit(io);
            fresh.close(allocator, io);
            return;
        },
        else => return err,
    };
    defer store.close(allocator, io);
    try store.readHistory(allocator, io);
    try store.usage.merge(allocator, ranges);
    if (store.usage.ranges.items.len > LeafUsage.max_import_ranges) {
        // Only the tree records the key's first leaf. If the cache is
        // missing, `installTreeCache` checks the range limit.
        const file = store.openTree(io) catch |err| switch (err) {
            error.FileNotFound => null,
            else => return err,
        };
        if (file) |tree| {
            defer tree.close(io);
            const cache = try TreeCache.readHeader(io, tree);
            try store.usage.checkPrefix(cache.leaves.first);
        }
    }
    try store.commit(io);
}

// A commit can fail before or after the rename. On error, reload `state`
// before reserving more leaves.
fn commit(self: *Store, io: Io) !void {
    errdefer self.failed = true;
    try self.replaceHistory(io);
    try self.sync(io);
}

fn replaceHistory(self: *const Store, io: Io) !void {
    var tmp = try self.dir.createFileAtomic(io, "state", .{ .replace = true });
    defer tmp.deinit(io);

    try leaf_history.write(io, tmp.file, &self.key, self.usage.ranges.items);
    try tmp.file.sync(io);
    try tmp.replace(io);
}

fn sync(self: *const Store, io: Io) !void {
    try self.lock.sync(io);
    if (@import("builtin").os.tag == .macos) {
        // Darwin's fsync can leave writes in the drive cache.
        const file = try self.dir.openFile(io, "state", .{ .follow_symlinks = false });
        defer file.close(io);
        if (std.c.fcntl(file.handle, std.c.F.FULLFSYNC, @as(c_int, 0)) != 0) return error.FullSyncFailed;
    }
}

test {
    _ = @import("Store_test.zig");
}
