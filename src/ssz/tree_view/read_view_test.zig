//! Tests for `read_view.zig`.

const std = @import("std");
const pmt = @import("persistent_merkle_tree");
const Node = pmt.Node;
const Snapshots = pmt.Snapshots;
const UintType = @import("../type/uint.zig").UintType;
const BoolType = @import("../type/bool.zig").BoolType;
const ByteVectorType = @import("../type/byte_vector.zig").ByteVectorType;
const FixedListType = @import("../type/list.zig").FixedListType;
const FixedVectorType = @import("../type/vector.zig").FixedVectorType;
const FixedContainerType = @import("../type/container.zig").FixedContainerType;
const StructContainerType = @import("../type/container.zig").StructContainerType;
const VariableContainerType = @import("../type/container.zig").VariableContainerType;
const ReadView = @import("read_view.zig").ReadView;

const Uint64 = UintType(64);
const Item = StructContainerType(struct {
    id: Uint64,
    flag: BoolType(),
    root: ByteVectorType(32),
});
const Pair = FixedContainerType(struct {
    a: Uint64,
    b: UintType(16),
});
const balance_limit = 1 << 12;
const State = VariableContainerType(struct {
    version: Uint64,
    pair: Pair,
    balances: FixedListType(Uint64, balance_limit, .{ .chunked_leaf = true }),
    small: FixedListType(UintType(16), 64, .{}),
    items: FixedListType(Item, 64, .{}),
    mixes: FixedVectorType(Uint64, 8, .{}),
});

fn fillState(allocator: std.mem.Allocator, value: *State.Type, balance_count: usize) !void {
    value.* = State.default_value;
    value.version = 7;
    value.pair = .{ .a = 11, .b = 13 };
    for (0..balance_count) |i| try value.balances.append(allocator, i * 3 + 1);
    for (0..20) |i| try value.small.append(allocator, @intCast(i + 100));
    for (0..5) |i| try value.items.append(allocator, .{ .id = i + 1, .flag = i % 2 == 0, .root = [_]u8{@intCast(i)} ** 32 });
    for (&value.mixes, 0..) |*mix, i| mix.* = i * i;
}

test "ReadView reads the same values as the source" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 4096 });
    defer pool.deinit();

    var value: State.Type = undefined;
    try fillState(allocator, &value, 300);
    defer State.deinit(allocator, &value);

    const root = try State.tree.fromValue(&pool, &value);
    defer pool.unref(root);
    _ = root.getRoot(&pool);

    const view = ReadView(State).init(&pool, root);
    try std.testing.expectEqual(value.version, try view.get("version"));
    try std.testing.expectEqualSlices(u8, root.getRoot(&pool), try view.hashTreeRoot());

    const pair = try view.get("pair");
    try std.testing.expectEqual(value.pair.a, try pair.get("a"));
    try std.testing.expectEqual(value.pair.b, try pair.get("b"));

    const balances = try view.get("balances");
    try std.testing.expectEqual(value.balances.items.len, try balances.length());
    for (value.balances.items, 0..) |expected, i| {
        try std.testing.expectEqual(expected, try balances.get(i));
    }
    try std.testing.expectError(error.IndexOutOfBounds, balances.get(value.balances.items.len));

    const small = try view.get("small");
    for (value.small.items, 0..) |expected, i| {
        try std.testing.expectEqual(expected, try small.get(i));
    }

    const items = try view.get("items");
    try std.testing.expectEqual(value.items.items.len, try items.length());
    for (value.items.items, 0..) |expected, i| {
        const item = try items.get(i);
        try std.testing.expectEqual(expected.id, try item.get("id"));
        try std.testing.expectEqual(expected.flag, try item.get("flag"));
        try std.testing.expectEqualSlices(u8, &expected.root, &(try item.value()).root);
    }

    const mixes = try view.get("mixes");
    try std.testing.expectEqual(@as(usize, 8), try mixes.length());
    for (value.mixes, 0..) |expected, i| {
        try std.testing.expectEqual(expected, try mixes.get(i));
    }
}

test "ReadView reads a zero chunked leaf subtree inside the list length as zeros" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 256 });
    defer pool.deinit();

    const Participation = FixedListType(UintType(8), 1 << 12, .{ .chunked_leaf = true });
    const root = try Participation.tree.zeros(&pool, 100);
    defer pool.unref(root);
    _ = root.getRoot(&pool);

    const view = ReadView(Participation).init(&pool, root);
    try std.testing.expectEqual(@as(usize, 100), try view.length());
    for (0..100) |i| try std.testing.expectEqual(@as(u8, 0), try view.get(i));
    try std.testing.expectError(error.IndexOutOfBounds, view.get(100));
}

const SnapshotReader = struct {
    snapshots: *Snapshots,
    pool: *const Node.Pool,
    stop: *const std.atomic.Value(bool),
    checked: u64 = 0,
    failure: ?anyerror = null,

    fn run(self: *SnapshotReader) void {
        while (!self.stop.load(.acquire)) {
            const root = self.snapshots.acquire(0);
            defer self.snapshots.release(0);
            checkSnapshot(ReadView(State).init(self.pool, root)) catch |err| {
                self.failure = err;
                return;
            };
            self.checked += 1;
        }
    }
};

/// Asserts that `view` is one consistent published state. The writer publishes states in which
/// `version` is `v`, every balance is `v` and `pair.a` is `v`, so a torn read of a state the
/// writer is still building shows up as a mismatch.
fn checkSnapshot(view: ReadView(State)) !void {
    const version = try view.get("version");
    if (try (try view.get("pair")).get("a") != version) return error.TornSnapshot;
    const balances = try view.get("balances");
    for (0..try balances.length()) |i| {
        if (try balances.get(i) != version) return error.TornSnapshot;
    }
}

test "ReadView sees only whole published states while the writer keeps writing" {
    const allocator = std.testing.allocator;
    var pool = try Node.Pool.init(.{ .page_allocator = allocator, .allocator = allocator, .pool_size = 1 << 16 });
    defer pool.deinit();

    var value: State.Type = undefined;
    try fillState(allocator, &value, 300);
    defer State.deinit(allocator, &value);
    for (value.balances.items) |*balance| balance.* = value.version;
    value.pair.a = value.version;

    var view = try State.TreeView.fromValue(allocator, &pool, &value);
    defer view.deinit();
    _ = try view.hashTreeRoot();

    var snapshots = Snapshots.init(&pool);
    defer snapshots.deinit();
    try snapshots.publish(view.getRoot());

    var stop: std.atomic.Value(bool) = .init(false);
    var reader: SnapshotReader = .{ .snapshots = &snapshots, .pool = &pool, .stop = &stop };
    const thread = try std.Thread.spawn(.{}, SnapshotReader.run, .{&reader});
    var joined = false;
    defer if (!joined) {
        stop.store(true, .release);
        thread.join();
    };

    for (1..200) |step| {
        const version = value.version + step;
        try view.set("version", version);
        var pair = try view.get("pair");
        try pair.set("a", version);
        var balances = try view.get("balances");
        for (0..value.balances.items.len) |i| try balances.set(i, version);
        _ = try view.hashTreeRoot();
        while (true) {
            snapshots.publish(view.getRoot()) catch |err| switch (err) {
                error.RetiredFull => continue,
                else => return err,
            };
            break;
        }
    }

    stop.store(true, .release);
    thread.join();
    joined = true;
    if (reader.failure) |err| return err;
    try std.testing.expect(reader.checked > 0);
}
