//! Shufflings of the states the thread owning fork choice computes, keyed by epoch and decision
//! root, so votes for blocks off the head's chain find theirs. Holds a reference to each shared
//! shuffling instead of a copy. Owner thread only; a published snapshot takes its own references.

const std = @import("std");
const state_transition = @import("state_transition");
const EpochShufflingRc = state_transition.EpochShufflingRc;

const ShufflingCache = @This();

/// Gossip votes target the previous or current epoch, so this leaves room for several forks per
/// epoch around the head's. Each entry can keep a shuffling of a few MB on mainnet alive after
/// its state is gone.
pub const capacity = 16;

pub const Entry = struct {
    epoch: u64,
    decision_root: [32]u8,
    rc: *EpochShufflingRc,
};

/// In insertion order.
entries: [capacity]Entry = undefined,
len: usize = 0,
/// Epochs below this were pruned and are not added again.
min_epoch: u64 = 0,

pub fn deinit(self: *ShufflingCache) void {
    for (self.entries[0..self.len]) |entry| entry.rc.unref();
    self.* = undefined;
}

pub fn items(self: *const ShufflingCache) []const Entry {
    return self.entries[0..self.len];
}

/// References `rc` under `(epoch, decision_root)` unless that key is cached or its epoch was
/// pruned. A full cache drops the oldest shuffling of its lowest epoch, or keeps its entries when
/// `epoch` is below all of them. Returns whether it added `rc`.
pub fn add(self: *ShufflingCache, epoch: u64, decision_root: [32]u8, rc: *EpochShufflingRc) bool {
    if (epoch < self.min_epoch or self.contains(epoch, &decision_root)) return false;
    if (self.len == capacity) {
        var victim: usize = 0;
        for (self.entries[1..self.len], 1..) |entry, i| {
            if (entry.epoch < self.entries[victim].epoch) victim = i;
        }
        if (epoch < self.entries[victim].epoch) return false;
        self.removeAt(victim);
    }
    std.debug.assert(self.len < capacity);
    self.entries[self.len] = .{ .epoch = epoch, .decision_root = decision_root, .rc = rc.ref() };
    self.len += 1;
    return true;
}

pub fn contains(self: *const ShufflingCache, epoch: u64, decision_root: *const [32]u8) bool {
    for (self.items()) |entry| {
        if (entry.epoch == epoch and std.mem.eql(u8, &entry.decision_root, decision_root)) return true;
    }
    return false;
}

/// Drops the shufflings of epochs before `min_epoch` and refuses them from now on.
pub fn prune(self: *ShufflingCache, min_epoch: u64) void {
    self.min_epoch = @max(self.min_epoch, min_epoch);
    var i: usize = 0;
    while (i < self.len) {
        if (self.entries[i].epoch < self.min_epoch) {
            self.removeAt(i);
        } else {
            i += 1;
        }
    }
}

fn removeAt(self: *ShufflingCache, index: usize) void {
    std.debug.assert(index < self.len);
    self.entries[index].rc.unref();
    std.mem.copyForwards(Entry, self.entries[index .. self.len - 1], self.entries[index + 1 .. self.len]);
    self.len -= 1;
}

test {
    _ = @import("shuffling_cache_test.zig");
}
