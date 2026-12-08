//! OS threads that validate attestation batches away from the JavaScript threads. The owner fills
//! a free slot and submits it; a worker validates it and calls `notify`; the owner collects and
//! releases it. Slots are reused, so a batch allocates nothing.

const std = @import("std");
const ForkSeq = @import("config").ForkSeq;
const attestation = @import("attestation.zig");

const WorkerPool = @This();

pub const max_slots = 16;
pub const max_workers = 16;
pub const batch_max = 64;

pub const Slot = struct {
    count: usize = 0,
    /// Borrowed from the owner, which keeps them alive until it collects the slot.
    messages: [batch_max][]const u8 = undefined,
    subnets: [batch_max]u8 = undefined,
    forks: [batch_max]ForkSeq = undefined,
    window: attestation.Window = undefined,
    results: [batch_max]attestation.MessageResult = undefined,
    batch: attestation.BatchResult = .{},
};

/// Runs on a worker thread.
pub const ValidateFn = *const fn (ctx: *anyopaque, slot: *Slot) void;
/// Runs on a worker thread when a slot completes and the owner has not been notified since it
/// last collected.
pub const NotifyFn = *const fn (ctx: *anyopaque) void;

allocator: std.mem.Allocator,
io: std.Io,
ctx: *anyopaque,
validate: ValidateFn,
notify: NotifyFn,
slots: [max_slots]Slot = @splat(.{}),
/// Owner only: bit i set when slot i is free.
free: u32 = (1 << max_slots) - 1,
submitted_buffer: [max_slots]u8 = undefined,
submitted: std.Io.Queue(u8) = undefined,
completed_mutex: std.Io.Mutex = .init,
completed: [max_slots]u8 = undefined,
completed_len: usize = 0,
notify_pending: std.atomic.Value(bool) = .init(false),
threads: [max_workers]std.Thread = undefined,
thread_count: usize = 0,

pub fn create(
    allocator: std.mem.Allocator,
    io: std.Io,
    workers: usize,
    ctx: *anyopaque,
    validate: ValidateFn,
    notify: NotifyFn,
) !*WorkerPool {
    if (workers == 0 or workers > max_workers) return error.InvalidWorkerCount;
    const self = try allocator.create(WorkerPool);
    errdefer allocator.destroy(self);
    self.* = .{ .allocator = allocator, .io = io, .ctx = ctx, .validate = validate, .notify = notify };
    self.submitted = .init(&self.submitted_buffer);
    errdefer self.stop();
    for (0..workers) |_| {
        self.threads[self.thread_count] = try std.Thread.spawn(.{}, run, .{self});
        self.thread_count += 1;
    }
    return self;
}

/// Owner only. Validates what was submitted, then stops the workers.
pub fn destroy(self: *WorkerPool) void {
    self.stop();
    self.allocator.destroy(self);
}

fn stop(self: *WorkerPool) void {
    self.submitted.close(self.io);
    for (self.threads[0..self.thread_count]) |thread| thread.join();
    self.thread_count = 0;
}

/// Owner only.
pub fn acquire(self: *WorkerPool) ?u8 {
    if (self.free == 0) return null;
    const index: u8 = @intCast(@ctz(self.free));
    self.free &= ~(@as(u32, 1) << @intCast(index));
    self.slots[index].count = 0;
    return index;
}

/// Owner only: returns a slot acquired but not submitted, or one collected.
pub fn release(self: *WorkerPool, index: u8) void {
    std.debug.assert(self.free & (@as(u32, 1) << @intCast(index)) == 0);
    self.free |= @as(u32, 1) << @intCast(index);
}

pub fn freeSlots(self: *const WorkerPool) usize {
    return @popCount(self.free);
}

/// Owner only. Never blocks: the queue holds every slot.
pub fn submit(self: *WorkerPool, index: u8) void {
    const sent = self.submitted.putUncancelable(self.io, &.{index}, 0) catch 0;
    std.debug.assert(sent == 1);
}

/// Owner only. Moves completed slot indices to `out` and returns how many.
pub fn collect(self: *WorkerPool, out: *[max_slots]u8) usize {
    // Cleared before taking the list, so a slot completed after this point notifies again.
    self.notify_pending.store(false, .seq_cst);
    self.completed_mutex.lockUncancelable(self.io);
    defer self.completed_mutex.unlock(self.io);
    const n = self.completed_len;
    @memcpy(out[0..n], self.completed[0..n]);
    self.completed_len = 0;
    return n;
}

fn run(self: *WorkerPool) void {
    while (true) {
        const index = self.submitted.getOneUncancelable(self.io) catch return;
        self.validate(self.ctx, &self.slots[index]);
        {
            self.completed_mutex.lockUncancelable(self.io);
            defer self.completed_mutex.unlock(self.io);
            self.completed[self.completed_len] = index;
            self.completed_len += 1;
        }
        if (!self.notify_pending.swap(true, .seq_cst)) self.notify(self.ctx);
    }
}

test {
    _ = @import("worker_pool_test.zig");
}
