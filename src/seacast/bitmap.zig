const std = @import("std");
const assert = std.debug.assert;

pub const max_chunks: usize = 256;
pub const bitmap_words: usize = 16;
pub const max_bitmap_bits: usize = bitmap_words * 64;
pub const max_have_bytes: usize = bitmap_words * 8;

/// A chunk index bitmap. `inverted == false`: `words` holds the set bits.
/// `inverted == true`: `words` holds the cleared bits and every index at or
/// past `max_bitmap_bits` is set (`EVERY_INDEX` in seacast.md).
pub const Bitmap = struct {
    inverted: bool = false,
    words: [bitmap_words]u64 = @splat(0),

    pub const empty: Bitmap = .{};
    pub const every_index: Bitmap = .{ .inverted = true };

    pub fn fromRaw(inverted: bool, words: [bitmap_words]u64) Bitmap {
        return .{ .inverted = inverted, .words = words };
    }

    pub fn allBits(n: u32) Bitmap {
        const bits = @min(@as(usize, n), max_bitmap_bits);
        var b: Bitmap = .{};
        const full_words = bits / 64;
        const rem_bits = bits % 64;
        for (b.words[0..full_words]) |*w| w.* = std.math.maxInt(u64);
        if (rem_bits > 0 and full_words < bitmap_words) {
            b.words[full_words] = (@as(u64, 1) << @intCast(rem_bits)) - 1;
        }
        return b;
    }

    /// `index` must be below `max_bitmap_bits`.
    pub fn singleton(index: u32) Bitmap {
        var b: Bitmap = .{};
        b.set(index);
        return b;
    }

    /// Every index must be below `max_bitmap_bits`.
    pub fn fromIndices(indices: []const u32) Bitmap {
        var b: Bitmap = .{};
        for (indices) |index| b.set(index);
        return b;
    }

    pub fn isUnbounded(self: *const Bitmap) bool {
        return self.inverted;
    }

    pub fn isEmpty(self: *const Bitmap) bool {
        if (self.inverted) return false;
        for (self.words) |w| {
            if (w != 0) return false;
        }
        return true;
    }

    pub fn has(self: *const Bitmap, index: u32) bool {
        const word_idx = @as(usize, index) / 64;
        const bit_idx: u6 = @intCast(index % 64);
        const in_words = word_idx < bitmap_words and
            (self.words[word_idx] & (@as(u64, 1) << bit_idx)) != 0;
        return if (self.inverted) !in_words else in_words;
    }

    /// `index` must be below `max_bitmap_bits`: a caller handling an index a
    /// peer chose checks it first.
    pub fn set(self: *Bitmap, index: u32) void {
        const word_idx = @as(usize, index) / 64;
        const bit_idx: u6 = @intCast(index % 64);
        assert(word_idx < bitmap_words);
        if (self.inverted) {
            self.words[word_idx] &= ~(@as(u64, 1) << bit_idx);
        } else {
            self.words[word_idx] |= @as(u64, 1) << bit_idx;
        }
    }

    /// `false`, and nothing set, for an index at or past `max_bitmap_bits`.
    pub fn setChecked(self: *Bitmap, index: u32) bool {
        if (index >= max_bitmap_bits) return false;
        self.set(index);
        return true;
    }

    pub fn clear(self: *Bitmap, index: u32) void {
        const word_idx = @as(usize, index) / 64;
        const bit_idx: u6 = @intCast(index % 64);
        if (word_idx >= bitmap_words) return;
        if (self.inverted) {
            self.words[word_idx] |= @as(u64, 1) << bit_idx;
        } else {
            self.words[word_idx] &= ~(@as(u64, 1) << bit_idx);
        }
    }

    /// The bitmap must not be unbounded.
    pub fn popcount(self: *const Bitmap) u32 {
        assert(!self.inverted);
        var total: u32 = 0;
        for (self.words) |w| total += @popCount(w);
        return total;
    }

    pub fn andNot(self: *const Bitmap, other: *const Bitmap) Bitmap {
        return self.bitAnd(&other.not());
    }

    pub fn firstIndex(self: *const Bitmap) ?u32 {
        for (self.words, 0..) |word, w_idx| {
            const w = if (self.inverted) ~word else word;
            if (w != 0) return @as(u32, @intCast(w_idx)) * 64 + @ctz(w);
        }
        return if (self.inverted) @intCast(max_bitmap_bits) else null;
    }

    pub fn allBelow(self: *const Bitmap, n: u32) bool {
        if (self.inverted) return false;
        return self.andNot(&allBits(n)).isEmpty();
    }

    pub fn wireByteLen(self: *const Bitmap) usize {
        if (self.inverted) return std.math.maxInt(usize);
        var len: usize = 0;
        for (self.words, 0..) |w, w_idx| {
            if (w != 0) len = w_idx * 8 + (8 - @as(usize, @clz(w)) / 8);
        }
        return len;
    }

    /// The bitmap must not be unbounded. One a peer sent is a `FiniteBitmap`,
    /// whose iterator has no such condition.
    pub fn iterator(self: *const Bitmap) Iterator {
        assert(!self.inverted);
        return .{ .words = self.words, .word_idx = 0, .current_word = self.words[0] };
    }

    pub fn finite(self: *const Bitmap) ?FiniteBitmap {
        if (self.inverted) return null;
        return .{ .words = self.words };
    }

    pub fn not(self: *const Bitmap) Bitmap {
        return .{ .inverted = !self.inverted, .words = self.words };
    }

    pub fn bitAnd(self: *const Bitmap, rhs: *const Bitmap) Bitmap {
        var out: Bitmap = .{};
        for (&out.words, self.words, rhs.words) |*w, a, b| {
            w.* = if (!self.inverted and !rhs.inverted)
                a & b
            else if (!self.inverted)
                a & ~b
            else if (!rhs.inverted)
                b & ~a
            else
                a | b;
        }
        out.inverted = self.inverted and rhs.inverted;
        return out;
    }

    pub fn bitOr(self: *const Bitmap, rhs: *const Bitmap) Bitmap {
        var out: Bitmap = .{};
        for (&out.words, self.words, rhs.words) |*w, a, b| {
            w.* = if (!self.inverted and !rhs.inverted)
                a | b
            else if (!self.inverted)
                b & ~a
            else if (!rhs.inverted)
                a & ~b
            else
                a & b;
        }
        out.inverted = self.inverted or rhs.inverted;
        return out;
    }

    pub fn bitOrAssign(self: *Bitmap, rhs: *const Bitmap) void {
        self.* = self.bitOr(rhs);
    }

    pub fn eql(self: *const Bitmap, other: *const Bitmap) bool {
        return self.inverted == other.inverted and std.mem.eql(u64, &self.words, &other.words);
    }

    pub fn order(self: *const Bitmap, other: *const Bitmap) std.math.Order {
        if (self.inverted != other.inverted) return if (other.inverted) .lt else .gt;
        return std.mem.order(u64, &self.words, &other.words);
    }

    pub fn format(self: Bitmap, writer: *std.Io.Writer) std.Io.Writer.Error!void {
        try writer.writeAll(if (self.inverted) "Bitmap(~[" else "Bitmap([");
        try writeIndices(&self.words, writer);
        try writer.writeAll("])");
    }

    pub const Iterator = FiniteBitmap.Iterator;
};

fn writeIndices(words: *const [bitmap_words]u64, writer: *std.Io.Writer) std.Io.Writer.Error!void {
    var it: FiniteBitmap.Iterator = .{ .words = words.*, .word_idx = 0, .current_word = words[0] };
    var first = true;
    while (it.next()) |index| {
        if (!first) try writer.writeAll(", ");
        try writer.print("{d}", .{index});
        first = false;
    }
}

/// A bitmap that cannot be complemented: what the wire carries. Every
/// operation on it is total, so none is a hazard on a peer's bytes.
pub const FiniteBitmap = struct {
    words: [bitmap_words]u64 = @splat(0),

    pub const empty: FiniteBitmap = .{};

    /// `index` must be below `max_bitmap_bits`.
    pub fn singleton(index: u32) FiniteBitmap {
        return .{ .words = Bitmap.singleton(index).words };
    }

    /// Every index must be below `max_bitmap_bits`.
    pub fn fromIndices(indices: []const u32) FiniteBitmap {
        return .{ .words = Bitmap.fromIndices(indices).words };
    }

    /// `false`, and nothing set, for an index at or past `max_bitmap_bits`.
    pub fn setChecked(self: *FiniteBitmap, index: u32) bool {
        if (index >= max_bitmap_bits) return false;
        self.words[index / 64] |= @as(u64, 1) << @intCast(index % 64);
        return true;
    }

    pub fn clear(self: *FiniteBitmap, index: u32) void {
        if (index >= max_bitmap_bits) return;
        self.words[index / 64] &= ~(@as(u64, 1) << @intCast(index % 64));
    }

    pub fn fromWireBytes(bytes: []const u8) ?FiniteBitmap {
        if (bytes.len > max_have_bytes) return null;
        var buf: [max_have_bytes]u8 = @splat(0);
        @memcpy(buf[0..bytes.len], bytes);
        var b: FiniteBitmap = .{};
        for (&b.words, 0..) |*w, w_idx| {
            w.* = std.mem.readInt(u64, buf[w_idx * 8 ..][0..8], .little);
        }
        return b;
    }

    /// Little-endian bytes, trailing zero bytes stripped. Returns the length.
    pub fn encodeToSlice(self: *const FiniteBitmap, out: *[max_have_bytes]u8) usize {
        for (self.words, 0..) |w, w_idx| {
            std.mem.writeInt(u64, out[w_idx * 8 ..][0..8], w, .little);
        }
        return self.wireByteLen();
    }

    pub fn wireByteLen(self: *const FiniteBitmap) usize {
        return self.toBitmap().wireByteLen();
    }

    pub fn toBitmap(self: *const FiniteBitmap) Bitmap {
        return .{ .inverted = false, .words = self.words };
    }

    pub fn isEmpty(self: *const FiniteBitmap) bool {
        return self.toBitmap().isEmpty();
    }

    pub fn has(self: *const FiniteBitmap, index: u32) bool {
        return self.toBitmap().has(index);
    }

    pub fn popcount(self: *const FiniteBitmap) u32 {
        var total: u32 = 0;
        for (self.words) |w| total += @popCount(w);
        return total;
    }

    pub fn firstIndex(self: *const FiniteBitmap) ?u32 {
        return self.toBitmap().firstIndex();
    }

    pub fn allBelow(self: *const FiniteBitmap, n: u32) bool {
        return self.toBitmap().allBelow(n);
    }

    pub fn iterator(self: *const FiniteBitmap) Iterator {
        return .{ .words = self.words, .word_idx = 0, .current_word = self.words[0] };
    }

    pub fn eql(self: *const FiniteBitmap, other: *const FiniteBitmap) bool {
        return std.mem.eql(u64, &self.words, &other.words);
    }

    pub fn format(self: FiniteBitmap, writer: *std.Io.Writer) std.Io.Writer.Error!void {
        try writer.writeAll("FiniteBitmap([");
        try writeIndices(&self.words, writer);
        try writer.writeAll("])");
    }

    pub const Iterator = struct {
        words: [bitmap_words]u64,
        word_idx: usize,
        current_word: u64,

        pub fn next(self: *Iterator) ?u32 {
            while (self.current_word == 0) {
                self.word_idx += 1;
                if (self.word_idx >= bitmap_words) return null;
                self.current_word = self.words[self.word_idx];
            }
            const tz: u32 = @ctz(self.current_word);
            self.current_word &= self.current_word - 1;
            return @as(u32, @intCast(self.word_idx)) * 64 + tz;
        }
    };
};

test {
    _ = @import("bitmap_test.zig");
}
