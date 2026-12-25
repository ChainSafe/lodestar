const std = @import("std");
const isBasicType = @import("type_kind.zig").isBasicType;
const isBitListType = @import("bit_list.zig").isBitListType;
const isBitVectorType = @import("bit_vector.zig").isBitVectorType;
const Gindex = @import("persistent_merkle_tree").Gindex;
const UintType = @import("uint.zig").UintType;
const BYTES_PER_CHUNK = @import("root.zig").BYTES_PER_CHUNK;

const PathItemType = union(enum) {
    child: struct {
        index: usize,
        ST: type,
    },
    length,
};

pub const PathItem = struct {
    item_type: PathItemType,
    ST: type,
};

pub fn getPathItem(comptime ST: type, comptime path_str_item: []const u8) PathItem {
    switch (ST.kind) {
        .uint, .bool, .compatible_union => @compileError("Invalid path"),
        .vector => {
            const element_index = std.fmt.parseInt(usize, path_str_item, 10) catch @compileError("Invalid index");
            if (element_index >= ST.length) {
                @compileError("Index past length");
            }

            return .{
                .ST = ST,
                .item_type = .{
                    .child = .{
                        .index = element_index,
                        .ST = ST.Element,
                    },
                },
            };
        },
        .list => {
            if (std.mem.eql(u8, path_str_item, "length")) {
                return .{
                    .ST = ST,
                    .item_type = .length,
                };
            }

            const element_index = std.fmt.parseInt(usize, path_str_item, 10) catch @compileError("Invalid index");
            if (element_index >= ST.limit) {
                @compileError("Index past limit");
            }

            return .{
                .ST = ST,
                .item_type = .{
                    .child = .{
                        .index = element_index,
                        .ST = ST.Element,
                    },
                },
            };
        },
        .progressive_list, .progressive_bit_list => {
            if (std.mem.eql(u8, path_str_item, "length")) {
                return .{
                    .ST = ST,
                    .item_type = .length,
                };
            }

            const element_index = std.fmt.parseInt(usize, path_str_item, 10) catch @compileError("Invalid index");
            if (element_index >= ST.limit) @compileError("Index past limit");

            return .{
                .ST = ST,
                .item_type = .{
                    .child = .{
                        .index = element_index,
                        .ST = ST.Element,
                    },
                },
            };
        },
        .container, .progressive_container => {
            const field_index = ST.getFieldIndex(path_str_item);
            return .{
                .ST = ST,
                .item_type = .{
                    .child = .{
                        .index = field_index,
                        .ST = ST.fields[field_index].type,
                    },
                },
            };
        },
    }
}

const NextPathItem = union(enum) {
    last: PathItem,
    not_last: struct {
        next: PathItem,
        rest_path_str: []const u8,
    },
};

fn nextPathItem(comptime ST: type, comptime path_str: []const u8) NextPathItem {
    const first_delimiter = std.mem.findScalar(u8, path_str, '.');
    if (first_delimiter == null) {
        return .{ .last = getPathItem(ST, path_str) };
    } else {
        return .{
            .not_last = .{
                .next = getPathItem(ST, path_str[0..first_delimiter.?]),
                .rest_path_str = path_str[first_delimiter.? + 1 ..],
            },
        };
    }
}

/// An empty path has no items and names the root.
fn pathLen(comptime path_str: []const u8) usize {
    return if (path_str.len == 0) 0 else std.mem.count(u8, path_str, ".") + 1;
}

pub fn getPathItems(ST: type, comptime path_str: []const u8) [pathLen(path_str)]PathItem {
    const path_len = pathLen(path_str);
    var path: [path_len]PathItem = undefined;

    var T = ST;
    var rest_path_str = path_str;
    for (0..path_len) |i| {
        switch (nextPathItem(T, rest_path_str)) {
            .last => |last| {
                path[i] = last;
            },
            .not_last => |not_last| {
                T = not_last.next.item_type.child.ST;
                rest_path_str = not_last.rest_path_str;

                path[i] = not_last.next;
            },
        }
    }
    return path;
}

pub fn PathType(comptime ST: type, comptime path_str: []const u8) type {
    if (path_str.len == 0) return ST;
    var T = ST;
    var rest_path_str = path_str;
    while (true) {
        switch (nextPathItem(T, rest_path_str)) {
            .last => |last| return switch (last.item_type) {
                .child => |child| child.ST,
                .length => UintType(64),
            },
            .not_last => |not_last| {
                T = not_last.next.item_type.child.ST;
                rest_path_str = not_last.rest_path_str;
            },
        }
    }
}

/// Get the gindex for a field/element relative to the parent type.
fn getFieldGindex(comptime item: PathItem) Gindex {
    const ST = item.ST;
    switch (item.item_type) {
        .child => |child| {
            switch (ST.kind) {
                .container => {
                    return Gindex.fromDepth(ST.chunk_depth, child.index);
                },
                .progressive_container => return comptime ST.getFieldGindex(ST.fields[child.index].name),
                .progressive_list, .progressive_bit_list => {
                    const chunk_index = if (comptime ST.kind == .progressive_bit_list)
                        child.index / 256
                    else if (comptime isBasicType(ST.Element))
                        child.index / (BYTES_PER_CHUNK / ST.Element.fixed_size)
                    else
                        child.index;
                    // The contents root is the left child of the length mix-in.
                    return Gindex.concat(&.{ @fromBackingInt(2), @import("progressive.zig").chunkGindex(chunk_index) });
                },
                .vector, .list => {
                    // Lists have an extra depth level for the length mixin
                    const depth = ST.chunk_depth + @as(u8, if (ST.kind == .list) 1 else 0);
                    const chunk_index = if (comptime isBitVectorType(ST) or isBitListType(ST))
                        child.index / 256
                    else if (comptime isBasicType(ST.Element))
                        child.index / (BYTES_PER_CHUNK / ST.Element.fixed_size)
                    else
                        child.index;
                    return Gindex.fromDepth(depth, chunk_index);
                },
                else => @compileError("Cannot get field gindex for basic types"),
            }
        },
        .length => {
            // Length node is at gindex 3 (right child of root in list structure)
            return Gindex.fromDepth(1, 1);
        },
    }
}

/// Get the gindex for a path relative to the root of the type.
pub fn getPathGindex(comptime ST: type, comptime path_str: []const u8) Gindex {
    const items = comptime getPathItems(ST, path_str);
    var gindices: [items.len + 1]Gindex = undefined;
    gindices[0] = Gindex.fromUint(1); // root

    inline for (items, 0..) |item, i| {
        gindices[i + 1] = getFieldGindex(item);
    }

    return Gindex.concat(&gindices);
}

test {
    _ = @import("path_test.zig");
}
