const std = @import("std");
const testing = std.testing;

const bitmap = @import("bitmap.zig");
const Bitmap = bitmap.Bitmap;
const FiniteBitmap = bitmap.FiniteBitmap;

test "test_bitmap_operations" {
    const a = Bitmap.allBits(130);
    try testing.expectEqual(@as(u32, 130), a.popcount());
    try testing.expect(a.has(0));
    try testing.expect(a.has(64));
    try testing.expect(a.has(129));
    try testing.expect(!a.has(130));

    const b = Bitmap.singleton(64).bitOr(&Bitmap.singleton(300));
    try testing.expectEqual(@as(u32, 2), b.popcount());

    const diff = a.andNot(&b);
    try testing.expectEqual(@as(u32, 129), diff.popcount());
    try testing.expect(!diff.has(64));

    const every = Bitmap.every_index;
    try testing.expect(every.has(9999));
    const masked = every.bitAnd(&a);
    try testing.expect(masked.eql(&a));

    const not_b = b.not();
    try testing.expect(!not_b.has(64));
    try testing.expect(!not_b.has(300));
    try testing.expect(not_b.has(65));
    try testing.expect(a.bitAnd(&not_b).eql(&diff));

    var wire: [bitmap.max_have_bytes]u8 = undefined;
    const len = b.finite().?.encodeToSlice(&wire);
    const decoded = FiniteBitmap.fromWireBytes(wire[0..len]).?;
    try testing.expect(decoded.toBitmap().eql(&b));
}

test "all bits bounds and remainders" {
    try testing.expect(Bitmap.allBits(0).isEmpty());
    try testing.expectEqual(@as(u32, 64), Bitmap.allBits(64).popcount());
    try testing.expectEqual(@as(u32, 1024), Bitmap.allBits(1024).popcount());
    try testing.expectEqual(@as(u32, 1024), Bitmap.allBits(std.math.maxInt(u32)).popcount());
    try testing.expect(Bitmap.allBits(65).allBelow(65));
    try testing.expect(!Bitmap.allBits(65).allBelow(64));
    try testing.expect(!Bitmap.every_index.allBelow(std.math.maxInt(u32)));
}

test "set and clear in both representations" {
    var b = Bitmap.empty;
    b.set(1023);
    try testing.expect(b.has(1023));
    b.clear(1023);
    b.clear(5000);
    try testing.expect(b.isEmpty());
    try testing.expect(!b.has(5000));

    var inv = Bitmap.every_index;
    try testing.expect(!inv.isEmpty());
    try testing.expect(inv.isUnbounded());
    inv.clear(3);
    try testing.expect(!inv.has(3));
    try testing.expect(inv.has(4));
    inv.set(3);
    try testing.expect(inv.eql(&Bitmap.every_index));
    inv.clear(70000);
    try testing.expect(inv.has(70000));
}

test "first index" {
    try testing.expectEqual(@as(?u32, null), Bitmap.empty.firstIndex());
    try testing.expectEqual(@as(?u32, 200), Bitmap.fromIndices(&.{ 900, 200, 201 }).firstIndex());
    try testing.expectEqual(@as(?u32, 0), Bitmap.every_index.firstIndex());
    try testing.expectEqual(@as(?u32, 70), Bitmap.allBits(70).not().firstIndex());
    try testing.expectEqual(@as(?u32, 1024), Bitmap.allBits(1024).not().firstIndex());
}

test "iterator ascends over words" {
    const indices = [_]u32{ 0, 63, 64, 500, 1023 };
    const b = Bitmap.fromIndices(&indices);
    var it = b.iterator();
    for (indices) |expected| try testing.expectEqual(@as(?u32, expected), it.next());
    try testing.expectEqual(@as(?u32, null), it.next());
    try testing.expectEqual(@as(?u32, null), it.next());
}

test "wire length strips trailing zero bytes" {
    try testing.expectEqual(@as(usize, 0), Bitmap.empty.wireByteLen());
    try testing.expectEqual(@as(usize, 1), Bitmap.singleton(7).wireByteLen());
    try testing.expectEqual(@as(usize, 2), Bitmap.singleton(8).wireByteLen());
    try testing.expectEqual(@as(usize, 38), Bitmap.singleton(300).wireByteLen());
    try testing.expectEqual(@as(usize, 128), Bitmap.singleton(1023).wireByteLen());
    try testing.expectEqual(@as(usize, std.math.maxInt(usize)), Bitmap.every_index.wireByteLen());

    var wire: [bitmap.max_have_bytes]u8 = undefined;
    try testing.expectEqual(@as(usize, 38), Bitmap.singleton(300).finite().?.encodeToSlice(&wire));
    try testing.expectEqual(@as(u8, 1 << 4), wire[37]);
}

test "wire bytes longer than a bitmap are refused" {
    const too_long: [bitmap.max_have_bytes + 1]u8 = @splat(0);
    try testing.expectEqual(@as(?FiniteBitmap, null), FiniteBitmap.fromWireBytes(&too_long));
    const b = FiniteBitmap.fromWireBytes(&.{ 0x01, 0x00, 0x80 }).?;
    try testing.expect(b.toBitmap().eql(&Bitmap.fromIndices(&.{ 0, 23 })));
    try testing.expect(FiniteBitmap.fromWireBytes(&.{}).?.isEmpty());
}

test "a wire bitmap of every byte value is total" {
    const all_ones: [bitmap.max_have_bytes]u8 = @splat(0xff);
    const b = FiniteBitmap.fromWireBytes(&all_ones).?;
    try testing.expectEqual(@as(u32, 1024), b.popcount());
    try testing.expectEqual(@as(?u32, 0), b.firstIndex());
    try testing.expect(b.has(1023));
    try testing.expect(!b.has(1024));
    try testing.expect(b.allBelow(1024));
    try testing.expect(!b.allBelow(1023));
    var it = b.iterator();
    var count: u32 = 0;
    while (it.next()) |index| : (count += 1) try testing.expectEqual(count, index);
    try testing.expectEqual(@as(u32, 1024), count);
    try testing.expect(b.eql(&Bitmap.allBits(1024).finite().?));
    try testing.expectEqual(@as(?FiniteBitmap, null), Bitmap.every_index.finite());
}

test "set checked refuses an index past the cap" {
    var b = Bitmap.empty;
    try testing.expect(b.setChecked(1023));
    try testing.expect(!b.setChecked(1024));
    try testing.expect(!b.setChecked(std.math.maxInt(u32)));
    try testing.expectEqual(@as(u32, 1), b.popcount());
}

test "and or over every representation" {
    const a = Bitmap.fromIndices(&.{ 1, 2, 3 });
    const b = Bitmap.fromIndices(&.{ 3, 4 });
    const na = a.not();
    const nb = b.not();

    try testing.expect(a.bitAnd(&b).eql(&Bitmap.singleton(3)));
    try testing.expect(a.bitAnd(&nb).eql(&Bitmap.fromIndices(&.{ 1, 2 })));
    try testing.expect(na.bitAnd(&b).eql(&Bitmap.singleton(4)));
    try testing.expect(na.bitAnd(&nb).eql(&Bitmap.fromIndices(&.{ 1, 2, 3, 4 }).not()));

    try testing.expect(a.bitOr(&b).eql(&Bitmap.fromIndices(&.{ 1, 2, 3, 4 })));
    try testing.expect(a.bitOr(&nb).eql(&Bitmap.singleton(4).not()));
    try testing.expect(na.bitOr(&b).eql(&Bitmap.fromIndices(&.{ 1, 2 }).not()));
    try testing.expect(na.bitOr(&nb).eql(&Bitmap.singleton(3).not()));

    var acc = a;
    acc.bitOrAssign(&b);
    try testing.expect(acc.eql(&a.bitOr(&b)));
}

test "order compares the representation before the words" {
    const low = Bitmap.singleton(0);
    const high = Bitmap.singleton(64);
    try testing.expectEqual(std.math.Order.gt, low.order(&Bitmap.empty));
    try testing.expectEqual(std.math.Order.gt, low.order(&high));
    try testing.expectEqual(std.math.Order.lt, high.order(&Bitmap.every_index));
    try testing.expectEqual(std.math.Order.eq, high.order(&high));
}

test "format lists the stored words" {
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings(
        "Bitmap([1, 70])",
        try std.fmt.bufPrint(&buf, "{f}", .{Bitmap.fromIndices(&.{ 70, 1 })}),
    );
    try testing.expectEqualStrings(
        "Bitmap(~[5])",
        try std.fmt.bufPrint(&buf, "{f}", .{Bitmap.singleton(5).not()}),
    );
}
