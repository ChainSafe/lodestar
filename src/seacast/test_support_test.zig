const std = @import("std");
const testing = std.testing;

const support = @import("test_support.zig");
const types = @import("types.zig");

test "a chunk's id begins with its group" {
    const of = support.group(7);
    const chunk = support.chunkOf(of, 3, 100);
    try testing.expect(types.GroupId.ofChunkId(&chunk.cached_id).eql(&of));
    try testing.expectEqual(@as(usize, 100), chunk.frame.len());
    try testing.expect(!std.mem.eql(u8, &chunk.cached_id, &support.chunkId(of, 4)));
}

test "a world links a peer and stores a chunk" {
    var world = try support.World.init(testing.allocator, support.smallConfig());
    defer world.deinit(testing.allocator);
    try world.link(1);
    try world.store(support.group(1), 0, 64);
    try testing.expect(world.node.accepted(&support.group(1), 0));
    try testing.expect(world.node.held(.init(support.group(1), 0)));
    try testing.expectEqual(@as(usize, 1), world.node.countOf(world.node.links(support.object_type)));
}
