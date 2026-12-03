//! Tests for `e2s.zig`.

const std = @import("std");
const e2s_mod = @import("e2s.zig");
const EntryType = e2s_mod.EntryType;
const SlotIndex = e2s_mod.SlotIndex;
const version_record_bytes = e2s_mod.version_record_bytes;

test "EntryType encoding, decoding, and validation" {
    const known_cases = [_]struct { raw: u16, expected: EntryType }{
        .{ .raw = 0, .expected = .Empty },
        .{ .raw = 1, .expected = .CompressedSignedBeaconBlock },
        .{ .raw = 2, .expected = .CompressedBeaconState },
        .{ .raw = 0x3265, .expected = .Version },
        .{ .raw = 0x3269, .expected = .SlotIndex },
    };
    for (known_cases) |tc| {
        try std.testing.expectEqual(tc.expected, try EntryType.fromU16(tc.raw));
        try std.testing.expectEqual(tc.raw, tc.expected.toU16());
    }

    for ([_]u16{ 0xFFFF, 3, 42 }) |unknown| {
        try std.testing.expectError(error.UnknownEntryType, EntryType.fromU16(unknown));
    }

    inline for (@typeInfo(EntryType).@"enum".field_names) |field| {
        const entry = @field(EntryType, field);
        try std.testing.expectEqual(entry, try EntryType.fromU16(entry.toU16()));
    }
}

test "SlotIndex.serialize and version_record_bytes" {
    const allocator = std.testing.allocator;
    const offsets = try allocator.alloc(i64, 2);
    defer allocator.free(offsets);
    offsets[0] = 100;
    offsets[1] = 200;

    const index = SlotIndex{
        .start_slot = 8192,
        .offsets = offsets,
        .record_start = 0,
    };

    const serialized = try index.serialize(allocator);
    defer allocator.free(serialized);

    try std.testing.expectEqual(@as(usize, 32), serialized.len);
    try std.testing.expectEqual(@as(u64, 8192), std.mem.readInt(u64, serialized[0..8], .little));
    try std.testing.expectEqual(@as(i64, 100), std.mem.readInt(i64, serialized[8..16], .little));
    try std.testing.expectEqual(@as(i64, 200), std.mem.readInt(i64, serialized[16..24], .little));
    try std.testing.expectEqual(@as(u64, 2), std.mem.readInt(u64, serialized[24..32], .little));

    try std.testing.expectEqual(@as(u8, 0x65), version_record_bytes[0]);
    try std.testing.expectEqual(@as(u8, 0x32), version_record_bytes[1]);
    for (version_record_bytes[2..]) |b| {
        try std.testing.expectEqual(@as(u8, 0), b);
    }
}
