//! Token-bucket rate limiter for outbound WHOAREYOU challenges.
//!
//! Unauthenticated packets from unknown senders trigger a WHOAREYOU reply and allocate a
//! challenge slot that gates handshake crypto. Established sessions, handshakes, and responses
//! to our own calls bypass this limiter because they are already bounded by session
//! verification, live challenges, and ActiveCalls.

const std = @import("std");
const AddressPrefix = @import("udp").AddressPrefix;
const types = @import("types.zig");

sources: std.array_hash_map.Auto(AddressPrefix, Bucket),
global: Bucket = .{},

const Quota = struct {
    interval_ms: u64,
    burst: u16,

    pub fn maximumDuring(self: Quota, duration_ms: u64) u64 {
        return self.burst +| @divCeil(duration_ms, self.interval_ms);
    }
};
pub const source_quota: Quota = .{ .interval_ms = 250, .burst = 4 };
pub const global_quota: Quota = .{ .interval_ms = 50, .burst = 20 };

/// Every live source has a charge within its bucket's maximum debt window.
pub const source_capacity: u32 = @intCast(global_quota.maximumDuring(source_quota.interval_ms * source_quota.burst));

const Bucket = struct {
    charged_until_ms: u64 = 0,

    fn next(self: Bucket, quota: Quota, cost: u16, now_ms: u64) ?u64 {
        const proposed = std.math.add(u64, @max(self.charged_until_ms, now_ms), quota.interval_ms * cost) catch return null;
        if (proposed > now_ms +| (quota.interval_ms * quota.burst)) return null;
        return proposed;
    }
};

const Admission = @This();

pub fn init(allocator: std.mem.Allocator) std.mem.Allocator.Error!Admission {
    var sources: std.array_hash_map.Auto(AddressPrefix, Bucket) = .empty;
    errdefer sources.deinit(allocator);
    try sources.ensureTotalCapacity(allocator, source_capacity);
    return .{ .sources = sources };
}

pub fn deinit(self: *Admission, allocator: std.mem.Allocator) void {
    self.sources.deinit(allocator);
    self.* = undefined;
}

pub fn allow(self: *Admission, address: *const types.Address, now_ms: u64) bool {
    const global_next = self.global.next(global_quota, 1, now_ms) orelse return false;
    const source = self.findSource(address, now_ms) orelse return false;
    const source_next = source.next(source_quota, 1, now_ms) orelse return false;
    source.charged_until_ms = source_next;
    self.global.charged_until_ms = global_next;
    return true;
}

fn findSource(self: *Admission, address: *const types.Address, now_ms: u64) ?*Bucket {
    const group = AddressPrefix.fromAddress(address);
    if (self.sources.getPtr(group)) |bucket| return bucket;
    if (self.sources.count() == source_capacity) {
        // Replacing only replenished entries prevents source churn from refunding credit.
        const reusable = for (self.sources.values(), 0..) |bucket, index| {
            if (bucket.charged_until_ms <= now_ms) break index;
        } else return null;
        self.sources.swapRemoveAt(reusable);
    }
    self.sources.putAssumeCapacityNoClobber(group, .{});
    return self.sources.getPtr(group).?;
}

comptime {
    std.debug.assert(source_quota.interval_ms * source_quota.burst == 1_000);
    std.debug.assert(global_quota.interval_ms * global_quota.burst == 1_000);
    std.debug.assert(@sizeOf(Bucket) <= 8);
    std.debug.assert(source_capacity <= 2_048);
}

test {
    _ = @import("admission_test.zig");
}
