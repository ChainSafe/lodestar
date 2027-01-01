const std = @import("std");
const testing = std.testing;
const io = testing.io;
const Checkpoint = @import("Checkpoint.zig");
const Hash = @import("params.zig").Hash;
const Record = [Checkpoint.roots_per_record]Hash;

test "a competing open leaves the locked checkpoint intact" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cp = try Checkpoint.open(io, tmp.dir, @splat(1), 20);
    defer cp.close(io);
    const roots: Record = @splat(@splat(3));
    try cp.write(io, 0, &roots);
    try testing.expectError(error.CheckpointInUse, Checkpoint.open(io, tmp.dir, @splat(1), 20));
    var restored: Record = undefined;
    try testing.expect(try cp.read(io, 0, &restored));
    try testing.expectEqualSlices(Hash, &roots, &restored);
}

test "an interrupted header write can resume only with a matching prefix" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    {
        const cp = try Checkpoint.open(io, tmp.dir, @splat(1), 20);
        defer cp.close(io);
        try cp.file.setLength(io, cp.header.len - 1);
    }
    try testing.expectError(error.InvalidCheckpoint, Checkpoint.open(io, tmp.dir, @splat(2), 20));
    const resumed = try Checkpoint.open(io, tmp.dir, @splat(1), 20);
    defer resumed.close(io);
    try testing.expectEqual(resumed.header.len, try resumed.file.length(io));
}

test "a corrupt record leaves later records usable and a torn checksum is a miss" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const cp = try Checkpoint.open(io, tmp.dir, @splat(1), 21);
    defer cp.close(io);
    const first: Record = @splat(@splat(1));
    const second: Record = @splat(@splat(2));
    try cp.write(io, 0, &first);
    try cp.write(io, 1, &second);
    try cp.file.writePositionalAll(io, &.{0}, cp.header.len);

    var restored: Record = undefined;
    try testing.expect(!try cp.read(io, 0, &restored));
    try testing.expect(try cp.read(io, 1, &restored));
    try testing.expectEqualSlices(Hash, &second, &restored);
    try cp.write(io, 0, &first);
    try cp.file.setLength(io, try cp.file.length(io) - 1);
    try testing.expect(!try cp.read(io, 1, &restored));
    try testing.expect(try cp.read(io, 0, &restored));
    try testing.expectEqualSlices(Hash, &first, &restored);
}

test "a valid record copied from another position or key is a miss" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var other = testing.tmpDir(.{});
    defer other.cleanup();
    const cp = try Checkpoint.open(io, tmp.dir, @splat(1), 21);
    defer cp.close(io);
    const dest = try Checkpoint.open(io, other.dir, @splat(2), 21);
    defer dest.close(io);
    try cp.write(io, 0, &@as(Record, @splat(@splat(3))));
    const end = try cp.file.length(io);
    const record = try testing.allocator.alloc(u8, @intCast(end - cp.header.len));
    defer testing.allocator.free(record);
    try testing.expectEqual(record.len, try cp.file.readPositionalAll(io, record, cp.header.len));
    try cp.file.writePositionalAll(io, record, end);
    try dest.file.writePositionalAll(io, record, dest.header.len);
    var restored: Record = undefined;
    try testing.expect(!try cp.read(io, 1, &restored));
    try testing.expect(!try dest.read(io, 0, &restored));
}
