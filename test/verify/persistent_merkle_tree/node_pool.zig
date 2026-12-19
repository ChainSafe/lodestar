const std = @import("std");
const p = @import("proof");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const max_count = std.math.maxInt(u28);

const prefix = "persistent_merkle_tree.node_pool.";
pub const properties = .{
    p.property(
        prefix ++ "createBranch",
        "A branch holds one reference per child link and releases both on deletion. Failure leaves both children intact.",
        "3 slots, distinct or shared leaves, all u28 counts, full or available",
        createBranch,
    ),
    p.property(
        prefix ++ "setNodeAtDepth",
        "Replacing one leaf shares the untouched subtree. Releasing either root leaves the other tree intact.",
        "depth 2, one zero and three distinct leaves, every leaf position, both release orders",
        setNodeAtDepth,
    ),
    p.property(
        prefix ++ "setNodeRefOverflow",
        "Reference overflow rolls back the update without freeing the replacement or leaking path nodes.",
        "shared depth-2 tree, any index, fresh or retained replacement, saturated branch, sibling or replacement",
        setNodeRefOverflow,
    ),
    p.property(
        prefix ++ "setNodeRollback",
        "A missing path or lack of space leaves the replacement intact and returns all temporary nodes.",
        "depth-2 update on a zero tree, every index, short path or one free slot",
        setNodeRollback,
    ),
    p.property(
        prefix ++ "batchUpdate",
        "A batch publishes both replacements together or rolls back, preserving the original tree and retained inputs.",
        "setNodes and setNodesAtDepth, shared depth-2 tree, every i < j, 0..4 free slots, retained inputs, second count 1 or saturated",
        batchUpdate,
    ),
    p.property(
        prefix ++ "readRange",
        "Bulk reads and iteration return the requested leaves in order. Iteration stops at the end of the tree.",
        "every nonempty contiguous range in a four-leaf tree",
        readRange,
    ),
    p.property(
        prefix ++ "readAcross32Bits",
        "Traversal stops at the last leaf or continues into the next subtree without wrapping the index.",
        "start at 2^32 - 1, iterator at depth 32, iterator and bulk at depth 33, only leaf 2^32 populated when present",
        readAcross32Bits,
    ),
    p.property(
        prefix ++ "depthIterator",
        "A step returns the requested leaf, advances one position and caches the lowest common ancestor of both positions.",
        "depth 33, zero tree and shared tree with alternating leaves, every u32 starting index, one step",
        depthIterator,
    ),
};

fn init(allocator: std.mem.Allocator, comptime slots: u32) Node.Pool {
    return Node.Pool.init(.{ .pool_size = slots, .page_allocator = allocator, .allocator = allocator }) catch unreachable;
}

fn leafWithRefs(pool: *Node.Pool, count: u32) Node.Id {
    const id = pool.createLeaf(&@splat(0)) catch unreachable;
    // Model external owners without making up to 2^28 calls to ref().
    pool.nodes.items(.state)[@backingInt(id)] = Node.State.initInUse(.leaf, count);
    return id;
}

fn createBranch() enum { distinct, shared, left_overflow, right_overflow, shared_overflow, exhausted } {
    const a = p.symbol("a_refs", u32);
    const b = p.symbol("b_refs", u32);
    const shared = p.symbol("shared", u32);
    const full = p.symbol("full", u32);
    p.assume(a <= max_count and b <= max_count and shared <= 1 and full <= 1);

    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 3);
    defer pool.deinit();

    const left = leafWithRefs(&pool, a);
    const other = leafWithRefs(&pool, b);
    const right = if (shared == 1) left else other;
    if (full == 1) _ = pool.createLeaf(&@splat(0)) catch unreachable;

    const used = pool.getNodesInUse();
    const next = pool.next_free_node;
    const left_before = left.getState(&pool);
    const other_before = other.getState(&pool);
    const slots = fba.allocator().dupe(u64, pool.free_slots.words) catch unreachable;
    defer fba.allocator().free(slots);
    const overflow = a == max_count or (if (shared == 1) a == max_count - 1 else b == max_count);

    const parent = pool.createBranch(left, right) catch |err| {
        if (overflow) {
            p.equal("overflow", error.RefCountOverflow, err);
        } else {
            p.equal("no space", 1, full);
            p.equal("exhaustion", error.PoolExhausted, err);
        }
        p.equal("left rollback", left_before, left.getState(&pool));
        p.equal("other rollback", other_before, other.getState(&pool));
        p.equal("allocation rollback", used, pool.getNodesInUse());
        p.equal("free cursor rollback", next, pool.next_free_node);
        p.expect("free set rollback", std.mem.eql(u64, slots, pool.free_slots.words));
        if (!overflow) return .exhausted;
        if (a == max_count) return .left_overflow;
        return if (shared == 1) .shared_overflow else .right_overflow;
    };
    p.expect("both references fit", !overflow);
    p.equal("space available", 0, full);
    p.equal("parent slot", next, parent);
    p.equal("live slots after allocation", used + 1, pool.getNodesInUse());
    p.expect("lazy parent", parent.isBranchLazy(&pool));
    p.equal("unowned parent", 0, parent.getState(&pool).refCount());
    p.equal("left link", left, parent.getLeft(&pool) catch unreachable);
    p.equal("right link", right, parent.getRight(&pool) catch unreachable);
    p.equal("left references", a + 1 + shared, left.getState(&pool).refCount());
    p.equal("other references", b + (1 - shared), other.getState(&pool).refCount());
    pool.unref(parent);
    p.equal("parent released", Node.State.free, parent.getState(&pool));
    const drop_left = a == 0;
    const drop_other = shared == 0 and b == 0;
    p.equal("left after release", if (drop_left) Node.State.free else left_before, left.getState(&pool));
    p.equal("other after release", if (drop_other) Node.State.free else other_before, other.getState(&pool));
    p.equal("live slots", used - @intFromBool(drop_left) - @intFromBool(drop_other), pool.getNodesInUse());
    const first = if (drop_left) left else if (drop_other) other else parent;
    p.equal("reusable slot", first, pool.createLeaf(&@splat(0)) catch unreachable);
    return if (shared == 1) .shared else .distinct;
}

fn setNodeAtDepth() enum { replace_zero, old_first, new_first } {
    const i = p.symbol("index", u32);
    const release_old = p.symbol("release_old", u32);
    p.assume(i < 4 and release_old <= 1);
    switch (i) {
        inline 0...3 => |index| checkUpdate(index, release_old == 1),
        else => unreachable,
    }
    if (i == 0) return .replace_zero;
    return if (release_old == 1) .old_first else .new_first;
}

fn checkUpdate(comptime i: u32, release_old: bool) void {
    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 9);
    defer pool.deinit();

    const zero: Node.Id = @fromBackingInt(0);
    const leaves = [_]Node.Id{
        zero,                                          pool.createLeaf(&@splat(1)) catch unreachable,
        pool.createLeaf(&@splat(2)) catch unreachable, pool.createLeaf(&@splat(3)) catch unreachable,
    };
    const left = pool.createBranch(leaves[0], leaves[1]) catch unreachable;
    const right = pool.createBranch(leaves[2], leaves[3]) catch unreachable;
    const old = pool.createBranch(left, right) catch unreachable;
    pool.ref(old) catch unreachable;
    const replacement = pool.createLeaf(&@splat(4)) catch unreachable;
    const new = old.setNodeAtDepth(&pool, 2, i, replacement) catch unreachable;
    pool.ref(new) catch unreachable;

    var updated = leaves;
    updated[i] = replacement;
    inline for (0..4) |j| {
        const label = std.fmt.comptimePrint("index {d} ", .{j});
        p.equal(label ++ "old path", leaves[j], old.getNodeAtDepth(&pool, 2, j) catch unreachable);
        p.equal(label ++ "new path", updated[j], new.getNodeAtDepth(&pool, 2, j) catch unreachable);
    }
    const shared = if (i < 2) right else left;
    p.equal("untouched subtree", shared, new.getNodeAtDepth(&pool, 1, (i / 2) ^ 1) catch unreachable);
    p.equal("shared ownership", 2, shared.getState(&pool).refCount());

    pool.unref(if (release_old) old else new);
    const survivor = if (release_old) new else old;
    inline for (0..4) |j| {
        const leaf = survivor.getNodeAtDepth(&pool, 2, j) catch unreachable;
        const label = std.fmt.comptimePrint("index {d} ", .{j});
        p.equal(label ++ "surviving path", if (release_old) updated[j] else leaves[j], leaf);
        p.equal(label ++ "reachable leaf or zero", if (leaf == zero) Node.NodeKind.zero else Node.NodeKind.leaf, leaf.getState(&pool).kind());
    }
    p.equal("single owner", 1, shared.getState(&pool).refCount());
    pool.unref(survivor);
    p.equal("no user nodes left", pmt.max_depth, pool.getNodesInUse());
    p.equal("zero still immortal", Node.State.initInUse(.zero, 0), zero.getState(&pool));
    p.equal("first slot reusable", leaves[1], pool.createLeaf(&@splat(0)) catch unreachable);
}

fn sharedTree(pool: *Node.Pool) struct { Node.Id, Node.Id, Node.Id } {
    const leaf = pool.createLeaf(&@splat(1)) catch unreachable;
    const branch = pool.createBranch(leaf, leaf) catch unreachable;
    const root = pool.createBranch(branch, branch) catch unreachable;
    pool.ref(root) catch unreachable;
    return .{ leaf, branch, root };
}

fn setNodeRefOverflow() enum { branch, fresh_left, sibling, replacement } {
    const i = p.symbol("index", u32);
    const full = p.symbol("saturated", u32);
    const retained = p.symbol("retained", u32);
    p.assume(i < 4 and full < 3 and retained <= 1);
    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 6);
    defer pool.deinit();

    const leaf, const branch, const root = sharedTree(&pool);
    const replacement = pool.createLeaf(&@splat(2)) catch unreachable;
    if (retained == 1) pool.ref(replacement) catch unreachable;
    const saturated = switch (full) {
        0 => branch,
        1 => leaf,
        else => replacement,
    };
    pool.nodes.items(.state)[@backingInt(saturated)] = Node.State.initInUse(saturated.getState(&pool).kind(), max_count);

    const ids = [_]Node.Id{ leaf, branch, root, replacement };
    var states: [ids.len]Node.State = undefined;
    inline for (ids, 0..) |id, j| states[j] = id.getState(&pool);
    const slots = fba.allocator().dupe(u64, pool.free_slots.words) catch unreachable;
    defer fba.allocator().free(slots);
    const used = pool.getNodesInUse();
    const next = pool.next_free_node;
    if (root.setNodeAtDepth(&pool, 2, i, replacement)) |_| {
        p.expect("overflow must fail", false);
    } else |err| {
        p.equal("path overflow", error.RefCountOverflow, err);
    }
    inline for (ids, 0..) |id, j| {
        p.equal(std.fmt.comptimePrint("input state {d}", .{j}), states[j], id.getState(&pool));
        p.equal(std.fmt.comptimePrint("original path {d}", .{j}), leaf, root.getNodeAtDepth(&pool, 2, j) catch unreachable);
    }
    p.equal("no orphaned parents", used, pool.getNodesInUse());
    p.expect("free slots restored", std.mem.eql(u64, slots, pool.free_slots.words));
    p.equal("first path slot reusable", next, pool.createLeaf(&@splat(3)) catch unreachable);
    return switch (full) {
        0 => .branch,
        1 => if (retained == 0 and i % 2 == 0) .fresh_left else .sibling,
        else => .replacement,
    };
}

fn setNodeRollback() enum { no_space, too_shallow } {
    const i = p.symbol("index", u32);
    const depth = p.symbol("root_depth", u32);
    p.assume(i < 4 and (depth == 1 or depth == 2));
    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 3);
    defer pool.deinit();

    const root: Node.Id = @fromBackingInt(depth);
    const replacement = pool.createLeaf(&@splat(1)) catch unreachable;
    if (depth == 2) _ = pool.createLeaf(&@splat(2)) catch unreachable;
    const used = pool.getNodesInUse();
    const next = pool.next_free_node;
    if (root.setNodeAtDepth(&pool, 2, i, replacement)) |_| {
        p.expect("must reject unavailable path", false);
    } else |err| {
        p.equal("path error", if (depth == 2) error.PoolExhausted else error.InvalidNode, err);
    }
    p.equal("input still owned by caller", Node.State.initInUse(.leaf, 0), replacement.getState(&pool));
    p.equal("zero unchanged", Node.State.initInUse(.zero, 0), root.getState(&pool));
    p.equal("all path slots returned", used, pool.getNodesInUse());
    p.equal("first slot reused", next, pool.createLeaf(&@splat(0)) catch unreachable);
    return if (depth == 2) .no_space else .too_shallow;
}

const BatchResult = enum { first_allocation, second_allocation, overflow, siblings, separate };

fn batchUpdate() BatchResult {
    const i = p.symbol("first", u32);
    const j = p.symbol("second", u32);
    const free = p.symbol("free", u32);
    const saturated = p.symbol("saturated", u32);
    const gindices = p.symbol("gindices", u32);
    p.assume(i < j and j < 4 and free <= 4 and saturated <= 1 and gindices <= 1);
    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 9);
    defer pool.deinit();

    const leaf, _, const root = sharedTree(&pool);
    const a = leafWithRefs(&pool, 1);
    const b = leafWithRefs(&pool, if (saturated == 1) max_count else 1);
    for (free..4) |_| _ = pool.createLeaf(&@splat(0)) catch unreachable;
    const used = pool.getNodesInUse();
    const slots = fba.allocator().dupe(u64, pool.free_slots.words) catch unreachable;
    defer fba.allocator().free(slots);
    const next = pool.next_free_node;
    const states = fba.allocator().dupe(Node.State, pool.nodes.items(.state)) catch unreachable;
    defer fba.allocator().free(states);

    var updates = [_]Node.Id{ a, b };
    const result = if (gindices == 1)
        root.setNodes(&pool, &.{ pmt.Gindex.fromDepth(2, i), pmt.Gindex.fromDepth(2, j) }, &updates)
    else
        root.setNodesAtDepth(&pool, 2, &.{ i, j }, &updates);
    const siblings = i / 2 == j / 2;
    var outcome: BatchResult = undefined;
    if (result) |new| {
        p.equal("replacement capacity", 0, saturated);
        inline for (0..4) |k| {
            const expected = if (i == k) a else if (j == k) b else leaf;
            p.equal(std.fmt.comptimePrint("batch path {d}", .{k}), expected, new.getNodeAtDepth(&pool, 2, k) catch unreachable);
        }
        outcome = if (siblings) .siblings else .separate;
        pool.unref(new);
    } else |err| {
        if (err == error.PoolExhausted) {
            // The first pass allocates up to the common parent. The second
            // needs at most two slots for the path back to the root.
            const first_path: u32 = if (siblings) 1 else 2;
            p.expect("path slot budget", free < first_path + 2);
            outcome = if (free < first_path) .first_allocation else .second_allocation;
        } else {
            p.equal("batch overflow", error.RefCountOverflow, err);
            p.equal("replacement saturated", 1, saturated);
            outcome = .overflow;
        }
    }
    p.expect("all node states restored", std.mem.eql(Node.State, states, pool.nodes.items(.state)));
    p.equal("next free restored", next, pool.next_free_node);
    inline for (0..4) |k| {
        p.equal(std.fmt.comptimePrint("original path {d}", .{k}), leaf, root.getNodeAtDepth(&pool, 2, k) catch unreachable);
    }
    p.equal("no leaked nodes", used, pool.getNodesInUse());
    p.expect("free slots restored", std.mem.eql(u64, slots, pool.free_slots.words));
    return outcome;
}

fn readRange() enum { bulk, iterator, end } {
    const start = p.symbol("start", u32);
    const length = p.symbol("length", u32);
    const iterator = p.symbol("iterator", u32);
    p.assume(start < 4 and length > 0 and length <= 4 - start and iterator <= 1);
    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 7);
    defer pool.deinit();
    var leaves: [4]Node.Id = undefined;
    for (&leaves) |*id| id.* = pool.createLeaf(&@splat(0)) catch unreachable;
    const left = pool.createBranch(leaves[0], leaves[1]) catch unreachable;
    const right = pool.createBranch(leaves[2], leaves[3]) catch unreachable;
    const root = pool.createBranch(left, right) catch unreachable;
    const zero: Node.Id = @fromBackingInt(0);
    var out: [4]Node.Id = @splat(zero);
    if (iterator == 1) {
        var it = Node.DepthIterator.init(&pool, root, 2, start);
        for (out[0..length]) |*id| id.* = it.next() catch unreachable;
        if (start + length == 4) {
            if (it.next()) |_| {
                p.expect("must stop", false);
            } else |err| {
                p.equal("end", error.InvalidLength, err);
            }
        }
    } else {
        root.getNodesAtDepth(&pool, 2, start, out[0..length]) catch unreachable;
    }
    inline for (0..4) |i| {
        const expected: Node.Id = if (i < length) leaves[start + i] else zero;
        p.equal(std.fmt.comptimePrint("read {d}", .{i}), expected, out[i]);
    }
    pool.unref(root);
    p.equal("no retained path", pmt.max_depth, pool.getNodesInUse());
    if (iterator == 0) return .bulk;
    return if (start + length == 4) .end else .iterator;
}

fn readAcross32Bits() enum { last, iterator, bulk } {
    const mode = p.symbol("mode", u32);
    p.assume(mode < 3);
    var buf: [8192]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), 34);
    defer pool.deinit();

    const start = std.math.maxInt(u32);
    const zero: Node.Id = @fromBackingInt(0);
    if (mode == 0) {
        var it = Node.DepthIterator.init(&pool, @fromBackingInt(32), 32, start);
        p.equal("last leaf", zero, it.next() catch unreachable);
        if (it.next()) |_| {
            p.expect("must stop", false);
        } else |err| p.equal("end", error.InvalidLength, err);
        return .last;
    }

    // Only the first leaf in the right subtree is populated.
    const empty: Node.Id = @fromBackingInt(33);
    const value = pool.createLeafFromUint(17) catch unreachable;
    const root = empty.setNode(&pool, pmt.Gindex.fromUint(3 << 32), value) catch unreachable;
    defer pool.unref(root);
    var out: [2]Node.Id = undefined;
    if (mode == 1) {
        var it = Node.DepthIterator.init(&pool, root, 33, start);
        for (&out) |*id| id.* = it.next() catch unreachable;
    } else root.getNodesAtDepth(&pool, 33, start, &out) catch unreachable;
    p.equal("left end", zero, out[0]);
    p.equal("right start", value, out[1]);
    return if (mode == 1) .iterator else .bulk;
}

fn depthIterator() enum { siblings, across, full_width } {
    const start = p.symbol("start", u32);
    const depth = 33;
    var buf: [8192]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var pool = init(fba.allocator(), depth + 1);
    defer pool.deinit();
    defer p.equal("all branches released", pmt.max_depth, pool.getNodesInUse());

    // Repeating one pair by sharing each subtree makes 2^33 leaves fit in 34 slots.
    const zero: Node.Id = @fromBackingInt(0);
    const odd = pool.createLeaf(&@splat(1)) catch unreachable;
    var branches: [depth]Node.Id = undefined;
    branches[0] = pool.createBranch(zero, odd) catch unreachable;
    for (1..depth) |i| {
        const child = branches[i - 1];
        branches[i] = pool.createBranch(child, child) catch unreachable;
    }
    defer pool.unref(branches[depth - 1]);

    // Incrementing the position flips one bit plus every trailing one.
    const climb: u32 = @as(u32, @ctz(~start)) + 1;
    inline for (.{ false, true }) |alternating| {
        const label = if (alternating) "alternating " else "zero ";
        const root: Node.Id = if (alternating) branches[depth - 1] else @fromBackingInt(depth);
        var it = Node.DepthIterator.init(&pool, root, depth, start);
        const expected = if (alternating and start % 2 == 1) odd else zero;
        p.equal(label ++ "leaf", expected, it.next() catch unreachable);
        p.equal(label ++ "next position", @as(u64, start) + 1, it.index);
        p.equal(label ++ "levels climbed", climb, it.diffi);
        const ancestor: Node.Id = if (alternating) branches[climb - 1] else @fromBackingInt(climb);
        p.equal(label ++ "cached ancestor", ancestor, it.node_id);
    }
    if (climb == depth) return .full_width;
    return if (climb == 1) .siblings else .across;
}
