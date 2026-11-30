//! Comptime resolution of a dotted path to the generalized index of the node it names
//! (`get_generalized_index` in merkle-proofs.md). A step is a field name, an element position,
//! a union selector, or a mixed-in word: `__len__` (lists), `__active_fields__` (progressive
//! containers) or `__selector__` (compatible unions). A mixed-in word always ends the path.

const std = @import("std");
const isBasicType = @import("type_kind.zig").isBasicType;
const isBitListType = @import("bit_list.zig").isBitListType;
const isBitVectorType = @import("bit_vector.zig").isBitVectorType;
const Gindex = @import("persistent_merkle_tree").Gindex;
const BYTES_PER_CHUNK = @import("root.zig").BYTES_PER_CHUNK;

const PathItemType = union(enum) {
    child: struct {
        index: usize,
        ST: type,
    },
    mixin,
};

pub const PathItem = struct {
    item_type: PathItemType,
    ST: type,
};

const mixin_names = [_][]const u8{ "__len__", "__active_fields__", "__selector__" };

fn mixinName(comptime ST: type) ?[]const u8 {
    return switch (ST.kind) {
        .list, .progressive_list, .progressive_bit_list => "__len__",
        .progressive_container => "__active_fields__",
        .compatible_union => "__selector__",
        else => null,
    };
}

fn parsePosition(comptime step: []const u8, comptime capacity: usize) usize {
    const position = std.fmt.parseInt(i128, step, 10) catch @compileError("path position is not an integer");
    if (position < 0 or position >= capacity) @compileError("path position is out of range");
    return @intCast(position);
}

pub fn getPathItem(comptime ST: type, comptime step: []const u8) PathItem {
    if (isBasicType(ST)) @compileError("path continues past a basic value");
    if (mixinName(ST)) |name| {
        if (std.mem.eql(u8, step, name)) return .{ .ST = ST, .item_type = .mixin };
    }
    for (mixin_names) |name| {
        if (std.mem.eql(u8, step, name)) @compileError("path names a mixin the type does not have");
    }

    const child: @FieldType(PathItemType, "child") = switch (ST.kind) {
        .uint, .bool => unreachable,
        .vector => .{ .index = parsePosition(step, ST.length), .ST = ST.Element },
        .list, .progressive_list, .progressive_bit_list => .{ .index = parsePosition(step, ST.limit), .ST = ST.Element },
        .container, .progressive_container => blk: {
            const field_index = ST.getFieldIndex(step);
            break :blk .{ .index = field_index, .ST = ST.fields[field_index].type };
        },
        .compatible_union => blk: {
            const selector = std.fmt.parseInt(u8, step, 10) catch @compileError("path selector is not a union selector");
            for (ST._union_options) |option| {
                if (option.@"0" == selector) break :blk .{ .index = selector, .ST = option.@"1" };
            }
            @compileError("union has no option with this selector");
        },
    };
    return .{ .ST = ST, .item_type = .{ .child = child } };
}

fn pathLen(comptime path_str: []const u8) usize {
    if (path_str.len == 0) return 0;
    return std.mem.count(u8, path_str, ".") + 1;
}

pub fn getPathItems(comptime ST: type, comptime path_str: []const u8) [pathLen(path_str)]PathItem {
    comptime var path: [pathLen(path_str)]PathItem = undefined;
    comptime var T = ST;
    comptime var steps = std.mem.splitScalar(u8, path_str, '.');
    for (&path, 0..) |*item, i| {
        item.* = getPathItem(T, steps.next().?);
        switch (item.item_type) {
            .child => |child| T = child.ST,
            .mixin => if (i + 1 < path.len) @compileError("path continues past a mixin"),
        }
    }
    return path;
}

pub fn PathType(comptime ST: type, comptime path_str: []const u8) type {
    const items = getPathItems(ST, path_str);
    if (items.len == 0) return ST;
    return switch (items[items.len - 1].item_type) {
        .child => |child| child.ST,
        .mixin => @compileError("a mixin has no SSZ type"),
    };
}

/// Get the gindex for a field/element relative to the parent type.
fn getFieldGindex(comptime item: PathItem) Gindex {
    const ST = item.ST;
    const child = switch (item.item_type) {
        // Every mixed-in word is the right child of the root it is hashed into.
        .mixin => return Gindex.fromDepth(1, 1),
        .child => |child| child,
    };
    const items_per_chunk = if (isBitVectorType(ST) or isBitListType(ST) or ST.kind == .progressive_bit_list)
        BYTES_PER_CHUNK * 8
    else if (@hasDecl(ST, "Element") and isBasicType(ST.Element))
        BYTES_PER_CHUNK / ST.Element.fixed_size
    else
        1;
    switch (ST.kind) {
        .container => return Gindex.fromDepth(ST.chunk_depth, child.index),
        .progressive_container => return comptime ST.getFieldGindex(ST.fields[child.index].name),
        .progressive_list, .progressive_bit_list => {
            // The contents root is the left child of the length mix-in.
            return Gindex.concat(&.{ @enumFromInt(2), @import("progressive.zig").chunkGindex(child.index / items_per_chunk) });
        },
        .vector, .list => {
            // Lists have an extra depth level for the length mixin
            const depth = ST.chunk_depth + @as(u8, if (ST.kind == .list) 1 else 0);
            return Gindex.fromDepth(depth, child.index / items_per_chunk);
        },
        // Every option's root is the union root's left child, whichever option is selected.
        .compatible_union => return Gindex.fromDepth(1, 0),
        .uint, .bool => unreachable,
    }
}

/// Get the gindex for a path relative to the root of the type.
pub fn getPathGindex(comptime ST: type, comptime path_str: []const u8) Gindex {
    const items = getPathItems(ST, path_str);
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
