const std = @import("std");
const testing = std.testing;

const collections = @import("collections.zig");
const FiniteBitmap = @import("bitmap.zig").FiniteBitmap;
const message = @import("message.zig");
const types = @import("types.zig");

const Buffer = struct {
    bytes: [8]u8 = @splat(0),
    used: usize = 0,
};
const Chunk = message.ChunkMsg(Buffer);
const Entry = message.QueueEntry(Buffer);
const Rpc = message.Rpc(Buffer);

const group = types.GroupId.init(2, @splat(7), 5);

fn chunkAt(index: u32) Chunk {
    return .{ .group = group, .index = index, .frame = .{ .used = index }, .cached_id = @splat(1) };
}

test "have and want constructors" {
    const bits = FiniteBitmap.fromIndices(&.{ 1, 9 });
    const holding = message.Have.initHolding(group, bits, true, false);
    try testing.expect(!holding.offer and holding.claim_all and !holding.complete);
    const offer = message.Have.initOffer(group, bits);
    try testing.expect(offer.offer and !offer.claim_all and !offer.complete);

    const pull = message.Want.initPullAsk(.init(group, 9));
    try testing.expect(pull.track_promise and !pull.standing and !pull.probe);
    try testing.expect(pull.bits.eql(&FiniteBitmap.singleton(9)));
    try testing.expectEqual(@as(u8, 0), pull.hops);

    const direct = message.Want.initDirect(group, bits);
    try testing.expect(!direct.track_promise and !direct.standing and !direct.probe);
    try testing.expect(message.Want.initStanding(group, bits).standing);
    try testing.expect(message.Want.initProbe(group, bits).probe);
}

test "queued items name a chunk by its key" {
    const queued = message.Queued.fromChunk(&chunkAt(4), true);
    try testing.expect(queued.isChunk());
    try testing.expect(queued.chunk.group.eql(&group));
    try testing.expectEqual(@as(u32, 4), queued.chunk.index);
    try testing.expect(queued.chunk.solicited);

    try testing.expect(!message.Queued.fromJoin(.{}).isChunk());
    try testing.expect(message.Queued.fromHave(.{}).control == .have);
    try testing.expect(message.Queued.fromWant(.{}).control == .want);
    try testing.expect(message.Queued.fromGraft(.{}).control == .graft);
    try testing.expect(message.Queued.fromPrune(.{}).control == .prune);
}

test "queue entry constructors and emptiness" {
    var empty: Entry = .{};
    try testing.expect(empty.isEmpty());
    try testing.expect(empty.intoRpc().isEmpty());

    const with_chunk = Entry.fromChunk(chunkAt(1), true);
    try testing.expect(!with_chunk.isEmpty() and with_chunk.solicited);
    try testing.expect(!Entry.fromHave(.{}).isEmpty());
    try testing.expect(!Entry.fromWant(.{}).isEmpty());
    try testing.expect(!Entry.fromJoin(.{}).isEmpty());
    try testing.expect(!Entry.fromGraft(.{}).isEmpty());
    try testing.expect(!Entry.fromPrune(.{}).isEmpty());

    empty.evidence = .{ .group = group, .body = .{} };
    try testing.expect(!empty.isEmpty());
    try testing.expect(!empty.intoRpc().isEmpty());
}

test "push control fills each kind to its limit and then refuses" {
    var entry: Entry = .{};
    const controls = [_]message.Control{
        .{ .join = .{ .colours = 3 } },
        .{ .have = .initOffer(group, .singleton(1)) },
        .{ .want = .initPullAsk(.init(group, 2)) },
        .{ .graft = .{ .family = 4 } },
        .{ .prune = .{ .family = 5 } },
    };
    for (controls) |control| {
        for (0..collections.max_entry_control) |i| {
            entry.pushControl(control) catch return error.TestUnexpectedResult;
            _ = i;
        }
        try testing.expectError(error.Full, entry.pushControl(control));
    }
    const rpc = entry.intoRpc();
    try testing.expectEqual(collections.max_entry_control, rpc.joins.len);
    try testing.expectEqual(collections.max_entry_control, rpc.haves.len);
    try testing.expectEqual(collections.max_entry_control, rpc.wants.len);
    try testing.expectEqual(collections.max_entry_control, rpc.grafts.len);
    try testing.expectEqual(collections.max_entry_control, rpc.prunes.len);
    try testing.expectEqual(@as(u16, 4), rpc.grafts.constSlice()[15].family);
}

test "messages compare by content, not by unused storage" {
    var a: Rpc = .{};
    var b: Rpc = .{};
    @memset(std.mem.asBytes(&a.joins.data), 0xaa);
    @memset(std.mem.asBytes(&b.joins.data), 0x55);
    try testing.expect(collections.deepEql(a, b));

    try a.joins.push(.{ .colours = 1 });
    try testing.expect(!collections.deepEql(a, b));
    try b.joins.push(.{ .colours = 1 });
    try testing.expect(collections.deepEql(a, b));

    a.chunk = chunkAt(3);
    try testing.expect(!collections.deepEql(a, b));
    b.chunk = chunkAt(3);
    try testing.expect(collections.deepEql(a, b));
    b.chunk.?.frame.used = 99;
    try testing.expect(!collections.deepEql(a, b));

    const control_a: message.Control = .{ .have = .initOffer(group, .singleton(1)) };
    const control_b: message.Control = .{ .have = .initOffer(group, .singleton(2)) };
    try testing.expect(collections.deepEql(control_a, control_a));
    try testing.expect(!collections.deepEql(control_a, control_b));
}
