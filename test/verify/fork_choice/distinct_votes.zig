const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");

pub const properties = .{
    p.property(
        "fork_choice.distinct_votes.compact",
        "Compaction keeps exactly the referenced votes and their targets. Allocation failure preserves all original IDs.",
        "three distinct votes, one latest, queued and applied ID each, all combinations including absent, any allocation failure",
        compact,
    ),
};

fn compact() enum { empty, shared, moved, unchanged, first_failure, late_failure } {
    const before = p.array("ids", fc.VoteId, 3);
    const fail_after = p.symbol("fail_after", u32);
    inline for (before) |id| p.assume(id <= 3);

    var buf: [4096]u8 align(64) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    var failing = std.testing.FailingAllocator.init(fba.allocator(), .{});
    const allocator = failing.allocator();
    var votes = fc.distinct_votes.DistinctVotes.init(allocator) catch unreachable;
    defer {
        votes.deinit(allocator);
        p.equal("balanced allocation after cleanup", failing.allocated_bytes, failing.freed_bytes);
    }
    const messages = [_]fc.LatestMessage{
        .none,
        .{ .block = 1, .slot = 1, .payload_present = false },
        .{ .block = 1, .slot = 2, .payload_present = false },
        .{ .block = 1, .slot = 2, .payload_present = true },
    };
    const nodes = [_]fc.store.NodeId{
        fc.store.NO_NODE,
        fc.store.nodeId(.{ .block = 1, .payload_status = .pending }),
        fc.store.nodeId(.{ .block = 1, .payload_status = .empty }),
        fc.store.nodeId(.{ .block = 1, .payload_status = .full }),
    };
    inline for (messages[1..], 1..) |message, i| {
        const id = votes.getOrInsert(allocator, message, nodes[i]) catch unreachable;
        p.equal(std.fmt.comptimePrint("old id {d}", .{i}), i, id);
    }

    const allocated = failing.allocated_bytes - failing.freed_bytes;
    failing.fail_index = failing.alloc_index +| fail_after;
    var ids = before;
    const lists = [_][]fc.VoteId{ ids[0..1], ids[1..2], ids[2..3] };
    const failed = if (votes.compact(allocator, &lists)) |_| false else |err| blk: {
        p.equal("compaction error", error.OutOfMemory, err);
        p.equal("allocation rollback", allocated, failing.allocated_bytes - failing.freed_bytes);
        break :blk true;
    };
    p.equal("fail only on injected error", failing.has_induced_failure, failed);

    var retained: usize = 0;
    inline for (messages, 0..) |message, i| {
        const label = std.fmt.comptimePrint("entry {d} ", .{i});
        const keep = i == 0 or failed or std.mem.findScalar(fc.VoteId, &before, i) != null;
        const next: ?fc.VoteId = if (i == 0) fc.distinct_votes.NO_VOTE else votes.ids.get(message);
        p.equal(label ++ "live", keep, next != null);
        if (next) |id| {
            retained += 1;
            if (failed) p.equal(label ++ "preserved ID", i, id);
            p.expect(label ++ "message", std.meta.eql(message, votes.messages.items[id]));
            p.equal(label ++ "node", nodes[i], votes.nodes.items[id]);
            inline for (before, 0..) |old, j| {
                if (old == i) p.equal(label ++ std.fmt.comptimePrint("holder {d}", .{j}), id, ids[j]);
            }
        }
    }
    p.equal("message count", retained, votes.len());
    p.equal("node count", retained, votes.nodes.items.len);
    p.equal("lookup count", retained - 1, votes.ids.count());
    if (failed) return if (fail_after == 0) .first_failure else .late_failure;
    if (retained == 1) return .empty;
    if (ids[0] != 0 and ids[0] == ids[1]) return .shared;
    return if (std.meta.eql(before, ids)) .unchanged else .moved;
}
