//! Runs the `ssz_gindex`, `proof` and `multiproof` fixtures. The generated test resolves each
//! fixture path with `ssz.getPathGindex` at compile time and passes the result in, so a case checks
//! the path resolution, the node the library reads off its own tree, and the proof it builds,
//! each against the fixture.

const std = @import("std");
const hex = @import("hex");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const Gindex = pmt.Gindex;
const proof = pmt.proof;
const expectInvalid = @import("json_test_case.zig").expectInvalid;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

fn loadFixture(arena: Allocator, file: []const u8) !std.json.ObjectMap {
    const content = try std.Io.Dir.cwd().readFileAlloc(std.testing.io, file, arena, .limited(16 * 1024 * 1024));
    const parsed = try std.json.parseFromSliceLeaky(Value, arena, content, .{ .parse_numbers = false });
    return parsed.object;
}

fn parseGindex(json: Value) !Gindex {
    return Gindex.fromUint(try std.fmt.parseInt(Gindex.Uint, json.string, 10));
}

fn parseNode(json: Value) ![32]u8 {
    var node: [32]u8 = undefined;
    if (!hex.hasOxPrefix(json.string)) return error.InvalidFixture;
    const written = try std.fmt.hexToBytes(&node, json.string[2..]);
    if (written.len != node.len) return error.InvalidFixture;
    return node;
}

fn parseNodes(arena: Allocator, json: Value) ![][32]u8 {
    const nodes = try arena.alloc([32]u8, json.array.items.len);
    for (nodes, json.array.items) |*node, item| node.* = try parseNode(item);
    return nodes;
}

fn decodeHex(arena: Allocator, encoded: []const u8) ![]u8 {
    const bytes = try arena.alloc(u8, hex.hexByteLen(encoded));
    return hex.hexToBytes(bytes, encoded);
}

/// Decodes the fixture's subject into a tree rooted at the fixture's `root`. The caller owns one
/// reference to the returned node.
fn loadTree(comptime ST: type, arena: Allocator, pool: *Node.Pool, fixture: std.json.ObjectMap) !Node.Id {
    const node = try ST.tree.deserializeFromBytes(pool, try decodeHex(arena, fixture.get("serialized").?.string));
    errdefer pool.unref(node);
    try std.testing.expectEqualSlices(u8, &try parseNode(fixture.get("root").?), node.getRoot(pool));
    return node;
}

/// A rebuilt tree that disagrees with the fixture root is a refusal, as is an error.
fn expectRebuildRefused(pool: *Node.Pool, root: [32]u8, rebuilt: anyerror!Node.Id) !void {
    const node = rebuilt catch |err| return expectInvalid(err);
    defer pool.unref(node);
    try std.testing.expect(!std.mem.eql(u8, &root, node.getRoot(pool)));
}

pub fn runGindex(backing_allocator: Allocator, file: []const u8, gindex: Gindex) !void {
    var arena = std.heap.ArenaAllocator.init(backing_allocator);
    defer arena.deinit();
    const fixture = try loadFixture(arena.allocator(), file);
    try std.testing.expect(fixture.get("valid").?.bool);
    try std.testing.expectEqual(try parseGindex(fixture.get("gindex").?), gindex);
}

pub fn runSingle(comptime ST: type, backing_allocator: Allocator, file: []const u8, gindex: Gindex) !void {
    var arena_state = std.heap.ArenaAllocator.init(backing_allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const fixture = try loadFixture(arena, file);
    const valid = fixture.get("valid").?.bool;

    var pool = try Node.Pool.init(.{ .allocator = backing_allocator, .page_allocator = backing_allocator, .pool_size = 100_000 });
    defer pool.deinit();
    const tree = try loadTree(ST, arena, &pool, fixture);
    defer pool.unref(tree);
    const root = try parseNode(fixture.get("root").?);
    try std.testing.expectEqual(try parseGindex(fixture.get("index").?), gindex);

    const leaf_json = fixture.get("leaf") orelse {
        // No leaf: the value's tree holds no node at the index, so reading one must fail.
        try std.testing.expect(!valid);
        if (proof.createSingleProof(arena, &pool, tree, gindex)) |_| {
            return error.ExpectedInvalidProof;
        } else |err| return expectInvalid(err);
    };
    const leaf = try parseNode(leaf_json);
    const branch = try parseNodes(arena, fixture.get("branch").?);

    if (!valid) {
        return expectRebuildRefused(&pool, root, proof.createNodeFromSingleProof(&pool, gindex, leaf, branch));
    }
    var single = try proof.createSingleProof(arena, &pool, tree, gindex);
    defer single.deinit(arena);
    try std.testing.expectEqualSlices(u8, &leaf, &single.leaf);
    try std.testing.expectEqualSlices([32]u8, branch, single.witnesses);

    const rebuilt = try proof.createNodeFromSingleProof(&pool, gindex, leaf, branch);
    defer pool.unref(rebuilt);
    try std.testing.expectEqualSlices(u8, &root, rebuilt.getRoot(&pool));
}

pub fn runMulti(comptime ST: type, backing_allocator: Allocator, file: []const u8, gindices: []const Gindex) !void {
    var arena_state = std.heap.ArenaAllocator.init(backing_allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const fixture = try loadFixture(arena, file);

    var pool = try Node.Pool.init(.{ .allocator = backing_allocator, .page_allocator = backing_allocator, .pool_size = 100_000 });
    defer pool.deinit();
    const tree = try loadTree(ST, arena, &pool, fixture);
    defer pool.unref(tree);
    const root = try parseNode(fixture.get("root").?);

    const indices = fixture.get("indices").?.array.items;
    try std.testing.expectEqual(indices.len, gindices.len);
    for (indices, gindices) |index, gindex| try std.testing.expectEqual(try parseGindex(index), gindex);
    const leaves = try parseNodes(arena, fixture.get("leaves").?);
    const witnesses = try parseNodes(arena, fixture.get("proof").?);

    if (!fixture.get("valid").?.bool) {
        return expectRebuildRefused(&pool, root, proof.createNodeFromMultiProof(arena, &pool, gindices, leaves, witnesses));
    }
    const helpers = try proof.getHelperIndices(arena, gindices);
    const expected_helpers = fixture.get("helperIndices").?.array.items;
    try std.testing.expectEqual(expected_helpers.len, helpers.len);
    for (expected_helpers, helpers) |expected, helper| try std.testing.expectEqual(try parseGindex(expected), helper);

    var multi = try proof.createMultiProof(arena, &pool, tree, gindices);
    defer multi.deinit(arena);
    try std.testing.expectEqualSlices([32]u8, leaves, multi.leaves);
    try std.testing.expectEqualSlices([32]u8, witnesses, multi.witnesses);

    const rebuilt = try proof.createNodeFromMultiProof(arena, &pool, gindices, leaves, witnesses);
    defer pool.unref(rebuilt);
    try std.testing.expectEqualSlices(u8, &root, rebuilt.getRoot(&pool));
}
