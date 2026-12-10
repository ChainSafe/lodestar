//! Tests for `container.zig`.

const std = @import("std");
const test_utils = @import("test_utils.zig");
const expectEqualRoots = test_utils.expectEqualRoots;
const expectEqualSerializedAlloc = test_utils.expectEqualSerializedAlloc;
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const Gindex = pmt.Gindex;
const UintType = @import("uint.zig").UintType;
const BoolType = @import("bool.zig").BoolType;
const ByteVectorType = @import("byte_vector.zig").ByteVectorType;
const FixedListType = @import("list.zig").FixedListType;
const FixedVectorType = @import("vector.zig").FixedVectorType;
const proof = pmt.proof;
const TypeTestCase = test_utils.TypeTestCase;
const container = @import("container.zig");
const FixedContainerType = container.FixedContainerType;
const StructContainerType = container.StructContainerType;
const VariableContainerType = container.VariableContainerType;

test "memory_safety: fixed container serialized hashing should reject invalid lengths" {
    const ST = FixedContainerType(struct { flag: BoolType(), count: UintType(64) });
    const encoded = [_]u8{ 1, 0, 0, 0, 0, 0, 0, 0, 0 };
    var root: [32]u8 = undefined;

    for (0..encoded.len) |length| {
        try std.testing.expectError(error.InvalidSize, ST.bytes.hashTreeRoot(encoded[0..length], &root));
    }
    try std.testing.expectError(error.InvalidSize, ST.bytes.hashTreeRoot(&(encoded ++ .{0}), &root));
    try ST.bytes.hashTreeRoot(&encoded, &root);
}

test "memory_safety: variable container serialized hashing should reject invalid lengths" {
    const ST = VariableContainerType(struct {
        flag: BoolType(),
        bytes: FixedListType(UintType(8), 32, .{}),
    });
    const encoded = [_]u8{ 1, 5, 0, 0, 0 };
    var root: [32]u8 = undefined;

    for (0..encoded.len) |length| {
        try std.testing.expectError(error.InvalidSize, ST.bytes.fieldRanges(encoded[0..length]));
        try std.testing.expectError(error.InvalidSize, ST.bytes.hashTreeRoot(encoded[0..length], &root));
    }
    const oversized = encoded ++ @as([33]u8, @splat(0));
    try std.testing.expectError(error.InvalidSize, ST.bytes.fieldRanges(&oversized));
    try std.testing.expectError(error.InvalidSize, ST.bytes.hashTreeRoot(&oversized, &root));
    try ST.bytes.hashTreeRoot(&encoded, &root);
}

test "FixedContainerType - clone, equals, and default_root" {
    const Checkpoint = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
    });
    const CheckpointHex = FixedContainerType(struct {
        epoch: UintType(8),
        root: ByteVectorType(32),
        root_hex: ByteVectorType(64),
    });

    var c: Checkpoint.Type = Checkpoint.default_value;
    var cloned: Checkpoint.Type = undefined;
    try Checkpoint.value.clone(&c, &cloned);
    try std.testing.expect(&cloned != &c);
    try std.testing.expect(Checkpoint.value.equals(&cloned, &c));

    cloned.epoch = 1;
    try std.testing.expect(!Checkpoint.value.equals(&cloned, &c));

    var cloned2: CheckpointHex.Type = undefined;
    cloned2.root_hex = ByteVectorType(64).default_value;
    try Checkpoint.value.clone(&c, &cloned2);
    try std.testing.expectEqual(c.epoch, cloned2.epoch);
    try std.testing.expectEqualSlices(u8, &c.root, &cloned2.root);
    try std.testing.expectEqualSlices(u8, &ByteVectorType(64).default_value, &cloned2.root_hex);

    const DefaultContainer = FixedContainerType(struct {
        a: UintType(64),
        b: UintType(64),
        c: UintType(16),
    });
    var expected_root: [32]u8 = undefined;
    try DefaultContainer.value.hashTreeRoot(&DefaultContainer.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &DefaultContainer.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = std.testing.allocator, .allocator = std.testing.allocator, .pool_size = 1024 });
    defer pool.deinit();
    const node = try DefaultContainer.tree.default(&pool);
    defer pool.unref(node);
    try std.testing.expectEqualSlices(u8, &expected_root, node.getRoot(&pool));
}

test "VariableContainerType - clone, equals, and default_root" {
    const allocator = std.testing.allocator;
    const Field = FixedListType(UintType(8), 32, .{});
    const Foo = VariableContainerType(struct {
        a: Field,
        b: Field,
    });
    var f = Foo.default_value;
    defer Foo.value.deinit(allocator, &f);
    try f.a.append(allocator, 42);
    try f.b.append(allocator, 42);

    var cloned_f = Foo.default_value;
    defer Foo.value.deinit(allocator, &cloned_f);
    try Foo.value.clone(allocator, &f, &cloned_f);
    try std.testing.expect(&cloned_f != &f);
    try expectEqualRoots(Foo, f, cloned_f);
    try expectEqualSerializedAlloc(Foo, allocator, f, cloned_f);
    try std.testing.expect(Foo.value.equals(&cloned_f, &f));

    try cloned_f.a.append(allocator, 99);
    try std.testing.expect(!Foo.value.equals(&cloned_f, &f));

    const Foo2 = VariableContainerType(struct {
        a: Field,
        b: Field,
        c: Field,
    });
    var cloned_f2 = Foo2.default_value;
    defer Foo2.value.deinit(allocator, &cloned_f2);
    try Foo.value.cloneInto(Foo2, allocator, &f, &cloned_f2);
    try std.testing.expectEqualSlices(u8, f.a.items, cloned_f2.a.items);
    try std.testing.expectEqualSlices(u8, f.b.items, cloned_f2.b.items);

    const DefaultContainer = VariableContainerType(struct {
        a: FixedListType(UintType(64), 128, .{}),
        b: UintType(64),
    });
    var expected_root: [32]u8 = undefined;
    try DefaultContainer.value.hashTreeRoot(&DefaultContainer.default_value, &expected_root);
    try std.testing.expectEqualSlices(u8, &expected_root, &DefaultContainer.default_root);

    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1024 });
    defer pool.deinit();
    const node = try DefaultContainer.tree.default(&pool);
    defer pool.unref(node);
    try std.testing.expectEqualSlices(u8, &expected_root, node.getRoot(&pool));
}

test "ContainerType - fixed and variable value, JSON, and tree roundtrip" {
    const allocator = std.testing.allocator;

    const FixedPair = FixedContainerType(struct {
        a: UintType(64),
        b: UintType(64),
    });
    const fixed_pair_cases = [_]TypeTestCase{
        .{
            .id = "empty",
            .serializedHex = "0x00000000000000000000000000000000",
            .json =
            \\{"a":"0","b":"0"}
            ,
            .rootHex = "0xf5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b",
        },
        .{
            .id = "some value",
            .serializedHex = "0x40e2010000000000f1fb090000000000",
            .json =
            \\{"a":"123456","b":"654321"}
            ,
            .rootHex = "0x53b38aff7bf2dd1a49903d07a33509b980c6acc9f2235a45aac342b0a9528c22",
        },
    };
    for (&fixed_pair_cases) |*tc| try test_utils.typeTest(FixedPair).run(allocator, tc);

    const FixedWithBytes = FixedContainerType(struct {
        a: UintType(64),
        b: ByteVectorType(32),
    });
    const fixed_bytes_case = TypeTestCase{
        .id = "uint64 + ByteVector32",
        .serializedHex = "0x40e20100000000000a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a",
        .json =
        \\{"a":"123456","b":"0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"}
        ,
        .rootHex = "0x97b62adf79c823ff07c5e7ba80b912059f6f0f40bad5f267d4747b21eafb7758",
    };
    try test_utils.typeTest(FixedWithBytes).run(allocator, &fixed_bytes_case);

    const VarContainer = VariableContainerType(struct {
        a: FixedListType(UintType(64), 128, .{}),
        b: UintType(64),
    });
    const var_cases = [_]TypeTestCase{
        .{
            .id = "zero",
            .serializedHex = "0x0c0000000000000000000000",
            .json =
            \\{"a":[],"b":"0"}
            ,
            .rootHex = "0xdc3619cbbc5ef0e0a3b38e3ca5d31c2b16868eacb6e4bcf8b4510963354315f5",
        },
        .{
            .id = "some value",
            .serializedHex = "0x0c000000f1fb09000000000040e2010000000000f1fb09000000000040e2010000000000f1fb09000000000040e2010000000000",
            .json =
            \\{"a":["123456","654321","123456","654321","123456"],"b":"654321"}
            ,
            .rootHex = "0x5ff1b92b2fa55eea1a14b26547035b2f5437814b3436172205fa7d6af4091748",
        },
    };
    for (&var_cases) |*tc| try test_utils.typeTest(VarContainer).run(allocator, tc);
}

test "fixed and struct containers share value and byte operations across tree layouts" {
    const Fields = struct { count: UintType(16), active: BoolType() };
    const Plain = FixedContainerType(Fields);
    const Struct = StructContainerType(Fields);
    try std.testing.expect(Plain.value == Struct.value);
    try std.testing.expect(Plain.bytes == Struct.bytes);

    const input: Plain.Type = .{ .count = 0x1234, .active = true };
    const encoded = [_]u8{ 0x34, 0x12, 1 };
    var value_root: [32]u8 = undefined;
    var bytes_root: [32]u8 = undefined;
    try Plain.value.hashTreeRoot(&input, &value_root);
    try Struct.bytes.hashTreeRoot(&encoded, &bytes_root);
    try std.testing.expectEqual(value_root, bytes_root);

    var pool = try Node.Pool.init(.{
        .page_allocator = std.testing.allocator,
        .allocator = std.testing.allocator,
        .pool_size = 16,
    });
    defer pool.deinit();

    const branch = try Plain.tree.fromValue(&pool, &input);
    defer pool.unref(branch);
    const stored = try Struct.tree.fromBytes(&pool, &encoded);
    defer pool.unref(stored);
    try std.testing.expect(branch.getState(&pool).isBranch());
    try std.testing.expect(stored.getState(&pool).isContainerStruct());
    try std.testing.expectEqual(value_root, branch.getRoot(&pool).*);
    try std.testing.expectEqual(value_root, stored.getRoot(&pool).*);
}

// StructContainerType makes the root a `.container_struct` opaque, and
// FixedVectorType(.{.chunked_leaf=true}) builds the field from `.chunked_leaf`
// nodes. A single-proof path descending through the chunked vector crosses
// both opaque kinds — proof traversal materializes each in turn.
test "createSingleProof through StructContainer with chunked_leaf vector field" {
    const allocator = std.testing.allocator;
    const Vec = FixedVectorType(UintType(64), 4096, .{ .chunked_leaf = true });
    const Outer = StructContainerType(struct {
        vec: Vec,
        tag: UintType(64),
    });

    var value: Outer.Type = .{
        .vec = Vec.default_value,
        .tag = 0x1234_5678_9abc_def0,
    };
    for (0..16) |i| value.vec[i] = (@as(u64, @intCast(i)) + 1) *% 0x0101_0101_0101_0101;

    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 8192,
    });
    defer pool.deinit();

    const root = try Outer.tree.fromValue(&pool, &value);
    defer pool.unref(root);

    const gindex = Gindex.fromUint(2048);

    var single_proof = try proof.createSingleProof(allocator, &pool, root, gindex);
    defer single_proof.deinit(allocator);

    var pool2 = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 256,
    });
    defer pool2.deinit();

    const rebuilt = try proof.createNodeFromSingleProof(&pool2, gindex, single_proof.leaf, single_proof.witnesses);
    defer pool2.unref(rebuilt);

    const original = root.getRoot(&pool).*;
    const rebuilt_root = rebuilt.getRoot(&pool2).*;
    try std.testing.expectEqualSlices(u8, &original, &rebuilt_root);
}

// A 1-field StructContainerType has `chunk_depth = 0`, so its `toTree`
// returns the single field's tree directly with no enclosing branch. The
// vector below is sized to exactly one chunked_leaf, so materializing the
// container hands back another opaque node — `materializeIfOpaque` must
// keep materializing until the result is navigable.
test "createSingleProof through single-field StructContainer with chunked_leaf vector" {
    const allocator = std.testing.allocator;
    const ChunkedLeaf = pmt.ChunkedLeaf;
    const Vec = FixedVectorType(UintType(64), ChunkedLeaf.K * 4, .{ .chunked_leaf = true });
    const Outer = StructContainerType(struct {
        only: Vec,
    });

    var value: Outer.Type = .{ .only = Vec.default_value };
    for (0..8) |i| value.only[i] = (@as(u64, @intCast(i)) +% 1) *% 0x7777_7777_7777_7777;

    var pool = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 8192,
    });
    defer pool.deinit();

    const root = try Outer.tree.fromValue(&pool, &value);
    defer pool.unref(root);

    const gindex = Gindex.fromDepth(ChunkedLeaf.k_log2, 0);

    var single_proof = try proof.createSingleProof(allocator, &pool, root, gindex);
    defer single_proof.deinit(allocator);

    var pool2 = try Node.Pool.init(.{
        .page_allocator = allocator,
        .allocator = allocator,
        .pool_size = 256,
    });
    defer pool2.deinit();

    const rebuilt = try proof.createNodeFromSingleProof(&pool2, gindex, single_proof.leaf, single_proof.witnesses);
    defer pool2.unref(rebuilt);

    const original = root.getRoot(&pool).*;
    const rebuilt_root = rebuilt.getRoot(&pool2).*;
    try std.testing.expectEqualSlices(u8, &original, &rebuilt_root);
}
