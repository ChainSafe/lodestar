const std = @import("std");
const testing = std.testing;
const io = testing.io;
const allocator = testing.allocator;
const xmss = @import("lean_xmss");
const history = @import("leaf_history.zig");
const key: xmss.PublicKey = .{ .root = @splat(2), .parameter = @splat(7) };

test "the record binds the leaf ranges to their public key" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "state", .{ .read = true });
    defer file.close(io);
    try history.write(io, file, &key, &.{.{ .first = 0, .last = 1023 }});
    const other: xmss.PublicKey = .{ .root = key.root, .parameter = @splat(6) };
    try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &other));

    var record: [96]u8 = undefined;
    try testing.expectEqual(record.len, try file.readPositionalAll(io, &record, 0));
    try testing.expectEqualSlices(u8, "LXMSS\x00\x00\x02", record[0..8]);
    try testing.expectEqualSlices(u8, &(key.root ++ key.parameter), record[8..48]);
    try testing.expectEqual(1, std.mem.readInt(u64, record[48..56], .little));
    try testing.expectEqual(0, std.mem.readInt(u32, record[56..60], .little));
    try testing.expectEqual(1023, std.mem.readInt(u32, record[60..64], .little));
    var checksum: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(record[0..64], &checksum, .{});
    try testing.expectEqualSlices(u8, &checksum, record[64..96]);

    for ([_]usize{ 0, 8, 47, 48, 55, 56, 63, 64, 95 }) |i| {
        errdefer std.debug.print("state byte {d}\n", .{i});
        try file.writePositionalAll(io, &.{record[i] ^ 1}, i);
        try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &key));
        try file.writePositionalAll(io, record[i..][0..1], i);
    }
    for ([_]usize{ 97, 95, 88, 0 }) |n| {
        errdefer std.debug.print("state length {d}\n", .{n});
        try file.setLength(io, n);
        try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &key));
    }
}

test "a checksummed version 1 counter is not a leaf history" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "state", .{ .read = true });
    defer file.close(io);
    var record: [88]u8 = undefined;
    record[0..8].* = "LXMSS\x00\x00\x01".*;
    record[8..48].* = key.root ++ key.parameter;
    for ([_]u64{ 0, 1024, 1 << 32 }) |next| {
        errdefer std.debug.print("version 1 counter {d}\n", .{next});
        std.mem.writeInt(u64, record[48..56], next, .little);
        std.crypto.hash.sha2.Sha256.hash(record[0..56], record[56..88], .{});
        try file.writePositionalAll(io, &record, 0);
        try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &key));
    }
}

test "the checksum covers the entire state across buffer boundaries" {
    var ranges: [513]xmss.LeafRange = undefined;
    for (&ranges, 0..) |*r, i| {
        const index: u32 = @intCast(2 * i);
        r.* = .{ .first = index, .last = index };
    }
    for ([_]usize{ 501, 502, 505, 506, 513 }) |count| {
        errdefer std.debug.print("state with {d} ranges\n", .{count});
        var tmp = testing.tmpDir(.{});
        defer tmp.cleanup();
        const file = try tmp.dir.createFile(io, "state", .{ .read = true });
        defer file.close(io);
        try history.write(io, file, &key, ranges[0..count]);
        var usage = try history.read(allocator, io, file, &key);
        defer usage.deinit(allocator);
        try testing.expectEqualSlices(xmss.LeafRange, ranges[0..count], usage.ranges.items);
        try file.writePositionalAll(io, &.{1}, 56 + count * 8 - 1);
        try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &key));
    }
}

test "even with a matching checksum the stored ranges must be canonical" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const file = try tmp.dir.createFile(io, "state", .{ .read = true });
    defer file.close(io);
    var bytes: [104]u8 = undefined;
    bytes[0..8].* = "LXMSS\x00\x00\x02".*;
    bytes[8..48].* = key.root ++ key.parameter;
    std.mem.writeInt(u64, bytes[48..56], 2, .little);
    std.mem.writeInt(u32, bytes[56..60], 7, .little);
    std.mem.writeInt(u32, bytes[60..64], 11, .little);
    for ([_]xmss.LeafRange{
        .{ .first = 20, .last = 19 },
        .{ .first = 1, .last = 5 },
        .{ .first = 11, .last = 18 },
        .{ .first = 12, .last = 18 },
    }) |range| {
        errdefer std.debug.print("second range [{d}, {d}]\n", .{ range.first, range.last });
        std.mem.writeInt(u32, bytes[64..68], range.first, .little);
        std.mem.writeInt(u32, bytes[68..72], range.last, .little);
        std.crypto.hash.sha2.Sha256.hash(bytes[0..72], bytes[72..104], .{});
        try file.writePositionalAll(io, &bytes, 0);
        try testing.expectError(error.InvalidSignerState, history.read(allocator, io, file, &key));
    }

    // A single unused leaf between ranges is sufficient.
    std.mem.writeInt(u32, bytes[64..68], 13, .little);
    std.mem.writeInt(u32, bytes[68..72], 18, .little);
    std.crypto.hash.sha2.Sha256.hash(bytes[0..72], bytes[72..104], .{});
    try file.writePositionalAll(io, &bytes, 0);
    var usage = try history.read(allocator, io, file, &key);
    defer usage.deinit(allocator);
    try testing.expectEqualSlices(xmss.LeafRange, &.{
        .{ .first = 7, .last = 11 },
        .{ .first = 13, .last = 18 },
    }, usage.ranges.items);
}
