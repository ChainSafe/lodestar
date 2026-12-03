const std = @import("std");
const seacast = @import("seacast");
const frame_pool = @import("frame_pool.zig");
const CountingAllocator = @import("../../counting_allocator.zig").CountingAllocator;

const testing = std.testing;
const FramePool = frame_pool.FramePool;
const Buffer = frame_pool.Buffer;
const payload = seacast.eth.payload;

const small: frame_pool.Config = .{ .frame_slots = 4, .large_slots = 2, .body_slots = 2, .body_bytes = 1000 };

test "the slab is one allocation of exactly the accounted bytes" {
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    var pool = try FramePool.init(counting.allocator(), small);
    const expected = 4 * 17_024 + 2 * 33_408 + 2 * 1024;
    try testing.expectEqual(@as(usize, expected), try small.slabBytes());
    try testing.expectEqual(@as(usize, expected), counting.bytes);
    try testing.expectEqual(@as(u32, 16_967), pool.capacity(.frame));
    try testing.expectEqual(payload.max_frame_bytes, pool.capacity(.large));
    try testing.expectEqual(@as(u32, 1000), pool.capacity(.body));
    try testing.expectEqual(@as(usize, 8), pool.slotTotal());

    var held: [4]Buffer = undefined;
    for (&held, 0..) |*buffer, i| {
        buffer.* = pool.acquire(.frame, 100 + i).?;
        @memset(pool.writable(buffer), @intCast(i));
    }
    try testing.expect(pool.acquire(.frame, 1) == null);
    const body = pool.acquire(.body, 1000).?;
    @memset(pool.writable(&body), 0xbb);
    for (&held, 0..) |*buffer, i| {
        try testing.expectEqual(100 + i, buffer.len());
        for (buffer.bytes()) |byte| try testing.expectEqual(@as(u8, @intCast(i)), byte);
    }
    try testing.expectEqual(expected, counting.bytes);
    try testing.expectEqual(frame_pool.Accounting{ .frames_free = 2, .frames_held = 4, .bodies_free = 1, .bodies_held = 1 }, pool.accounting());
    try testing.expectEqual(@as(usize, 3), pool.freeTotal());
    for (held) |buffer| pool.release(buffer);
    pool.release(body);
    try testing.expectEqual(frame_pool.Accounting{ .frames_free = 6, .bodies_free = 2 }, pool.accounting());
    pool.deinit(counting.allocator());
    try testing.expectEqual(@as(usize, 0), counting.bytes);
}

test "a frame takes a slot of the unit's class where it fits and one is free, else a large one" {
    var pool = try FramePool.init(testing.allocator, small);
    defer pool.deinit(testing.allocator);
    var held: [6]Buffer = undefined;
    for (held[0..4]) |*buffer| buffer.* = pool.acquireFrame(frame_pool.standard_frame_bytes).?;
    try testing.expectEqual(@as(u32, 0), pool.accounting().large_held);
    held[4] = pool.acquireFrame(frame_pool.standard_frame_bytes).?;
    try testing.expectEqual(@as(u32, 1), pool.accounting().large_held);
    held[5] = pool.acquireFrame(frame_pool.standard_frame_bytes + 1).?;
    try testing.expectEqual(@as(u32, 2), pool.accounting().large_held);
    try testing.expectEqual(frame_pool.standard_frame_bytes + 1, pool.writable(&held[5]).len);
    try testing.expect(pool.acquireFrame(1) == null and pool.acquireFrame(payload.max_frame_bytes) == null);
    pool.release(held[0]);
    try testing.expect(pool.acquireFrame(frame_pool.standard_frame_bytes + 1) == null);
    held[0] = pool.acquireFrame(0).?;
    try testing.expectEqual(@as(u32, 2), pool.accounting().large_held);
    try testing.expect(pool.acquireFrame(payload.max_frame_bytes + 1) == null);
    for (held) |buffer| pool.release(buffer);
    try testing.expectEqual(frame_pool.Accounting{ .frames_free = 6, .bodies_free = 2 }, pool.accounting());
}

test "a length over the slot, an exhausted class and invalid sizes are refused" {
    var pool = try FramePool.init(testing.allocator, small);
    defer pool.deinit(testing.allocator);
    try testing.expect(pool.acquire(.frame, frame_pool.standard_frame_bytes + 1) == null);
    try testing.expect(pool.acquire(.large, payload.max_frame_bytes + 1) == null);
    try testing.expect(pool.acquire(.body, 1001) == null);
    const whole = pool.acquire(.large, payload.max_frame_bytes).?;
    try testing.expectEqual(payload.max_frame_bytes, pool.writable(&whole).len);
    const empty = pool.acquire(.frame, 0).?;
    try testing.expectEqual(@as(usize, 0), empty.bytes().len);
    pool.release(whole);
    pool.release(empty);
    try testing.expectEqual(@as(u32, 4), pool.freeCount(.frame));

    for ([_]frame_pool.Config{
        .{ .frame_slots = 0, .large_slots = 1, .body_slots = 1, .body_bytes = 1 },
        .{ .frame_slots = 1, .large_slots = 0, .body_slots = 1, .body_bytes = 1 },
        .{ .frame_slots = 1, .large_slots = 1, .body_slots = 0, .body_bytes = 1 },
        .{ .frame_slots = 1, .large_slots = 1, .body_slots = 1, .body_bytes = 0 },
        .{ .frame_slots = std.math.maxInt(u32), .large_slots = 1, .body_slots = 1, .body_bytes = 1 },
        .{ .frame_slots = std.math.maxInt(u32) - 1, .large_slots = std.math.maxInt(u32) - 1, .body_slots = std.math.maxInt(u32) - 1, .body_bytes = std.math.maxInt(u32) },
    }) |config| try testing.expectError(error.InvalidLimits, FramePool.init(testing.failing_allocator, config));
    try testing.expectError(error.OutOfMemory, FramePool.init(testing.failing_allocator, small));
}

test "a released handle is stale and its slot's next handle differs by value" {
    var pool = try FramePool.init(testing.allocator, small);
    defer pool.deinit(testing.allocator);
    const first = pool.acquire(.frame, 8).?;
    try testing.expect(pool.isLive(&first));
    pool.release(first);
    try testing.expect(!pool.isLive(&first));
    const second = pool.acquire(.frame, 8).?;
    try testing.expectEqual(first.base, second.base);
    try testing.expect(!std.meta.eql(first, second));
    try testing.expect(pool.isLive(&second) and !pool.isLive(&first));
    var outside: [64]u8 align(64) = undefined;
    try testing.expect(!pool.isLive(&.{ .base = outside[16..].ptr, .length = 8, .generation = 1 }));
    pool.release(second);
}

test "a pinned slot outlives its release until the last unpin" {
    var pool = try FramePool.init(testing.allocator, small);
    defer pool.deinit(testing.allocator);
    const buffer = pool.acquire(.frame, 3).?;
    @memcpy(pool.writable(&buffer), "abc");
    pool.pin(&buffer);
    pool.pin(&buffer);
    try testing.expectEqual(@as(u32, 1), pool.accounting().pinned);
    pool.release(buffer);
    try testing.expectEqual(@as(u32, 3), pool.freeCount(.frame));
    try testing.expectEqual(@as(u32, 1), pool.accounting().released_pinned);
    try testing.expectEqualSlices(u8, "abc", buffer.bytes());
    pool.unpin(&buffer);
    try testing.expect(pool.isLive(&buffer));
    pool.unpin(&buffer);
    try testing.expect(!pool.isLive(&buffer));
    try testing.expectEqual(frame_pool.Accounting{ .frames_free = 6, .bodies_free = 2 }, pool.accounting());

    const kept = pool.acquire(.body, 1).?;
    pool.pin(&kept);
    pool.unpin(&kept);
    try testing.expect(pool.isLive(&kept));
    pool.release(kept);
}

test "random acquire, pin and release keep the accounting exact with no allocation" {
    var counting: CountingAllocator = .{ .backing = testing.allocator };
    var pool = try FramePool.init(counting.allocator(), .{ .frame_slots = 12, .large_slots = 4, .body_slots = 3, .body_bytes = 4096 });
    defer pool.deinit(counting.allocator());
    const allocated = counting.bytes;
    counting.byte_limit = allocated;
    var prng = std.Random.DefaultPrng.init(42);
    const random = prng.random();
    const Held = struct { buffer: Buffer, pins: u8, class: frame_pool.Class, fill: u8 };
    var held: [19]Held = undefined;
    var count: usize = 0;
    for (0..20_000) |step| {
        const choice = random.uintLessThan(u8, 4);
        if (choice == 0 or count == 0) {
            const class: frame_pool.Class = switch (random.uintLessThan(u8, 6)) {
                0 => .body,
                1 => .large,
                else => .frame,
            };
            const length = random.uintLessThan(usize, pool.capacity(class) + 1);
            if (pool.acquire(class, length)) |buffer| {
                const fill: u8 = @truncate(step);
                @memset(pool.writable(&buffer), fill);
                held[count] = .{ .buffer = buffer, .pins = 0, .class = class, .fill = fill };
                count += 1;
            } else try testing.expectEqual(@as(u32, 0), pool.freeCount(class));
            continue;
        }
        const at = random.uintLessThan(usize, count);
        const entry = &held[at];
        const bytes = entry.buffer.bytes();
        if (bytes.len > 0) try testing.expect(bytes[0] == entry.fill and bytes[bytes.len - 1] == entry.fill);
        if (choice == 1 and entry.pins < 3) {
            pool.pin(&entry.buffer);
            entry.pins += 1;
        } else if (choice == 2 and entry.pins > 0) {
            pool.unpin(&entry.buffer);
            entry.pins -= 1;
        } else if (entry.pins == 0) {
            pool.release(entry.buffer);
            try testing.expect(!pool.isLive(&entry.buffer));
            held[at] = held[count - 1];
            count -= 1;
        }
        if (step % 257 == 0) {
            const accounting = pool.accounting();
            try testing.expectEqual(count, accounting.held());
            try testing.expectEqual(@as(u32, 19), accounting.held() + accounting.frames_free + accounting.bodies_free);
        }
    }
    for (held[0..count]) |*entry| {
        for (0..entry.pins) |_| pool.unpin(&entry.buffer);
        pool.release(entry.buffer);
    }
    try testing.expectEqual(frame_pool.Accounting{ .frames_free = 16, .bodies_free = 3 }, pool.accounting());
    try testing.expectEqual(allocated, counting.bytes);
}
