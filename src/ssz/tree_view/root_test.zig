//! Cross-view tests for `src/ssz/tree_view`:
//! - Serialization: checks that bytes, size, and hash tree root agree between
//!   each value type, its tree view, and the pinned vectors.
//! - Clone: checks isolation, committed reads, uncommitted drops, and
//!   `transfer_cache` across every view type.

const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const hexToBytesComptime = @import("hex").hexToBytesComptime;
const UintType = @import("../type/uint.zig").UintType;
const ByteVectorType = @import("../type/byte_vector.zig").ByteVectorType;
const BitListType = @import("../type/bit_list.zig").BitListType;
const BitVectorType = @import("../type/bit_vector.zig").BitVectorType;
const FixedContainerType = @import("../type/container.zig").FixedContainerType;
const VariableContainerType = @import("../type/container.zig").VariableContainerType;
const FixedVectorType = @import("../type/vector.zig").FixedVectorType;
const FixedListType = @import("../type/list.zig").FixedListType;
const isBasicType = @import("../type/type_kind.zig").isBasicType;

const pool_size = 4096;
const list_limit = 128;

const Uint8 = UintType(8);
const Uint64 = UintType(64);
const Root32 = ByteVectorType(32);
const Pair = FixedContainerType(struct { a: Uint64, b: Uint64 });
const ListU64 = FixedListType(Uint64, list_limit, .{});
const PairWithList = VariableContainerType(struct { a: ListU64, b: Uint64 });

const four_u64_values = [4]u64{ 100000, 200000, 300000, 400000 };
const eight_u8_values = [8]u8{ 1, 2, 3, 4, 5, 6, 7, 8 };
const four_roots = [4][32]u8{ @as([32]u8, @splat(0xaa)), @as([32]u8, @splat(0xbb)), @as([32]u8, @splat(0xcc)), @as([32]u8, @splat(0xdd)) };
const pair_zero: Pair.Type = .{ .a = 0, .b = 0 };
const pair_some: Pair.Type = .{ .a = 123456, .b = 654321 };
const four_pairs = [4]Pair.Type{ pair_zero, pair_some, .{ .a = 234567, .b = 765432 }, .{ .a = 345678, .b = 876543 } };

const four_u64_serialized = hexToBytesComptime(32, "a086010000000000400d030000000000e093040000000000801a060000000000");
const pair_zero_serialized = @as([16]u8, @splat(0));
const pair_some_serialized = hexToBytesComptime(16, "40e2010000000000f1fb090000000000");
const empty_composite_list_root = hexToBytesComptime(32, "96559674a79656e540871e1f39c9b91e152aa8cddb71493e754827c4cc809d57");

// One row per (type, value) pair: the expected serialization and, for most
// rows, the expected hash tree root. Rows with `items` are lists built by
// appending; the rest hold the value literal.
const serialize_cases = blk: {
    @setEvalBranchQuota(100_000);
    break :blk .{
        .{
            .T = FixedVectorType(Uint64, four_u64_values.len, .{}),
            .value = four_u64_values,
            .serialized = &four_u64_serialized,
            .root = four_u64_serialized,
        },
        .{
            .T = FixedVectorType(Uint8, eight_u8_values.len, .{}),
            .value = eight_u8_values,
            .serialized = &eight_u8_values,
        },
        .{
            .T = FixedVectorType(Root32, four_roots.len, .{}),
            .value = four_roots,
            .serialized = &(@as([32]u8, @splat(0xaa)) ++ @as([32]u8, @splat(0xbb)) ++ @as([32]u8, @splat(0xcc)) ++ @as([32]u8, @splat(0xdd))),
        },
        .{
            .T = FixedVectorType(Pair, four_pairs.len, .{}),
            .value = four_pairs,
            .serialized = &hexToBytesComptime(64, "0000000000000000000000000000000040e2010000000000f1fb0900000000004794030000000000f8ad0b00000000004e46050000000000ff5f0d0000000000"),
            .root = hexToBytesComptime(32, "b1a797eb50654748ba239010edccea7b46b55bf740730b700684f48b0c478372"),
        },
        .{
            .T = Pair,
            .value = pair_zero,
            .serialized = &pair_zero_serialized,
            .root = hexToBytesComptime(32, "f5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b"),
        },
        .{
            .T = Pair,
            .value = pair_some,
            .serialized = &pair_some_serialized,
            .root = hexToBytesComptime(32, "53b38aff7bf2dd1a49903d07a33509b980c6acc9f2235a45aac342b0a9528c22"),
        },
        .{
            .T = PairWithList,
            .value = PairWithList.Type{ .a = ListU64.default_value, .b = 0 },
            .serialized = &hexToBytesComptime(12, "0c0000000000000000000000"),
            .root = hexToBytesComptime(32, "dc3619cbbc5ef0e0a3b38e3ca5d31c2b16868eacb6e4bcf8b4510963354315f5"),
        },
        .{
            .T = FixedListType(Uint8, list_limit, .{}),
            .items = &[_]u8{},
            .serialized = &[_]u8{},
            .root = hexToBytesComptime(32, "28ba1834a3a7b657460ce79fa3a1d909ab8828fd557659d4d0554a9bdbc0ec30"),
        },
        .{
            .T = FixedListType(Uint8, list_limit, .{}),
            .items = &[_]u8{ 1, 2, 3, 4 },
            .serialized = &[_]u8{ 1, 2, 3, 4 },
            .root = hexToBytesComptime(32, "bac511d1f641d6b8823200bb4b3cced3bd4720701f18571dff35a5d2a40190fa"),
        },
        .{
            .T = ListU64,
            .items = &[_]u64{},
            .serialized = &[_]u8{},
            .root = hexToBytesComptime(32, "52e2647abc3d0c9d3be0387f3f0d925422c7a4e98cf4489066f0f43281a899f3"),
        },
        .{
            .T = ListU64,
            .items = &four_u64_values,
            .serialized = &four_u64_serialized,
            .root = hexToBytesComptime(32, "d1daef215502b7746e5ff3e8833e399cb249ab3f81d824be60e174ff5633c1bf"),
        },
        .{
            .T = FixedListType(Root32, list_limit, .{}),
            .items = &[_][32]u8{},
            .serialized = &[_]u8{},
            .root = empty_composite_list_root,
        },
        .{
            .T = FixedListType(Root32, list_limit, .{}),
            .items = &[_][32]u8{ @as([32]u8, @splat(0xdd)), @as([32]u8, @splat(0xee)) },
            .serialized = &(@as([32]u8, @splat(0xdd)) ++ @as([32]u8, @splat(0xee))),
            .root = hexToBytesComptime(32, "0cb947377e177f774719ead8d210af9c6461f41baf5b4082f86a3911454831b8"),
        },
        .{
            .T = FixedListType(Pair, list_limit, .{}),
            .items = &[_]Pair.Type{},
            .serialized = &[_]u8{},
            .root = empty_composite_list_root,
        },
        .{
            .T = FixedListType(Pair, list_limit, .{}),
            .items = &[_]Pair.Type{ pair_zero, pair_some },
            .serialized = &(pair_zero_serialized ++ pair_some_serialized),
            .root = hexToBytesComptime(32, "8ff94c10d39ffa84aa937e2a077239c2742cb425a2a161744a3e9876eb3c7210"),
        },
    };
};

// ArrayBasicTreeView.serializedSize returns a plain usize, the other views an
// error union.
fn viewSerializedSize(view: anytype) !usize {
    const size = view.serializedSize();
    return if (@typeInfo(@TypeOf(size)) == .error_union) try size else size;
}

fn expectViewSerializesLikeValue(
    comptime T: type,
    pool: *Node.Pool,
    value: *const T.Type,
    expected_serialized: []const u8,
    expected_root: ?[32]u8,
) !void {
    const allocator = std.testing.allocator;

    const value_size = if (@hasDecl(T, "fixed_size")) T.fixed_size else T.value.serializedSize(value);
    const value_serialized = try allocator.alloc(u8, value_size);
    defer allocator.free(value_serialized);
    _ = T.value.toBytes(value, value_serialized);

    const view = try T.TreeView.init(allocator, pool, try T.tree.fromValue(pool, value));
    defer view.deinit();

    const view_size = try viewSerializedSize(view);
    try std.testing.expectEqual(expected_serialized.len, view_size);
    const view_serialized = try allocator.alloc(u8, view_size);
    defer allocator.free(view_serialized);
    try std.testing.expectEqual(view_size, try view.toBytes(view_serialized));

    try std.testing.expectEqualSlices(u8, expected_serialized, view_serialized);
    try std.testing.expectEqualSlices(u8, value_serialized, view_serialized);

    if (expected_root) |root| {
        var actual_root: [32]u8 = undefined;
        try view.hashTreeRootInto(&actual_root);
        try std.testing.expectEqualSlices(u8, &root, &actual_root);
    }
}

test "TreeView serialize matches the value type and the pinned vectors" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();

    inline for (serialize_cases, 0..) |case, i| {
        const T = case.T;
        errdefer std.debug.print("row {d}: {s}\n", .{ i, @typeName(T) });
        const root: ?[32]u8 = if (@hasField(@TypeOf(case), "root")) case.root else null;
        var value: T.Type = if (@hasField(@TypeOf(case), "items")) T.default_value else case.value;
        defer if (@hasDecl(T.value, "deinit")) T.value.deinit(allocator, &value);
        if (@hasField(@TypeOf(case), "items")) {
            for (case.items) |item| try value.append(allocator, item);
        }
        try expectViewSerializesLikeValue(T, &pool, &value, case.serialized, root);
    }
}

/// Generic clone-contract adapter parameterized by SSZ type, target index/field,
/// and committed/updated values.
fn CloneCase(
    comptime T: type,
    comptime target: anytype,
    comptime initial_val: anytype,
    comptime written_val: anytype,
) type {
    return struct {
        const Type = T;
        const initial = initial_val;
        const written = written_val;
        // A mutable get() of a composite element marks it changed, and clone drops changed
        // entries, so those cases commit before cloning. A basic read must leave the view
        // clean without a commit.
        const read_marks_changed = switch (T.kind) {
            .vector, .list => !isBasicType(T.Element),
            .container => false,
            else => unreachable,
        };

        fn initView(allocator: std.mem.Allocator, pool: *Node.Pool) !*T.TreeView {
            const zero_root = switch (T.kind) {
                // Start lists with 4 zero/default elements so every list case can read/write its target index.
                .list => try T.tree.zeros(pool, 4),
                .vector, .container => try T.tree.fromValue(pool, &T.default_value),
                else => comptime unreachable,
            };
            // We have to setup and re-init on the committed root so the test view
            // starts with a cold cache,
            // otherwise reads in the cache-transfer tests are already cache hits.
            const setup = try T.TreeView.init(allocator, pool, zero_root);
            defer setup.deinit();
            try write(setup, allocator, pool, initial);
            try setup.commit();
            return T.TreeView.init(allocator, pool, setup.getRoot());
        }

        fn write(view: *T.TreeView, allocator: std.mem.Allocator, pool: *Node.Pool, val: @TypeOf(initial)) !void {
            switch (T.kind) {
                .container => try view.set(target, val),
                .vector, .list => if (comptime isBasicType(T.Element)) {
                    try view.set(target, val);
                } else {
                    const elem_root = try T.Element.tree.fromValue(pool, &val);
                    const elem_view = try T.Element.TreeView.init(allocator, pool, elem_root);
                    errdefer elem_view.deinit();
                    try view.set(target, elem_view);
                },
                else => comptime unreachable,
            }
        }

        fn read(view: *T.TreeView, pool: *Node.Pool) !@TypeOf(initial) {
            return switch (T.kind) {
                .container => try view.get(target),
                .vector, .list => if (comptime isBasicType(T.Element))
                    try view.get(target)
                else blk: {
                    const elem_view = try view.get(target);
                    var out: T.Element.Type = undefined;
                    try T.Element.tree.toValue(elem_view.getRoot(), pool, &out);
                    break :blk out;
                },
                else => comptime unreachable,
            };
        }

        fn cachedChildren(view: *T.TreeView) usize {
            return switch (T.kind) {
                .container => blk: {
                    var count: usize = 0;
                    inline for (view.child_data) |entry| count += @intFromBool(entry != null);
                    break :blk count;
                },
                .vector, .list => if (comptime T.Element.kind == .bool)
                    view.data.state.children_nodes.count()
                else if (comptime isBasicType(T.Element))
                    view.chunks.state.children_nodes.count()
                else
                    view.chunks.children_data.count(),
                else => comptime unreachable,
            };
        }
    };
}

const clone_cases = .{
    CloneCase(FixedVectorType(UintType(16), 4, .{}), 1, @as(u16, 2), @as(u16, 9)),
    CloneCase(FixedVectorType(Pair, 2, .{}), 1, pair_some, four_pairs[2]),
    CloneCase(BitListType(64), 2, true, false),
    CloneCase(BitVectorType(44), 2, true, false),
    CloneCase(Pair, "a", @as(u64, 2), @as(u64, 9)),
    CloneCase(FixedListType(UintType(32), 16, .{}), 1, @as(u32, 2), @as(u32, 9)),
    CloneCase(FixedListType(Pair, 16, .{}), 0, pair_some, four_pairs[2]),
};

fn expectCloneWriteIsolated(comptime Case: type) !void {
    errdefer std.debug.print("case: {s}\n", .{@typeName(Case.Type)});
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();
    const source = try Case.initView(allocator, &pool);
    defer source.deinit();
    const cloned = try source.clone(.{});
    defer cloned.deinit();

    try Case.write(cloned, allocator, &pool, Case.written);
    try cloned.commit();

    try std.testing.expectEqual(Case.initial, try Case.read(source, &pool));
    try std.testing.expectEqual(Case.written, try Case.read(cloned, &pool));
}

fn expectCloneReadsCommittedWrite(comptime Case: type) !void {
    errdefer std.debug.print("case: {s}\n", .{@typeName(Case.Type)});
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();
    const source = try Case.initView(allocator, &pool);
    defer source.deinit();

    try Case.write(source, allocator, &pool, Case.written);
    try source.commit();
    const cloned = try source.clone(.{});
    defer cloned.deinit();

    try std.testing.expectEqual(Case.written, try Case.read(cloned, &pool));
}

fn expectCloneDropsUncommittedWrite(comptime Case: type) !void {
    errdefer std.debug.print("case: {s}\n", .{@typeName(Case.Type)});
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();
    const source = try Case.initView(allocator, &pool);
    defer source.deinit();

    try Case.write(source, allocator, &pool, Case.written);
    try std.testing.expectEqual(Case.written, try Case.read(source, &pool));
    const cloned = try source.clone(.{});
    defer cloned.deinit();

    try std.testing.expectEqual(Case.initial, try Case.read(source, &pool));
    try std.testing.expectEqual(Case.initial, try Case.read(cloned, &pool));
}

fn expectCloneWithoutCacheTransfer(comptime Case: type) !void {
    errdefer std.debug.print("case: {s}\n", .{@typeName(Case.Type)});
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();
    const source = try Case.initView(allocator, &pool);
    defer source.deinit();

    _ = try Case.read(source, &pool);
    if (Case.read_marks_changed) try source.commit();
    try std.testing.expect(Case.cachedChildren(source) > 0);
    const cloned = try source.clone(.{ .transfer_cache = false });
    defer cloned.deinit();

    try std.testing.expect(Case.cachedChildren(source) > 0);
    try std.testing.expectEqual(@as(usize, 0), Case.cachedChildren(cloned));
}

fn expectCloneTransfersCache(comptime Case: type) !void {
    errdefer std.debug.print("case: {s}\n", .{@typeName(Case.Type)});
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = pool_size });
    defer pool.deinit();
    const source = try Case.initView(allocator, &pool);
    defer source.deinit();

    _ = try Case.read(source, &pool);
    if (Case.read_marks_changed) try source.commit();
    try std.testing.expect(Case.cachedChildren(source) > 0);
    const cloned = try source.clone(.{});
    defer cloned.deinit();

    try std.testing.expectEqual(@as(usize, 0), Case.cachedChildren(source));
    try std.testing.expect(Case.cachedChildren(cloned) > 0);
}

test "TreeView clone isolates updates, reads committed state, drops uncommitted changes, and honors transfer_cache" {
    inline for (clone_cases) |Case| {
        try expectCloneWriteIsolated(Case);
        try expectCloneReadsCommittedWrite(Case);
        try expectCloneDropsUncommittedWrite(Case);
        try expectCloneWithoutCacheTransfer(Case);
        try expectCloneTransfersCache(Case);
    }
}
