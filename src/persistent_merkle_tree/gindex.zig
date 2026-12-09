const std = @import("std");

const GindexUint = @import("hashing").GindexUint;
const Depth = @import("hashing").Depth;
const max_depth = @import("hashing").max_depth;

pub const Gindex = enum(GindexUint) {
    _,

    pub const Uint = GindexUint;

    pub inline fn fromUint(gindex: GindexUint) Gindex {
        return @fromBackingInt(gindex);
    }

    pub fn fromDepth(depth: Depth, index: usize) Gindex {
        std.debug.assert(depth <= max_depth);
        const gindex_at_depth = @as(GindexUint, 1) << depth;
        std.debug.assert(index < gindex_at_depth);
        return @fromBackingInt(gindex_at_depth | index);
    }

    pub fn pathLen(gindex: Gindex) Depth {
        // sub 1 for the leading 1 bit, which isn't part of the path
        return if (@backingInt(gindex) == 0) 0 else @intCast(@bitSizeOf(Gindex) - @clz(@backingInt(gindex)) - 1);
    }

    pub fn toPath(gindex: Gindex) Path {
        return @fromBackingInt(if (@backingInt(gindex) == 0) 0 else @as(GindexUint, @intCast(@bitReverse(@backingInt(gindex)) >> @intCast(@clz(@backingInt(gindex)) + 1))));
    }

    pub const Path = enum(GindexUint) {
        _,

        pub inline fn left(path: Path) bool {
            return @backingInt(path) & 1 == 0;
        }

        pub inline fn right(path: Path) bool {
            return @backingInt(path) & 1 == 1;
        }

        pub inline fn next(path: *Path) void {
            path.* = @fromBackingInt(@backingInt(path.*) >> 1);
        }

        pub inline fn nextN(path: *Path, n: Depth) void {
            path.* = @fromBackingInt(@backingInt(path.*) >> n);
        }
    };

    /// Concatenate multiple Generalized Indices.
    /// Given generalized indices i1 for A -> B, i2 for B -> C, ..., i_n for Y -> Z,
    /// returns the generalized index for A -> Z.
    ///
    pub fn concat(gindices: []const Gindex) Gindex {
        if (gindices.len == 0) {
            return Gindex.fromUint(1); // Root gindex
        }

        var result = gindices[0];
        for (gindices[1..]) |gindex| {
            const path_len = gindex.pathLen();
            const gindex_path = @backingInt(gindex) & ((@as(GindexUint, 1) << @intCast(path_len)) - 1);
            result = @fromBackingInt((@backingInt(result) << @intCast(path_len)) | gindex_path);
        }
        return result;
    }
};

test {
    _ = @import("gindex_test.zig");
}
