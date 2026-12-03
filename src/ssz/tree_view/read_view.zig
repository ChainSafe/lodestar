//! Borrowed read-only views for reader threads.
//!
//! A `ReadView` is a `{pool, root}` pair that walks a tree published by `Snapshots` with the
//! `*Shared` node accessors. It never allocates, refs, caches or writes to the pool, so it is
//! valid exactly as long as the reader keeps the root pinned: every view and every pointer it
//! returns dies at `Snapshots.release`. A published tree is fully hashed and never changes, so
//! a view needs no invalidation and lengths read once stay correct.

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const Gindex = pmt.Gindex;
const ChunkedLeaf = pmt.ChunkedLeaf;
const type_root = @import("../type/root.zig");
const isBasicType = @import("../type/type_kind.zig").isBasicType;

pub const Error = Node.Error || error{ LazyRoot, IndexOutOfBounds };

/// The read view type for `ST`.
pub fn ReadView(comptime ST: type) type {
    return switch (ST.kind) {
        .container => if (@hasDecl(ST, "WrappedT")) StructContainerReadView(ST) else ContainerReadView(ST),
        .list, .vector => if (isBasicType(ST.Element)) ArrayBasicReadView(ST) else ArrayCompositeReadView(ST),
        else => @compileError("ReadView does not support " ++ @tagName(ST.kind) ++ " yet"),
    };
}

/// What reading `ST` from a parent returns: the value for a basic type, else a child view.
pub fn ReadResult(comptime ST: type) type {
    return if (isBasicType(ST)) ST.Type else ReadView(ST);
}

fn readAt(comptime ST: type, pool: *const Node.Pool, root: Node.Id, gindex: Gindex) Error!ReadResult(ST) {
    const node = try root.getNodeShared(pool, gindex);
    if (comptime isBasicType(ST)) return readBasic(ST, try node.getRootShared(pool), 0);
    return .{ .pool = pool, .root = node };
}

fn readBasic(comptime ST: type, chunk: *const [32]u8, offset: usize) ST.Type {
    return switch (ST.kind) {
        .uint => std.mem.readInt(ST.Type, chunk[offset..][0..ST.fixed_size], .little),
        .bool => chunk[offset] != 0,
        else => comptime unreachable,
    };
}

fn ContainerReadView(comptime ST: type) type {
    return struct {
        pool: *const Node.Pool,
        root: Node.Id,

        pub const SszType = ST;
        const Self = @This();

        pub fn init(pool: *const Node.Pool, root: Node.Id) Self {
            return .{ .pool = pool, .root = root };
        }

        pub fn get(self: Self, comptime field_name: []const u8) Error!ReadResult(ST.getFieldType(field_name)) {
            const gindex = comptime blk: {
                @setEvalBranchQuota(100_000);
                break :blk ST.getFieldGindex(field_name);
            };
            return readAt(ST.getFieldType(field_name), self.pool, self.root, gindex);
        }

        pub fn hashTreeRoot(self: Self) Error!*const [32]u8 {
            return self.root.getRootShared(self.pool);
        }
    };
}

fn StructContainerReadView(comptime ST: type) type {
    return struct {
        pool: *const Node.Pool,
        root: Node.Id,

        pub const SszType = ST;
        const Self = @This();

        pub fn init(pool: *const Node.Pool, root: Node.Id) Self {
            return .{ .pool = pool, .root = root };
        }

        /// The whole struct, without copying. Valid until the reader releases its pin.
        pub fn value(self: Self) Error!*const ST.Type {
            const wrapped = try self.root.getStructPtrShared(self.pool, ST.WrappedT);
            return &wrapped.value;
        }

        pub fn get(self: Self, comptime field_name: []const u8) Error!@FieldType(ST.Type, field_name) {
            return @field((try self.value()).*, field_name);
        }

        pub fn hashTreeRoot(self: Self) Error!*const [32]u8 {
            return self.root.getRootShared(self.pool);
        }
    };
}

/// Data subtree gindex of element chunk `chunk_index`: a list keeps its data under the left child
/// of its root and its length under the right child, a vector keeps the data at its root.
fn dataGindex(comptime ST: type, comptime depth: u8, chunk_index: usize) Gindex {
    const data_depth: pmt.Depth = if (ST.kind == .list) depth + 1 else depth;
    return Gindex.fromDepth(data_depth, chunk_index);
}

fn readLength(comptime ST: type, pool: *const Node.Pool, root: Node.Id) Error!usize {
    if (ST.kind == .vector) return ST.length;
    const node = try root.getNodeShared(pool, Gindex.fromUint(3));
    const chunk = try node.getRootShared(pool);
    return std.math.cast(usize, std.mem.readInt(u64, chunk[0..8], .little)) orelse error.IndexOutOfBounds;
}

fn ArrayBasicReadView(comptime ST: type) type {
    if (ST.Element.kind == .bool) @compileError("ReadView does not support bit lists and bit vectors yet");
    const items_per_chunk = type_root.itemsPerChunk(ST.Element);
    const use_chunked_leaf = @hasDecl(ST, "use_chunked_leaf") and ST.use_chunked_leaf;

    return struct {
        pool: *const Node.Pool,
        root: Node.Id,

        pub const SszType = ST;
        const Self = @This();

        pub fn init(pool: *const Node.Pool, root: Node.Id) Self {
            return .{ .pool = pool, .root = root };
        }

        pub fn length(self: Self) Error!usize {
            return readLength(ST, self.pool, self.root);
        }

        pub fn get(self: Self, index: usize) Error!ST.Element.Type {
            if (index >= try self.length()) return error.IndexOutOfBounds;
            const chunk_index = index / items_per_chunk;
            const offset = (index % items_per_chunk) * ST.Element.fixed_size;
            return readBasic(ST.Element, try self.chunk(chunk_index), offset);
        }

        fn chunk(self: Self, chunk_index: usize) Error!*const [32]u8 {
            if (comptime use_chunked_leaf) {
                const gindex = dataGindex(ST, ST.chunk_depth - ChunkedLeaf.k_log2, chunk_index / ChunkedLeaf.K);
                const node = try self.root.getNodeShared(self.pool, gindex);
                const chunks = try node.getChunkedLeafChunksShared(self.pool);
                return &chunks[chunk_index % ChunkedLeaf.K];
            }
            const node = try self.root.getNodeShared(self.pool, dataGindex(ST, ST.chunk_depth, chunk_index));
            return node.getRootShared(self.pool);
        }

        pub fn hashTreeRoot(self: Self) Error!*const [32]u8 {
            return self.root.getRootShared(self.pool);
        }
    };
}

fn ArrayCompositeReadView(comptime ST: type) type {
    return struct {
        pool: *const Node.Pool,
        root: Node.Id,

        pub const SszType = ST;
        const Self = @This();

        pub fn init(pool: *const Node.Pool, root: Node.Id) Self {
            return .{ .pool = pool, .root = root };
        }

        pub fn length(self: Self) Error!usize {
            return readLength(ST, self.pool, self.root);
        }

        pub fn get(self: Self, index: usize) Error!ReadView(ST.Element) {
            if (index >= try self.length()) return error.IndexOutOfBounds;
            return readAt(ST.Element, self.pool, self.root, dataGindex(ST, ST.chunk_depth, index));
        }

        pub fn hashTreeRoot(self: Self) Error!*const [32]u8 {
            return self.root.getRootShared(self.pool);
        }
    };
}

test {
    _ = @import("read_view_test.zig");
}
