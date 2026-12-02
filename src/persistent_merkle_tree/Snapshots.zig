//! Single-writer, multi-reader publication of tree roots, each with an optional attachment such
//! as the caches readers need alongside the tree.
//!
//! Pool ref counts are not atomic, so one writer thread owns every change to the pool. The writer
//! publishes a root once it is fully hashed. Reader threads pin the current root and walk it with
//! `Id.getNodeShared` and `Id.getRootShared` while the writer keeps changing the pool. A published
//! tree never changes: the writer builds new nodes for every update and edits a node in place
//! only at ref count zero, and the pin keeps every node reachable from the root alive.
//!
//! Replaced roots are reclaimed by epoch. A reader announces the epoch it pinned in. The writer
//! unrefs a replaced root once every active reader announced an epoch at or after the one that
//! replaced it, because such a reader loaded the current root only after the replacement.

const std = @import("std");
const assert = std.debug.assert;

const Node = @import("Node.zig");
const Id = Node.Id;
const Pool = Node.Pool;

pub const max_readers = 64;
pub const max_retired = 64;

pub const Error = Node.Error || error{
    /// Every retired slot holds a root a reader may still use. Retry after readers release.
    RetiredFull,
};

/// Releases an attachment once no reader can hold it. Runs on the writer thread.
pub const ReleaseFn = *const fn (attachment: *anyopaque) void;

/// What a reader pins: a root and the attachment published with it.
pub const Pinned = struct {
    root: Id,
    attachment: ?*anyopaque,
};

const none: u32 = std.math.maxInt(u32);
/// `publishWith` refuses at `max_retired` retired entries, so at most that many plus the current
/// one are in use.
const max_entries = max_retired + 1;

const ReaderSlot = struct {
    /// Epoch at which the reader pinned, or 0 when the slot is idle.
    epoch: std.atomic.Value(u64) align(std.atomic.cache_line) = .init(0),
};

const Retired = struct {
    entry: u32,
    /// First epoch whose readers cannot load `entry`.
    epoch: u64,
};

pool: *Pool,
release_attachment: ?ReleaseFn,
/// Index into `entries` of the entry readers acquire.
current: std.atomic.Value(u32) = .init(none),
/// Starts at 1 so that 0 marks an idle reader slot.
epoch: std.atomic.Value(u64) = .init(1),
readers: [max_readers]ReaderSlot = @splat(.{}),
/// Written by the writer only while no reader can reach the entry.
entries: [max_entries]Pinned = undefined,
entry_used: [max_entries]bool = @splat(false),
retired: [max_retired]Retired = undefined,
retired_len: u32 = 0,

const Snapshots = @This();

pub fn init(pool: *Pool) Snapshots {
    return .{ .pool = pool, .release_attachment = null };
}

/// Like `init`, for publishing attachments with `publishWith`.
pub fn initWithAttachments(pool: *Pool, release_attachment: ReleaseFn) Snapshots {
    return .{ .pool = pool, .release_attachment = release_attachment };
}

/// Writer thread only. Every reader must have released.
pub fn deinit(self: *Snapshots) void {
    for (&self.readers) |*slot| assert(slot.epoch.load(.acquire) == 0);
    for (self.retired[0..self.retired_len]) |retired| self.freeEntry(retired.entry);
    const current = self.current.load(.monotonic);
    if (current != none) self.freeEntry(current);
    self.* = undefined;
}

/// Writer thread only. Hashes `root`, pins it and makes it the root readers acquire. On error
/// `root` is not published, though retired entries may have been reclaimed.
pub fn publish(self: *Snapshots, root: Id) Error!void {
    return self.publishWith(root, null);
}

/// `publish` with an attachment readers get together with `root`. The attachment must not change
/// after this call; it is released through `release_attachment` once no reader can hold it. On
/// error the caller keeps the attachment.
pub fn publishWith(self: *Snapshots, root: Id, attachment: ?*anyopaque) Error!void {
    assert(attachment == null or self.release_attachment != null);
    _ = root.getRoot(self.pool);

    self.reclaim();
    if (self.retired_len == max_retired) return error.RetiredFull;
    const entry = self.freeEntryIndex();
    try self.pool.ref(root);
    self.entries[entry] = .{ .root = root, .attachment = attachment };
    self.entry_used[entry] = true;

    // seq_cst pairs with the slot store and `current` load in `acquireWith`: either the reader's
    // slot store is visible to the next `reclaim`, or the reader's `current` load sees this swap.
    const previous = self.current.swap(entry, .seq_cst);
    if (previous == none) return;

    const retired_epoch = self.epoch.fetchAdd(1, .seq_cst) + 1;
    self.retired[self.retired_len] = .{ .entry = previous, .epoch = retired_epoch };
    self.retired_len += 1;
}

/// Writer thread only. Releases every retired entry that no active reader can hold.
pub fn reclaim(self: *Snapshots) void {
    const oldest = self.oldestReaderEpoch();
    var i: u32 = 0;
    while (i < self.retired_len) {
        const retired = self.retired[i];
        if (retired.epoch <= oldest) {
            self.freeEntry(retired.entry);
            self.retired_len -= 1;
            self.retired[i] = self.retired[self.retired_len];
        } else {
            i += 1;
        }
    }
}

/// Reader thread `reader` only. Pins and returns the current root, which stays valid until
/// `release(reader)`. A slot belongs to one thread and pins one root at a time. The writer must
/// have published at least once.
pub fn acquire(self: *Snapshots, reader: u32) Id {
    return self.acquireWith(reader).root;
}

/// `acquire` that also returns the attachment published with the root.
pub fn acquireWith(self: *Snapshots, reader: u32) Pinned {
    assert(reader < max_readers);
    const slot = &self.readers[reader].epoch;
    assert(slot.load(.monotonic) == 0);

    slot.store(self.epoch.load(.seq_cst), .seq_cst);
    const entry = self.current.load(.seq_cst);
    assert(entry != none);
    return self.entries[entry];
}

/// Reader thread `reader` only. Ends the pin taken by `acquire`. Reads of the pinned tree must
/// finish before this call.
pub fn release(self: *Snapshots, reader: u32) void {
    assert(reader < max_readers);
    const slot = &self.readers[reader].epoch;
    assert(slot.load(.monotonic) != 0);
    slot.store(0, .release);
}

fn freeEntryIndex(self: *const Snapshots) u32 {
    assert(self.retired_len < max_retired);
    for (self.entry_used, 0..) |used, i| {
        if (!used) return @intCast(i);
    }
    unreachable;
}

fn freeEntry(self: *Snapshots, entry: u32) void {
    assert(self.entry_used[entry]);
    const pinned = self.entries[entry];
    self.pool.unref(pinned.root);
    if (pinned.attachment) |attachment| self.release_attachment.?(attachment);
    self.entry_used[entry] = false;
}

fn oldestReaderEpoch(self: *const Snapshots) u64 {
    var oldest: u64 = std.math.maxInt(u64);
    for (&self.readers) |*slot| {
        const epoch = slot.epoch.load(.seq_cst);
        if (epoch != 0) oldest = @min(oldest, epoch);
    }
    return oldest;
}

test {
    _ = @import("snapshots_test.zig");
}
