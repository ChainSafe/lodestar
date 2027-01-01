const std = @import("std");
const p = @import("proof");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const ssz = @import("ssz");
const List = ssz.FixedListType(ssz.UintType(64), 8, .{});
// Use the list's actual cache type. The test starts at staged nodes, before hashing.
const TreeViewState = @FieldType(@FieldType(List.TreeView, "chunks"), "state");

pub const properties = .{
    p.property(
        "ssz.tree_view.commitNodes",
        "A commit publishes the new length and data together or preserves both pending writes for retry.",
        "append to four u64s, retained snapshot, either staging order, 0..3 free slots, possible allocation failure then retry",
        commitNodes,
    ),
    p.property(
        "ssz.tree_view.clone",
        "A clone sees only committed data. Transferring the cache discards pending writes on the source.",
        "two cached vector chunks, all dirty masks, both cache modes and release orders, allocation failure then retry",
        clone,
    ),
};

fn commitNodes() enum { published, out_of_memory, before_first, after_first } {
    const free = p.symbol("free", u32);
    const reversed = p.symbol("reversed", u32);
    const oom = p.symbol("oom", u32);
    p.assume(free <= 3 and reversed <= 1 and oom <= 1);
    var buf: [8192]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    const allocator = fba.allocator();
    var pool = Node.Pool.init(.{ .pool_size = 9, .allocator = allocator, .page_allocator = allocator }) catch unreachable;
    defer pool.deinit();
    var failing = std.testing.FailingAllocator.init(allocator, .{});
    defer p.equal("balanced allocations", failing.allocated_bytes, failing.freed_bytes);
    defer p.equal("balanced refs", pmt.max_depth, pool.getNodesInUse());

    const zero: Node.Id = @fromBackingInt(0);
    const first = pool.createLeaf(&@splat(1)) catch unreachable;
    const data = pool.createBranch(first, zero) catch unreachable;
    const four = pool.createLeafFromUint(4) catch unreachable;
    const old = pool.createBranch(data, four) catch unreachable;
    pool.ref(old) catch unreachable;
    defer pool.unref(old);

    var view: TreeViewState = undefined;
    view.init(failing.allocator(), &pool, old) catch unreachable;
    defer view.deinit();
    const length: pmt.Gindex = @fromBackingInt(3);
    const original: pmt.Gindex = @fromBackingInt(4);
    const next: pmt.Gindex = @fromBackingInt(5);
    _ = view.getChildNode(original) catch unreachable;
    const five = pool.createLeafFromUint(5) catch unreachable;
    const chunk = pool.createLeafFromUint(17) catch unreachable;
    if (reversed == 1) view.setChildNode(next, chunk) catch unreachable;
    view.setChildNode(length, five) catch unreachable;
    if (reversed == 0) view.setChildNode(next, chunk) catch unreachable;

    var filler: [3]Node.Id = undefined;
    pool.alloc(filler[free..]) catch unreachable;
    if (oom == 1) failing.fail_index = failing.alloc_index;
    const failed = if (view.commitNodes()) |_| false else |err| blk: {
        p.equal("commit error", if (oom == 1) error.OutOfMemory else error.PoolExhausted, err);
        p.equal("old root", old, view.root);
        p.equal("both dirty", 2, view.changed.count());
        p.expect("retry keys", view.changed.contains(length) and view.changed.contains(next));
        p.equal("pending length", five, view.children_nodes.get(length));
        p.equal("pending data", chunk, view.children_nodes.get(next));
        p.equal("unowned length", Node.State.initInUse(.leaf, 0), five.getState(&pool));
        p.equal("unowned data", Node.State.initInUse(.leaf, 0), chunk.getState(&pool));
        break :blk true;
    };
    p.equal("insufficient space", oom == 1 or free < 3, failed);
    pool.free(filler[free..]);
    failing.fail_index = std.math.maxInt(usize);
    if (failed) view.commitNodes() catch unreachable;

    p.equal("clean", 0, view.changed.count());
    p.equal("view owns root", Node.State.initInUse(.branch, 1), view.root.getState(&pool));
    p.equal("snapshot owns old root", Node.State.initInUse(.branch, 1), old.getState(&pool));
    p.equal("shared first chunk", Node.State.initInUse(.leaf, 2), first.getState(&pool));
    p.equal("owned length", Node.State.initInUse(.leaf, 1), five.getState(&pool));
    p.equal("owned data", Node.State.initInUse(.leaf, 1), chunk.getState(&pool));
    const published = view.root;
    failing.fail_index = failing.alloc_index;
    view.commitNodes() catch unreachable;
    p.equal("idempotent commit", published, view.root);
    p.equal("new length", five, view.root.getNode(&pool, length) catch unreachable);
    p.equal("new data", chunk, view.root.getNode(&pool, next) catch unreachable);
    p.equal("first chunk", first, view.root.getNode(&pool, original) catch unreachable);
    p.equal("old length", four, old.getNode(&pool, length) catch unreachable);
    p.equal("old data", zero, old.getNode(&pool, next) catch unreachable);
    p.equal("old first chunk", first, old.getNode(&pool, original) catch unreachable);
    p.equal("cached original", first, view.children_nodes.get(original));
    p.equal("cached length", five, view.children_nodes.get(length));
    p.equal("cached data", chunk, view.children_nodes.get(next));
    if (oom == 1) return .out_of_memory;
    if (free == 0) return .before_first;
    return if (failed) .after_first else .published;
}

fn clone() enum { clean, kept, transferred, discarded } {
    const dirty = p.symbol("dirty", u32);
    const transfer = p.symbol("transfer", u32);
    const release_source = p.symbol("release_source", u32);
    p.assume(dirty < 4 and transfer <= 1 and release_source <= 1);
    var buf: [8192]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    const allocator = fba.allocator();
    var pool = Node.Pool.init(.{ .pool_size = 7, .allocator = allocator, .page_allocator = allocator }) catch unreachable;
    defer pool.deinit();
    var failing = std.testing.FailingAllocator.init(allocator, .{});
    defer p.equal("balanced allocations", failing.allocated_bytes, failing.freed_bytes);
    defer p.equal("balanced refs", pmt.max_depth, pool.getNodesInUse());

    const Vector = ssz.FixedVectorType(ssz.UintType(64), 8, .{});
    const nodes = [_]Node.Id{ pool.createLeaf(&@splat(1)) catch unreachable, pool.createLeaf(&@splat(2)) catch unreachable };
    const root = pool.createBranch(nodes[0], nodes[1]) catch unreachable;
    const source = Vector.TreeView.init(failing.allocator(), &pool, root) catch unreachable;
    const src = &source.chunks.state;
    var pending = nodes;
    inline for (0..2) |i| {
        const key = pmt.Gindex.fromDepth(1, i);
        _ = src.getChildNode(key) catch unreachable;
        if (dirty & (1 << i) != 0) {
            pending[i] = pool.createLeaf(&@splat(3 + i)) catch unreachable;
            src.setChildNode(key, pending[i]) catch unreachable;
        }
    }

    const options: ssz.CloneOpts = .{ .transfer_cache = transfer == 1 };
    failing.fail_index = failing.alloc_index;
    if (source.clone(options)) |_| {
        p.expect("injected failure", false);
    } else |err| {
        p.equal("clone error", error.OutOfMemory, err);
    }
    failing.fail_index = std.math.maxInt(usize);
    p.equal("sole owner after failure", 1, root.getState(&pool).refCount());
    p.equal("dirty count after failure", @popCount(dirty), src.changed.count());
    const copy = source.clone(options) catch unreachable;
    const dst = &copy.chunks.state;
    p.equal("same published root", root, copy.getRoot());
    p.equal("shared ownership", 2, root.getState(&pool).refCount());
    p.equal("clean copy", 0, dst.changed.count());
    inline for (0..2) |i| {
        const label = std.fmt.comptimePrint("chunk {d} ", .{i});
        const key = pmt.Gindex.fromDepth(1, i);
        const staged = dirty & (1 << i) != 0;
        p.equal(label ++ "clean cache only", if (transfer == 1 and !staged) nodes[i] else null, dst.children_nodes.get(key));
        p.equal(label ++ "source cache", if (transfer == 0) pending[i] else null, src.children_nodes.get(key));
        p.equal(label ++ "dirty set", transfer == 0 and staged, src.changed.contains(key));
        if (staged) p.equal(label ++ "discarded pending", transfer == 1, pending[i].getState(&pool).isFree());
    }
    source.commit() catch unreachable;
    const survivor = if (release_source == 1) copy else source;
    defer survivor.deinit();
    const dropped = if (release_source == 1) source else copy;
    dropped.deinit();
    p.equal("sole remaining owner", Node.State.initInUse(.branch, 1), survivor.getRoot().getState(&pool));
    inline for (0..2) |i| {
        const key = pmt.Gindex.fromDepth(1, i);
        const expected = if (release_source == 1 or transfer == 1) nodes[i] else pending[i];
        p.equal(std.fmt.comptimePrint("live chunk {d}", .{i}), expected, survivor.getRoot().getNode(&pool, key) catch unreachable);
        p.equal(std.fmt.comptimePrint("owned chunk {d}", .{i}), Node.State.initInUse(.leaf, 1), expected.getState(&pool));
    }
    if (dirty == 0) return .clean;
    if (transfer == 0) return .kept;
    return if (dirty == 3) .discarded else .transferred;
}
