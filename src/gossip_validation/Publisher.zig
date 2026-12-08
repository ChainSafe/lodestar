const std = @import("std");

/// Publishes immutable snapshots from one owning thread to any number of workers.
///
/// The owner publishes a new `*T` and the previous one is retired; workers `acquire` whatever is
/// current and `release` it when done. Retired snapshots are freed only by the owner, in
/// `reclaim`, once no worker holds them, so `T.deinit` always runs on the owning thread and may
/// release resources that are not thread safe. A worker that holds a snapshot for long only
/// delays its reclaim; it never blocks the owner.
///
/// `T.deinit(*T)` frees the value itself.
pub fn Publisher(comptime T: type) type {
    return struct {
        const Self = @This();

        pub const Entry = struct {
            value: *T,
            holders: std.atomic.Value(u32) = .init(0),
        };

        allocator: std.mem.Allocator,
        mutex: std.Io.Mutex = .init,
        current: ?*Entry = null,
        /// Replaced entries that a worker may still hold. Owner only.
        retired: std.ArrayList(*Entry) = .empty,

        pub fn init(allocator: std.mem.Allocator) Self {
            return .{ .allocator = allocator };
        }

        /// Owner only, after every worker released. Frees the current and all retired values.
        pub fn deinit(self: *Self) void {
            if (self.current) |entry| {
                std.debug.assert(entry.holders.load(.acquire) == 0);
                entry.value.deinit();
                self.allocator.destroy(entry);
            }
            self.reclaim();
            std.debug.assert(self.retired.items.len == 0);
            self.retired.deinit(self.allocator);
            self.* = undefined;
        }

        /// Owner only. Takes ownership of `value` on success; on error nothing changes.
        pub fn publish(self: *Self, io: std.Io, value: *T) !void {
            try self.retired.ensureUnusedCapacity(self.allocator, 1);

            const entry = try self.allocator.create(Entry);
            entry.* = .{ .value = value };

            self.mutex.lockUncancelable(io);
            const replaced = self.current;
            self.current = entry;
            self.mutex.unlock(io);

            if (replaced) |old| self.retired.appendAssumeCapacity(old);
            self.reclaim();
        }

        /// Owner only. Retires the current value, so `acquire` returns null until the next publish.
        pub fn clear(self: *Self, io: std.Io) !void {
            try self.retired.ensureUnusedCapacity(self.allocator, 1);

            self.mutex.lockUncancelable(io);
            const replaced = self.current;
            self.current = null;
            self.mutex.unlock(io);

            if (replaced) |old| self.retired.appendAssumeCapacity(old);
            self.reclaim();
        }

        /// Any thread. The entry and its value stay valid until `release`.
        pub fn acquire(self: *Self, io: std.Io) ?*Entry {
            self.mutex.lockUncancelable(io);
            defer self.mutex.unlock(io);
            const entry = self.current orelse return null;
            _ = entry.holders.fetchAdd(1, .monotonic);
            return entry;
        }

        pub fn release(entry: *Entry) void {
            const previous = entry.holders.fetchSub(1, .release);
            std.debug.assert(previous > 0);
        }

        /// Owner only. Frees retired entries no worker holds. A retired entry can no longer be
        /// acquired, since `acquire` reads `current` under the same mutex `publish` replaced it
        /// under, so zero holders is final.
        pub fn reclaim(self: *Self) void {
            var i: usize = 0;
            while (i < self.retired.items.len) {
                const entry = self.retired.items[i];
                if (entry.holders.load(.acquire) != 0) {
                    i += 1;
                    continue;
                }
                _ = self.retired.swapRemove(i);
                entry.value.deinit();
                self.allocator.destroy(entry);
            }
        }
    };
}

test {
    _ = @import("publisher_test.zig");
}
