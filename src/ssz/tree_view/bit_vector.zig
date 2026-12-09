const std = @import("std");
const Allocator = std.mem.Allocator;

const hashing = @import("hashing");
const Depth = hashing.Depth;

const Node = @import("persistent_merkle_tree").Node;

const BitArray = @import("bit_array.zig").BitArray;
const Constructors = @import("utils/constructors.zig").Constructors;
const assertTreeViewType = @import("utils/assert.zig").assertTreeViewType;
const CloneOpts = @import("utils/clone_opts.zig").CloneOpts;

pub fn BitVectorTreeView(comptime ST: type) type {
    comptime {
        if (ST.kind != .vector) {
            @compileError("BitVectorTreeView can only be used with Vector types");
        }
        if (!@hasDecl(ST, "Element") or ST.Element.kind != .bool) {
            @compileError("BitVectorTreeView can only be used with BitVector (Vector of bool)");
        }
    }

    const TreeView = struct {
        allocator: Allocator,
        data: BitOps,

        pub const SszType = ST;
        pub const Element = bool;
        pub const length = ST.length;

        const Self = @This();

        const chunk_depth: Depth = @intCast(ST.chunk_depth);
        const BitOps = BitArray(chunk_depth);

        pub const fromBytes = Constructors(Self).fromBytes;
        pub const fromValue = Constructors(Self).fromValue;

        pub fn init(allocator: Allocator, pool: *Node.Pool, root: Node.Id) !*Self {
            const ptr = try allocator.create(Self);
            errdefer allocator.destroy(ptr);

            try BitOps.init(&ptr.data, allocator, pool, root);
            ptr.allocator = allocator;
            return ptr;
        }

        pub fn clone(self: *Self, opts: CloneOpts) !*Self {
            const ptr = try self.allocator.create(Self);
            errdefer self.allocator.destroy(ptr);

            try self.data.clone(opts, &ptr.data);
            ptr.allocator = self.allocator;
            return ptr;
        }

        pub fn deinit(self: *Self) void {
            self.data.deinit();
            self.allocator.destroy(self);
        }

        pub fn commit(self: *Self) !void {
            try self.data.commit();
        }

        pub fn clearCache(self: *Self) void {
            self.data.clearCache();
        }

        pub fn hashTreeRoot(self: *Self) !*const [32]u8 {
            try self.commit();
            return self.data.state.root.getRoot(self.data.state.pool);
        }

        pub fn hashTreeRootInto(self: *Self, out: *[32]u8) !void {
            out.* = (try self.hashTreeRoot()).*;
        }

        pub fn getRoot(self: *const Self) Node.Id {
            return self.data.state.root;
        }

        pub fn get(self: *Self, index: usize) !Element {
            return try self.data.get(index, length);
        }

        pub fn set(self: *Self, index: usize, value: Element) !void {
            return try self.data.set(index, value, length);
        }

        pub fn toValue(self: *Self, _: Allocator, out: *ST.Type) !void {
            try self.commit();
            try ST.tree.toValue(self.data.state.root, self.data.state.pool, out);
        }

        pub fn toBytes(self: *Self, out: []u8) !usize {
            try self.commit();
            return ST.tree.toBytes(self.data.state.root, self.data.state.pool, out);
        }

        pub fn serializedSize(_: *const Self) !usize {
            return ST.fixed_size;
        }

        /// Caller must free the returned slice.
        pub fn toBoolArray(self: *Self, allocator: Allocator) ![]bool {
            const values = try allocator.alloc(bool, length);
            errdefer allocator.free(values);
            try self.toBoolArrayInto(values);
            return values;
        }

        pub fn toBoolArrayInto(self: *Self, out: []bool) !void {
            try self.data.fillBools(out, length);
        }
    };

    assertTreeViewType(TreeView);
    return TreeView;
}

test {
    _ = @import("bit_vector_test.zig");
}
