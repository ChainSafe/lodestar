const std = @import("std");
const TypeKind = @import("type_kind.zig").TypeKind;
const isFixedType = @import("type_kind.zig").isFixedType;
const isBasicType = @import("type_kind.zig").isBasicType;
const progressive = @import("progressive.zig");
const hashOne = @import("hashing").hashOne;
const Node = @import("persistent_merkle_tree").Node;
const Gindex = @import("persistent_merkle_tree").Gindex;
const Depth = @import("persistent_merkle_tree").Depth;

/// Pack active_fields bitvector into a 32-byte array (limited to 256 bits)
fn packActiveFields(comptime active_fields: []const u1) [32]u8 {
    var result = [_]u8{0} ** 32;
    for (active_fields, 0..) |bit, i| {
        if (bit == 1) {
            result[i / 8] |= @as(u8, 1) << @as(u3, @intCast(i % 8));
        }
    }
    return result;
}

/// Validates active_fields configuration at comptime
fn validateActiveFields(comptime active_fields: []const u1, comptime field_count: usize) void {
    // active_fields must not be empty
    if (active_fields.len == 0) {
        @compileError("active_fields cannot be empty");
    }

    // active_fields must not exceed 256 bits
    if (active_fields.len > 256) {
        @compileError("active_fields cannot exceed 256 entries");
    }

    // active_fields must not end in 0
    if (active_fields[active_fields.len - 1] == 0) {
        @compileError("active_fields cannot end in 0");
    }

    // count of 1s in active_fields must equal field_count
    var count: usize = 0;
    for (active_fields) |bit| {
        if (bit == 1) count += 1;
    }
    if (count != field_count) {
        @compileError("count of 1s in active_fields must equal number of fields");
    }
}

fn defaultRoot(
    comptime fields: []const std.builtin.Type.StructField,
    comptime field_indices: []const usize,
    comptime active_fields: []const u1,
) [32]u8 {
    var chunks: [active_fields.len][32]u8 = @splat(@as([32]u8, @splat(0)));
    for (fields, field_indices) |field, index| chunks[index] = field.type.default_root;
    var contents: [32]u8 = undefined;
    progressive.merkleizeChunksComptime(active_fields.len, &chunks, &contents) catch unreachable;
    var root: [32]u8 = undefined;
    hashOne(&root, &contents, &packActiveFields(active_fields));
    return root;
}

/// Returns the merkle tree index (position in active_fields) for the nth field
fn getActiveFieldIndex(comptime active_fields: []const u1, comptime n: usize) usize {
    @setEvalBranchQuota(100000);
    var count: usize = 0;
    for (active_fields, 0..) |bit, i| {
        if (bit == 1) {
            if (count == n) {
                return i;
            }
            count += 1;
        }
    }
    @compileError("field index out of range");
}

fn inactiveFieldCount(comptime indices: []const usize, comptime field_index: usize) usize {
    return indices[field_index] - (if (field_index == 0) 0 else indices[field_index - 1] + 1);
}

/// Creates a progressive container type with only fixed-size fields.
///
/// Parameters:
///   - ST: A struct type containing only fixed-size SSZ fields
///   - active_fields: Bitvector indicating field positions in the Merkle tree
///
/// The active_fields bitvector determines where each field is placed in the Merkle tree.
/// A '1' at position i means that position is occupied; fields are assigned to positions
/// with '1' bits in order.
///
/// Example:
/// ```zig
/// const MyType = FixedProgressiveContainerType(struct {
///     field_a: UintType(8),
///     field_b: UintType(16),
/// }, &[_]u1{ 1, 0, 1 });
/// // field_a is at position 0, field_b is at position 2
/// ```
pub fn FixedProgressiveContainerType(comptime ST: type, comptime active_fields: []const u1) type {
    const ssz_fields = switch (@typeInfo(ST)) {
        .@"struct" => |s| s.fields,
        else => @compileError("Expected a struct type."),
    };

    // Validate active_fields configuration
    comptime validateActiveFields(active_fields, ssz_fields.len);

    // Validate that container has at least one field
    comptime {
        if (ssz_fields.len == 0) {
            @compileError("ProgressiveContainer with no fields is illegal");
        }
    }

    comptime var native_names: [ssz_fields.len][:0]const u8 = undefined;
    comptime var native_types: [ssz_fields.len]type = undefined;
    comptime var native_attrs: [ssz_fields.len]std.builtin.Type.StructField.Attributes = undefined;
    comptime var _offsets: [ssz_fields.len]usize = undefined;
    comptime var _fixed_size: usize = 0;
    inline for (ssz_fields, 0..) |field, i| {
        if (!comptime isFixedType(field.type)) {
            @compileError("FixedProgressiveContainerType must only contain fixed fields");
        }

        native_names[i] = field.name;
        native_types[i] = field.type.Type;
        native_attrs[i] = .{};
        _offsets[i] = _fixed_size;
        _fixed_size += field.type.fixed_size;
    }

    const T = @Struct(.auto, null, &native_names, &native_types, &native_attrs);

    return struct {
        const Self = @This();
        pub const TreeView = @import("../tree_view/container.zig").ContainerTreeView(Self);
        pub const kind = TypeKind.progressive_container;
        pub const Fields: type = ST;
        pub const fields: []const std.builtin.Type.StructField = ssz_fields;
        pub const field_indices: [fields.len]usize = blk: {
            var indices: [fields.len]usize = undefined;
            for (0..fields.len) |i| {
                indices[i] = getActiveFieldIndex(active_fields, i);
            }
            break :blk indices;
        };
        pub const Type: type = T;
        pub const fixed_size: usize = _fixed_size;
        pub const field_offsets: [fields.len]usize = _offsets;
        pub const chunk_count: usize = active_fields.len;

        pub const default_value: Type = blk: {
            var out: Type = undefined;
            for (fields) |field| {
                @field(out, field.name) = field.type.default_value;
            }
            break :blk out;
        };
        pub const init: Type = default_value;

        pub const default_root: [32]u8 = defaultRoot(fields, &field_indices, active_fields);

        pub const value = struct {
            pub fn equals(a: *const Type, b: *const Type) bool {
                inline for (fields) |field| {
                    if (!field.type.value.equals(&@field(a, field.name), &@field(b, field.name))) {
                        return false;
                    }
                }
                return true;
            }

            /// Creates a new `FixedProgressiveContainerType` and clones all underlying fields in the container.
            /// `out` points to any type that contains all fields of `Type`.
            ///
            /// Caller owns the memory.
            pub fn clone(container: *const Type, out: anytype) !void {
                const OutType = @TypeOf(out.*);
                comptime {
                    const OutInfo = @typeInfo(@TypeOf(out));
                    std.debug.assert(OutInfo == .pointer);
                }
                if (OutType == Type) {
                    out.* = container.*;
                } else {
                    inline for (fields) |field| {
                        @field(out, field.name) = @field(container, field.name);
                    }
                }
            }

            pub fn serializedSize(_: *const Type) usize {
                return fixed_size;
            }

            pub fn hashTreeRoot(container: *const Type, out: *[32]u8) !void {
                var accumulator = try progressive.MerkleAccumulator.init(chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try accumulator.append(&@as([32]u8, @splat(0)));
                    }
                    var chunk: [32]u8 = undefined;
                    try field.type.value.hashTreeRoot(&@field(container, field.name), &chunk);
                    try accumulator.append(&chunk);
                }
                var content_root: [32]u8 = undefined;
                try accumulator.finish(&content_root);
                const active_fields_packed = comptime packActiveFields(active_fields);
                hashOne(out, &content_root, &active_fields_packed);
            }

            pub fn toBytes(container: *const Type, out: []u8) usize {
                var i: usize = 0;
                inline for (fields) |field| {
                    const field_value_ptr = &@field(container, field.name);
                    i += field.type.value.toBytes(field_value_ptr, out[i..]);
                }
                return i;
            }
        };

        pub const bytes = struct {
            pub fn toValue(data: []const u8, out: *Type) !void {
                if (data.len != fixed_size) {
                    return error.InvalidSize;
                }
                var i: usize = 0;
                inline for (fields) |field| {
                    try field.type.bytes.toValue(
                        data[i .. i + field.type.fixed_size],
                        &@field(out, field.name),
                    );
                    i += field.type.fixed_size;
                }
            }

            pub fn validate(data: []const u8) !void {
                if (data.len != fixed_size) {
                    return error.InvalidSize;
                }
                var i: usize = 0;
                inline for (fields) |field| {
                    try field.type.bytes.validate(data[i .. i + field.type.fixed_size]);
                    i += field.type.fixed_size;
                }
            }

            pub fn hashTreeRoot(data: []const u8, out: *[32]u8) !void {
                if (data.len != fixed_size) return error.InvalidSize;
                var offset: usize = 0;
                var accumulator = try progressive.MerkleAccumulator.init(chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try accumulator.append(&@as([32]u8, @splat(0)));
                    }
                    var chunk: [32]u8 = undefined;
                    try field.type.bytes.hashTreeRoot(data[offset..][0..field.type.fixed_size], &chunk);
                    try accumulator.append(&chunk);
                    offset += field.type.fixed_size;
                }
                var content_root: [32]u8 = undefined;
                try accumulator.finish(&content_root);
                const active_fields_packed = comptime packActiveFields(active_fields);
                hashOne(out, &content_root, &active_fields_packed);
            }
        };

        pub const tree = struct {
            pub fn default(pool: *Node.Pool) !Node.Id {
                return fromValue(pool, &Self.default_value);
            }

            /// Borrows retained roots indexed by active-field position; the caller keeps its
            /// references. Inactive positions contain zero nodes. `nodes` is overwritten scratch.
            pub fn fromFieldNodes(pool: *Node.Pool, nodes: *[chunk_count]Node.Id) !Node.Id {
                const contents = try progressive.contentsFromNodes(pool, nodes);
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return pool.createBranch(contents, active_fields_node);
            }

            pub fn toValue(node: Node.Id, pool: *Node.Pool, out: *Type) !void {
                var it = try progressive.NodeIterator.init(pool, try node.getLeft(pool), chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        _ = (try it.next()).?;
                    }
                    const child = (try it.next()).?;
                    try field.type.tree.toValue(child, pool, &@field(out, field.name));
                }
                if (try it.next() != null) return error.InvalidLength;
            }

            pub fn serializedSize(_: Node.Id, _: *Node.Pool) !usize {
                return Self.fixed_size;
            }

            pub fn toBytes(node: Node.Id, pool: *Node.Pool, out: []u8) !usize {
                if (out.len < fixed_size) return error.InvalidSize;
                var it = try progressive.NodeIterator.init(pool, try node.getLeft(pool), chunk_count);
                var fixed_index: usize = 0;
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        _ = (try it.next()).?;
                    }
                    const child = (try it.next()).?;
                    const written = try field.type.tree.toBytes(child, pool, out[fixed_index..][0..field.type.fixed_size]);
                    std.debug.assert(written == field.type.fixed_size);
                    fixed_index += written;
                }
                if (try it.next() != null) return error.InvalidLength;
                return fixed_index;
            }

            pub fn fromBytes(pool: *Node.Pool, data: []const u8) !Node.Id {
                if (data.len != fixed_size) return error.InvalidSize;
                var offset: usize = 0;
                var builder = try progressive.TreeBuilder.init(pool, chunk_count);
                defer builder.deinit();
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try builder.appendOwned(@enumFromInt(0));
                    }
                    try builder.appendOwned(try field.type.tree.fromBytes(pool, data[offset..][0..field.type.fixed_size]));
                    offset += field.type.fixed_size;
                }
                const contents = try builder.finish();
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return try pool.createBranch(contents, active_fields_node);
            }

            pub fn fromValue(pool: *Node.Pool, container: *const Type) !Node.Id {
                // Active fields are bounded to 256 chunks at comptime.
                var builder = progressive.TreeBuilder.init(pool, chunk_count) catch unreachable;
                defer builder.deinit();
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try builder.appendOwned(@enumFromInt(0));
                    }
                    try builder.appendOwned(try field.type.tree.fromValue(pool, &@field(container, field.name)));
                }
                const contents = builder.finish() catch |err| switch (err) {
                    error.InvalidState => unreachable, // This local builder is finished exactly once.
                    else => |pool_error| return pool_error,
                };
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return try pool.createBranch(contents, active_fields_node);
            }
        };

        pub fn serializeIntoJson(writer: anytype, in: *const Type) !void {
            try writer.beginObject();
            inline for (fields) |field| {
                const field_value_ptr = &@field(in, field.name);
                try writer.objectField(field.name);
                try field.type.serializeIntoJson(writer, field_value_ptr);
            }
            try writer.endObject();
        }

        pub fn deserializeFromJson(source: *std.json.Scanner, out: *Type) !void {
            // start object token "{"
            switch (try source.next()) {
                .object_begin => {},
                else => return error.InvalidJson,
            }

            inline for (fields) |field| {
                const field_name = switch (try source.next()) {
                    .string => |str| str,
                    else => return error.InvalidJson,
                };
                if (!std.mem.eql(u8, field_name, field.name)) {
                    return error.InvalidJson;
                }
                try field.type.deserializeFromJson(
                    source,
                    &@field(out, field.name),
                );
            }

            // end object token "}"
            switch (try source.next()) {
                .object_end => {},
                else => return error.InvalidJson,
            }
        }

        pub fn getFieldIndex(comptime name: []const u8) usize {
            inline for (fields, 0..) |field, i| {
                if (std.mem.eql(u8, name, field.name)) {
                    return i;
                }
            } else {
                @compileError("field does not exist");
            }
        }

        pub fn hasField(comptime name: []const u8) bool {
            inline for (fields) |field| {
                if (std.mem.eql(u8, name, field.name)) {
                    return true;
                }
            }
            return false;
        }

        pub fn getFieldType(comptime name: []const u8) type {
            @setEvalBranchQuota(100000);
            inline for (fields) |field| {
                if (std.mem.eql(u8, name, field.name)) {
                    return field.type;
                }
            } else {
                @compileError("field does not exist");
            }
        }

        pub fn getFieldGindex(comptime name: []const u8) Gindex {
            const field_i = getFieldIndex(name);
            const field_idx = comptime getActiveFieldIndex(active_fields, field_i);
            const chunk_gindex = comptime progressive.chunkGindex(field_idx);
            return comptime Gindex.concat(&.{ @enumFromInt(2), chunk_gindex });
        }
    };
}

/// A fixed progressive container whose tree is one `.container_struct` node holding the decoded
/// value, instead of a progressive subtree. Whole-value reads skip the tree walk. The interior has
/// no nodes, so proofs materialize it first.
pub fn StructProgressiveContainerType(comptime ST: type, comptime active_fields: []const u1) type {
    const FixedCT = FixedProgressiveContainerType(ST, active_fields);

    return struct {
        pub const kind = TypeKind.progressive_container;
        pub const Fields: type = ST;
        pub const fields: []const std.builtin.Type.StructField = FixedCT.fields;
        pub const field_indices: [fields.len]usize = FixedCT.field_indices;
        pub const Type: type = FixedCT.Type;
        pub const fixed_size: usize = FixedCT.fixed_size;
        pub const field_offsets: [fields.len]usize = FixedCT.field_offsets;
        pub const chunk_count: usize = FixedCT.chunk_count;
        pub const default_value: Type = FixedCT.default_value;
        pub const init: Type = default_value;
        pub const default_root: [32]u8 = FixedCT.default_root;

        pub const value = FixedCT.value;
        pub const bytes = FixedCT.bytes;
        pub const serializeIntoJson = FixedCT.serializeIntoJson;
        pub const deserializeFromJson = FixedCT.deserializeFromJson;
        pub const getFieldIndex = FixedCT.getFieldIndex;
        pub const hasField = FixedCT.hasField;
        pub const getFieldType = FixedCT.getFieldType;
        pub const getFieldGindex = FixedCT.getFieldGindex;

        /// The node's payload. `Node.Pool.createContainerStruct` clones, hashes, and frees it
        /// through these methods.
        pub const WrappedT = struct {
            value: Type,

            pub fn getRoot(self: *const WrappedT, out: *[32]u8) void {
                // Fixed fields hash without failing, and the chunk count is comptime-bounded.
                FixedCT.value.hashTreeRoot(&self.value, out) catch unreachable;
            }

            /// Builds the progressive subtree this node stands for. The caller unrefs it.
            pub fn toTree(self: *const WrappedT, pool: *Node.Pool) !Node.Id {
                return FixedCT.tree.fromValue(pool, &self.value);
            }

            pub fn init(allocator: std.mem.Allocator, wrapped: *const WrappedT) !*const WrappedT {
                const ptr = try allocator.create(WrappedT);
                ptr.* = wrapped.*;
                return ptr;
            }

            pub fn deinit(self: *WrappedT, allocator: std.mem.Allocator) void {
                allocator.destroy(self);
            }
        };

        pub const tree = struct {
            pub fn default(pool: *Node.Pool) !Node.Id {
                return fromValue(pool, &default_value);
            }

            pub fn toValue(node: Node.Id, pool: *Node.Pool, out: *Type) !void {
                out.* = (try getValuePtr(node, pool)).*;
            }

            /// Borrows the stored value. Freeing the node invalidates the pointer.
            pub fn getValuePtr(node: Node.Id, pool: *Node.Pool) !*const Type {
                const wrapped = try pool.getStructPtr(node, WrappedT);
                return &wrapped.value;
            }

            pub fn serializedSize(_: Node.Id, _: *Node.Pool) !usize {
                return fixed_size;
            }

            pub fn toBytes(node: Node.Id, pool: *Node.Pool, out: []u8) !usize {
                return FixedCT.value.toBytes(try getValuePtr(node, pool), out);
            }

            pub fn fromBytes(pool: *Node.Pool, data: []const u8) !Node.Id {
                var wrapped: WrappedT = .{ .value = default_value };
                try FixedCT.bytes.toValue(data, &wrapped.value);
                return pool.createContainerStruct(WrappedT, &wrapped);
            }

            pub fn fromValue(pool: *Node.Pool, container: *const Type) !Node.Id {
                const wrapped: WrappedT = .{ .value = container.* };
                return pool.createContainerStruct(WrappedT, &wrapped);
            }
        };
    };
}

pub fn VariableProgressiveContainerType(comptime ST: type, comptime active_fields: []const u1) type {
    const ssz_fields = switch (@typeInfo(ST)) {
        .@"struct" => |s| s.fields,
        else => @compileError("Expected a struct type."),
    };

    // Validate active_fields configuration
    comptime validateActiveFields(active_fields, ssz_fields.len);

    // Validate that container has at least one field
    comptime {
        if (ssz_fields.len == 0) {
            @compileError("ProgressiveContainer with no fields is illegal");
        }
    }

    comptime var native_names: [ssz_fields.len][:0]const u8 = undefined;
    comptime var native_types: [ssz_fields.len]type = undefined;
    comptime var native_attrs: [ssz_fields.len]std.builtin.Type.StructField.Attributes = undefined;
    comptime var _offsets: [ssz_fields.len]usize = undefined;
    comptime var _min_size: usize = 0;
    comptime var _max_size: usize = 0;
    comptime var _fixed_end: usize = 0;
    comptime var _fixed_count: usize = 0;
    inline for (ssz_fields, 0..) |field, i| {
        _offsets[i] = _fixed_end;
        if (comptime isFixedType(field.type)) {
            _min_size += field.type.fixed_size;
            if (_max_size != std.math.maxInt(usize)) {
                _max_size += field.type.fixed_size;
            }
            _fixed_end += field.type.fixed_size;
            _fixed_count += 1;
        } else {
            _min_size += field.type.min_size + 4;
            // Handle unbounded types (max_size == maxInt(usize))
            if (field.type.max_size == std.math.maxInt(usize) or _max_size == std.math.maxInt(usize)) {
                _max_size = std.math.maxInt(usize);
            } else {
                _max_size += field.type.max_size + 4;
            }
            _fixed_end += 4;
        }

        native_names[i] = field.name;
        native_types[i] = field.type.Type;
        native_attrs[i] = .{};
    }

    comptime {
        if (_fixed_count == ssz_fields.len) {
            @compileError("expected at least one variable field type");
        }
    }

    const var_count = ssz_fields.len - _fixed_count;

    const T = @Struct(.auto, null, &native_names, &native_types, &native_attrs);

    return struct {
        const Self = @This();
        pub const TreeView = @import("../tree_view/container.zig").ContainerTreeView(Self);
        pub const kind = TypeKind.progressive_container;
        pub const fields: []const std.builtin.Type.StructField = ssz_fields;
        pub const field_indices: [fields.len]usize = blk: {
            var indices: [fields.len]usize = undefined;
            for (0..fields.len) |i| {
                indices[i] = getActiveFieldIndex(active_fields, i);
            }
            break :blk indices;
        };
        pub const Fields: type = ST;
        pub const Type: type = T;
        pub const min_size: usize = _min_size;
        pub const max_size: usize = _max_size;
        pub const field_offsets: [fields.len]usize = _offsets;
        pub const fixed_end: usize = _fixed_end;
        pub const fixed_count: usize = _fixed_count;
        pub const chunk_count: usize = active_fields.len;

        pub const default_value: Type = blk: {
            var out: Type = undefined;
            for (fields) |field| {
                @field(out, field.name) = field.type.default_value;
            }
            break :blk out;
        };

        pub const init: Type = blk: {
            var out: Type = undefined;
            for (fields) |field| {
                @field(out, field.name) = field.type.init;
            }
            break :blk out;
        };

        pub const default_root: [32]u8 = defaultRoot(fields, &field_indices, active_fields);

        pub const value = struct {
            pub fn equals(a: *const Type, b: *const Type) bool {
                inline for (fields) |field| {
                    if (!field.type.value.equals(&@field(a, field.name), &@field(b, field.name))) {
                        return false;
                    }
                }
                return true;
            }

            pub fn deinit(allocator: std.mem.Allocator, container: *Type) void {
                inline for (fields) |field| {
                    if (!comptime isFixedType(field.type)) {
                        field.type.value.deinit(allocator, &@field(container, field.name));
                    }
                }
            }

            pub fn hashTreeRoot(container: *const Type, out: *[32]u8) !void {
                var accumulator = try progressive.MerkleAccumulator.init(chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try accumulator.append(&@as([32]u8, @splat(0)));
                    }
                    var chunk: [32]u8 = undefined;
                    try field.type.value.hashTreeRoot(&@field(container, field.name), &chunk);
                    try accumulator.append(&chunk);
                }
                var content_root: [32]u8 = undefined;
                try accumulator.finish(&content_root);
                const active_fields_packed = comptime packActiveFields(active_fields);
                hashOne(out, &content_root, &active_fields_packed);
            }

            /// Initialize `out` with `init` and deinitialize it after success or error.
            pub fn clone(
                allocator: std.mem.Allocator,
                container: *const Type,
                out: *Type,
            ) !void {
                return cloneInto(Self, allocator, container, out);
            }

            /// Initialize `out` with `DestinationST.init` and deinitialize it after success or error.
            pub fn cloneInto(
                comptime DestinationST: type,
                allocator: std.mem.Allocator,
                container: *const Type,
                out: *DestinationST.Type,
            ) !void {
                inline for (fields) |field| {
                    if (comptime isFixedType(field.type)) {
                        try field.type.value.clone(
                            &@field(container, field.name),
                            &@field(out, field.name),
                        );
                    } else {
                        try field.type.value.cloneInto(
                            DestinationST.getFieldType(field.name),
                            allocator,
                            &@field(container, field.name),
                            &@field(out, field.name),
                        );
                    }
                }
            }

            pub fn serializedSize(container: *const Type) usize {
                var i: usize = 0;
                inline for (fields) |field| {
                    if (comptime isFixedType(field.type)) {
                        i += field.type.fixed_size;
                    } else {
                        i += 4 + field.type.value.serializedSize(&@field(container, field.name));
                    }
                }
                return i;
            }

            pub fn toBytes(container: *const Type, out: []u8) usize {
                var fixed_index: usize = 0;
                var variable_index: usize = fixed_end;
                inline for (fields) |field| {
                    if (comptime isFixedType(field.type)) {
                        // write field value
                        fixed_index += field.type.value.toBytes(&@field(container, field.name), out[fixed_index..]);
                    } else {
                        // write offset
                        std.mem.writeInt(u32, out[fixed_index..][0..4], @intCast(variable_index), .little);
                        fixed_index += 4;
                        // write field value
                        variable_index += field.type.value.toBytes(&@field(container, field.name), out[variable_index..]);
                    }
                }
                return variable_index;
            }
        };

        pub const bytes = struct {
            /// Initialize `out` with `init` and deinitialize it after success or error.
            pub fn toValue(allocator: std.mem.Allocator, data: []const u8, out: *Type) !void {
                if (data.len > max_size or data.len < min_size) {
                    return error.InvalidSize;
                }

                const ranges = try fieldRanges(data);

                inline for (fields, 0..) |field, i| {
                    if (comptime isFixedType(field.type)) {
                        try field.type.bytes.toValue(
                            data[ranges[i][0]..ranges[i][1]],
                            &@field(out, field.name),
                        );
                    } else {
                        try field.type.bytes.toValue(
                            allocator,
                            data[ranges[i][0]..ranges[i][1]],
                            &@field(out, field.name),
                        );
                    }
                }
            }

            /// Returns each field's [start, end) byte range in declaration order.
            pub fn fieldRanges(data: []const u8) ![fields.len][2]usize {
                var ranges: [fields.len][2]usize = undefined;
                var offsets: [var_count + 1]u32 = undefined;
                try readVariableOffsets(data, &offsets);

                var fixed_index: usize = 0;
                var variable_index: usize = 0;
                inline for (fields, 0..) |field, i| {
                    if (comptime isFixedType(field.type)) {
                        ranges[i] = [2]usize{ fixed_index, fixed_index + field.type.fixed_size };
                        fixed_index += field.type.fixed_size;
                    } else {
                        ranges[i] = [2]usize{ offsets[variable_index], offsets[variable_index + 1] };
                        variable_index += 1;
                        fixed_index += 4;
                    }
                }

                return ranges;
            }

            fn readVariableOffsets(data: []const u8, offsets: []u32) !void {
                if (data.len < min_size or data.len > max_size or data.len > std.math.maxInt(u32)) return error.InvalidSize;
                var variable_index: usize = 0;
                var fixed_index: usize = 0;
                inline for (fields) |field| {
                    if (comptime isFixedType(field.type)) {
                        fixed_index += field.type.fixed_size;
                    } else {
                        const offset = std.mem.readInt(u32, data[fixed_index..][0..4], .little);
                        if (offset > data.len) {
                            return error.offsetOutOfRange;
                        }
                        if (variable_index == 0) {
                            if (offset != fixed_end) {
                                return error.offsetOutOfRange;
                            }
                        } else {
                            if (offset < offsets[variable_index - 1]) {
                                return error.offsetNotIncreasing;
                            }
                        }

                        offsets[variable_index] = offset;
                        variable_index += 1;
                        fixed_index += 4;
                    }
                }
                // set 1 more at the end of the last variable field so that each variable field can consume 2 offsets
                offsets[variable_index] = @intCast(data.len);
            }

            pub fn validate(data: []const u8) !void {
                if (data.len > max_size or data.len < min_size) {
                    return error.InvalidSize;
                }

                const ranges = try fieldRanges(data);
                inline for (fields, 0..) |field, i| {
                    const start = ranges[i][0];
                    const end = ranges[i][1];
                    try field.type.bytes.validate(data[start..end]);
                }
            }

            pub fn hashTreeRoot(data: []const u8, out: *[32]u8) !void {
                if (data.len > max_size or data.len < min_size) return error.InvalidSize;
                const ranges = try fieldRanges(data);
                var accumulator = try progressive.MerkleAccumulator.init(chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try accumulator.append(&@as([32]u8, @splat(0)));
                    }
                    var chunk: [32]u8 = undefined;
                    try field.type.bytes.hashTreeRoot(data[ranges[i][0]..ranges[i][1]], &chunk);
                    try accumulator.append(&chunk);
                }
                var content_root: [32]u8 = undefined;
                try accumulator.finish(&content_root);
                const active_fields_packed = comptime packActiveFields(active_fields);
                hashOne(out, &content_root, &active_fields_packed);
            }
        };

        pub const tree = struct {
            pub fn default(pool: *Node.Pool) !Node.Id {
                return fromValue(pool, &Self.default_value);
            }

            /// Borrows retained roots indexed by active-field position; the caller keeps its
            /// references. Inactive positions contain zero nodes. `nodes` is overwritten scratch.
            pub fn fromFieldNodes(pool: *Node.Pool, nodes: *[chunk_count]Node.Id) !Node.Id {
                const contents = try progressive.contentsFromNodes(pool, nodes);
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return pool.createBranch(contents, active_fields_node);
            }

            /// Initialize `out` with `init` and deinitialize it after success or error.
            pub fn toValue(allocator: std.mem.Allocator, node: Node.Id, pool: *Node.Pool, out: *Type) !void {
                var it = try progressive.NodeIterator.init(pool, try node.getLeft(pool), chunk_count);
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        _ = (try it.next()).?;
                    }
                    const child = (try it.next()).?;
                    if (comptime isFixedType(field.type)) {
                        try field.type.tree.toValue(child, pool, &@field(out, field.name));
                    } else {
                        try field.type.tree.toValue(allocator, child, pool, &@field(out, field.name));
                    }
                }
                if (try it.next() != null) return error.InvalidLength;
            }

            pub fn serializedSize(node: Node.Id, pool: *Node.Pool) !usize {
                var it = try progressive.NodeIterator.init(pool, try node.getLeft(pool), chunk_count);
                var size: usize = fixed_end;
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        _ = (try it.next()).?;
                    }
                    const child = (try it.next()).?;
                    if (comptime !isFixedType(field.type)) {
                        size = try std.math.add(usize, size, try field.type.tree.serializedSize(child, pool));
                    }
                }
                if (try it.next() != null) return error.InvalidLength;
                return size;
            }

            pub fn toBytes(node: Node.Id, pool: *Node.Pool, out: []u8) !usize {
                if (out.len < fixed_end) return error.InvalidSize;
                var it = try progressive.NodeIterator.init(pool, try node.getLeft(pool), chunk_count);
                var fixed_index: usize = 0;
                var variable_index: usize = fixed_end;
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        _ = (try it.next()).?;
                    }
                    const child = (try it.next()).?;
                    if (comptime isFixedType(field.type)) {
                        const written = try field.type.tree.toBytes(child, pool, out[fixed_index..][0..field.type.fixed_size]);
                        std.debug.assert(written == field.type.fixed_size);
                        fixed_index += written;
                    } else {
                        const size = try field.type.tree.serializedSize(child, pool);
                        const end = try std.math.add(usize, variable_index, size);
                        if (out.len < end) return error.InvalidSize;
                        const offset = std.math.cast(u32, variable_index) orelse return error.Overflow;
                        std.mem.writeInt(u32, out[fixed_index..][0..4], offset, .little);
                        const written = try field.type.tree.toBytes(child, pool, out[variable_index..end]);
                        std.debug.assert(written == size);
                        variable_index = end;
                        fixed_index += 4;
                    }
                }
                if (try it.next() != null) return error.InvalidLength;
                return variable_index;
            }

            pub fn fromBytes(pool: *Node.Pool, data: []const u8) !Node.Id {
                if (data.len > max_size or data.len < min_size) return error.InvalidSize;
                const ranges = try bytes.fieldRanges(data);
                var builder = try progressive.TreeBuilder.init(pool, chunk_count);
                defer builder.deinit();
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try builder.appendOwned(@enumFromInt(0));
                    }
                    try builder.appendOwned(try field.type.tree.fromBytes(pool, data[ranges[i][0]..ranges[i][1]]));
                }
                const contents = try builder.finish();
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return try pool.createBranch(contents, active_fields_node);
            }

            pub fn fromValue(pool: *Node.Pool, container: *const Type) !Node.Id {
                var builder = try progressive.TreeBuilder.init(pool, chunk_count);
                defer builder.deinit();
                inline for (fields, 0..) |field, i| {
                    for (0..comptime inactiveFieldCount(&field_indices, i)) |_| {
                        try builder.appendOwned(@enumFromInt(0));
                    }
                    try builder.appendOwned(try field.type.tree.fromValue(pool, &@field(container, field.name)));
                }
                const contents = try builder.finish();
                errdefer pool.unref(contents);
                const active_fields_packed = comptime packActiveFields(active_fields);
                const active_fields_node = try pool.createLeaf(&active_fields_packed);
                errdefer pool.unref(active_fields_node);
                return try pool.createBranch(contents, active_fields_node);
            }
        };

        pub fn serializeIntoJson(allocator: std.mem.Allocator, writer: anytype, in: *const Type) !void {
            try writer.beginObject();
            inline for (fields) |field| {
                const field_value_ptr = &@field(in, field.name);
                try writer.objectField(field.name);
                if (comptime isFixedType(field.type)) {
                    try field.type.serializeIntoJson(writer, field_value_ptr);
                } else {
                    try field.type.serializeIntoJson(allocator, writer, field_value_ptr);
                }
            }
            try writer.endObject();
        }

        /// Initialize `out` with `init` and deinitialize it after success or error.
        pub fn deserializeFromJson(allocator: std.mem.Allocator, source: *std.json.Scanner, out: *Type) !void {
            // start object token "{"
            switch (try source.next()) {
                .object_begin => {},
                else => return error.InvalidJson,
            }

            inline for (fields) |field| {
                const field_name = switch (try source.next()) {
                    .string => |str| str,
                    else => return error.InvalidJson,
                };
                if (!std.mem.eql(u8, field_name, field.name)) {
                    return error.InvalidJson;
                }

                if (comptime isFixedType(field.type)) {
                    try field.type.deserializeFromJson(
                        source,
                        &@field(out, field.name),
                    );
                } else {
                    try field.type.deserializeFromJson(
                        allocator,
                        source,
                        &@field(out, field.name),
                    );
                }
            }

            // end object token "}"
            switch (try source.next()) {
                .object_end => {},
                else => return error.InvalidJson,
            }
        }

        pub fn getFieldIndex(comptime name: []const u8) usize {
            inline for (fields, 0..) |field, i| {
                if (std.mem.eql(u8, name, field.name)) {
                    return i;
                }
            } else {
                @compileError("field does not exist");
            }
        }

        pub fn hasField(comptime name: []const u8) bool {
            inline for (fields) |field| {
                if (std.mem.eql(u8, name, field.name)) {
                    return true;
                }
            }
            return false;
        }

        pub fn getFieldType(comptime name: []const u8) type {
            @setEvalBranchQuota(100000);
            inline for (fields) |field| {
                if (std.mem.eql(u8, name, field.name)) {
                    return field.type;
                }
            } else {
                @compileError("field does not exist");
            }
        }

        pub fn getFieldGindex(comptime name: []const u8) Gindex {
            const field_i = getFieldIndex(name);
            const field_idx = comptime getActiveFieldIndex(active_fields, field_i);
            const chunk_gindex = comptime progressive.chunkGindex(field_idx);
            return comptime Gindex.concat(&.{ @enumFromInt(2), chunk_gindex });
        }
    };
}

const BoolType = @import("bool.zig").BoolType;
const ByteVectorType = @import("byte_vector.zig").ByteVectorType;

test {
    _ = @import("progressive_container_test.zig");
}
