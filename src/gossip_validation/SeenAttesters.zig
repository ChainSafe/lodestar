//! Validators with a valid gossip attestation per target epoch, for a window of epochs.
//! Validation threads check and mark concurrently: of two threads marking one validator, exactly
//! one sees itself first. The owner moves the window as the clock advances.

const std = @import("std");

const SeenAttesters = @This();

/// Epochs tracked at once: the current one, two before it and two after. With the gossip clock
/// disparity an attestation may target the epoch two before the current one, or the next one;
/// the second epoch ahead covers a drain that runs before the clock's epoch event moves the
/// window. Moving it reuses the entry of the epoch three before, which no validation in flight
/// can mark.
pub const window = 5;
const untracked = std.math.maxInt(u64);

allocator: std.mem.Allocator,
/// Validator indices tracked; an index at or beyond it is left to the caller.
capacity: u64,
slots: [window]Slot,

const Slot = struct {
    epoch: std.atomic.Value(u64) = .init(untracked),
    words: []std.atomic.Value(u64),
};

pub fn init(allocator: std.mem.Allocator, capacity: u64) !SeenAttesters {
    const word_count: usize = @intCast(std.math.divCeil(u64, capacity, 64) catch unreachable);
    var slots: [window]Slot = undefined;
    var initialized: usize = 0;
    errdefer for (slots[0..initialized]) |slot| allocator.free(slot.words);
    for (&slots) |*slot| {
        const words = try allocator.alloc(std.atomic.Value(u64), word_count);
        @memset(words, .init(0));
        slot.* = .{ .words = words };
        initialized += 1;
    }
    return .{ .allocator = allocator, .capacity = capacity, .slots = slots };
}

pub fn deinit(self: *SeenAttesters) void {
    for (self.slots) |slot| self.allocator.free(slot.words);
    self.* = undefined;
}

/// Owner only. Tracks `current_epoch - 2` through `current_epoch + 2`, clearing slots that held
/// an older epoch.
pub fn advance(self: *SeenAttesters, current_epoch: u64) void {
    const first = current_epoch -| 2;
    for (first..first + window) |epoch| {
        const slot = &self.slots[@intCast(epoch % window)];
        if (slot.epoch.load(.acquire) == epoch) continue;
        slot.epoch.store(untracked, .release);
        for (slot.words) |*w| w.store(0, .monotonic);
        slot.epoch.store(epoch, .release);
    }
}

fn locate(self: *const SeenAttesters, epoch: u64, index: u64) ?struct { *std.atomic.Value(u64), u64 } {
    if (index >= self.capacity) return null;
    const slot = &self.slots[@intCast(epoch % window)];
    if (slot.epoch.load(.acquire) != epoch) return null;
    return .{ &slot.words[@intCast(index / 64)], @as(u64, 1) << @intCast(index % 64) };
}

/// Null when the epoch is outside the window or the index beyond capacity.
pub fn isKnown(self: *const SeenAttesters, epoch: u64, index: u64) ?bool {
    const w, const mask = self.locate(epoch, index) orelse return null;
    return w.load(.monotonic) & mask != 0;
}

/// Marks the validator and returns whether this call was the first to. Null when the epoch is
/// outside the window or the index beyond capacity.
pub fn markFirst(self: *SeenAttesters, epoch: u64, index: u64) ?bool {
    const w, const mask = self.locate(epoch, index) orelse return null;
    return w.fetchOr(mask, .monotonic) & mask == 0;
}

test {
    _ = @import("seen_attesters_test.zig");
}
