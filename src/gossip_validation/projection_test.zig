const std = @import("std");
const preset = @import("preset").preset;
const config = @import("config");
const fork_choice = @import("fork_choice");
const Projection = @import("Projection.zig");
const test_store = @import("test_store.zig");
const root = test_store.root;
const Provider = test_store.Provider;
const summary = test_store.summary;
const hash = test_store.hash;

const spe = preset.SLOTS_PER_EPOCH;
const Store = fork_choice.Store;
const Checkpoint = fork_choice.Checkpoint;

/// Blocks at the given slots, each the child of the previous one.
fn chain(allocator: std.mem.Allocator, slots: []const u64) !Projection {
    var blocks: [16]Projection.Block = undefined;
    for (slots, 0..) |slot, i| blocks[i] = .{ .root = root(@intCast(i + 1)), .parent_root = root(@intCast(i)), .slot = slot };
    return Projection.init(allocator, blocks[0..slots.len]);
}

test "shufflingDependentRoot is the last block before the epoch before the message's" {
    // Blocks at slots 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5.
    var p = try chain(std.testing.allocator, &.{ 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5 });
    defer p.deinit();

    // A head in epoch 2 voted for in epoch 2 depends on the last block before slot spe.
    try std.testing.expectEqual(root(2), p.shufflingDependentRoot(4, 2).?);
    // In epoch 3, on the last block before slot 2 * spe.
    try std.testing.expectEqual(root(3), p.shufflingDependentRoot(4, 3).?);
    // Later, on the head itself.
    try std.testing.expectEqual(root(5), p.shufflingDependentRoot(4, 4).?);
    // A block exactly at the epoch start is not before it.
    try std.testing.expectEqual(root(3), p.shufflingDependentRoot(3, 3).?);
    // Below the first block the projection cannot tell.
    try std.testing.expectEqual(null, p.shufflingDependentRoot(4, 1));
}

test "targetRoot is the checkpoint block of the block's epoch" {
    var p = try chain(std.testing.allocator, &.{ 1, spe - 1, spe + 2, 2 * spe, 2 * spe + 5 });
    defer p.deinit();

    try std.testing.expectEqual(root(4), p.targetRoot(4).?);
    try std.testing.expectEqual(root(4), p.targetRoot(3).?);
    try std.testing.expectEqual(root(2), p.targetRoot(2).?);
    try std.testing.expectEqual(null, p.targetRoot(1));
}

test "unknown blocks are not found but stay ancestors" {
    const blocks = [_]Projection.Block{
        .{ .root = root(1), .parent_root = root(0), .slot = 0, .known = false },
        .{ .root = root(2), .parent_root = root(1), .slot = spe + 1 },
    };
    var p = try Projection.init(std.testing.allocator, &blocks);
    defer p.deinit();

    try std.testing.expectEqual(null, p.find(&root(1)));
    try std.testing.expectEqual(@as(?u32, 1), p.find(&root(2)));
    try std.testing.expectEqual(null, p.find(&root(9)));
    try std.testing.expectEqual(root(1), p.targetRoot(1).?);
}

test "duplicate roots and parents not below their children are rejected" {
    const b: Projection.Block = .{ .root = root(1), .parent_root = root(0), .slot = 1 };
    try std.testing.expectError(error.DuplicateRoot, Projection.init(std.testing.allocator, &.{ b, b }));
    const c: Projection.Block = .{ .root = root(2), .parent_root = root(1), .slot = 1 };
    try std.testing.expectError(error.ParentNotBeforeChild, Projection.init(std.testing.allocator, &.{ b, c }));
}

test "a walk past the first block names its parent from the slot right after" {
    const right_after = [_]Projection.Block{
        .{ .root = root(1), .parent_root = root(7), .slot = spe },
        .{ .root = root(2), .parent_root = root(1), .slot = spe + 3 },
    };
    var p = try Projection.init(std.testing.allocator, &right_after);
    defer p.deinit();
    try std.testing.expectEqual(root(7), p.shufflingDependentRoot(1, 2).?);

    const later = [_]Projection.Block{
        .{ .root = root(1), .parent_root = root(7), .slot = spe + 1 },
        .{ .root = root(2), .parent_root = root(1), .slot = spe + 3 },
    };
    var q = try Projection.init(std.testing.allocator, &later);
    defer q.deinit();
    try std.testing.expectEqual(null, q.shufflingDependentRoot(1, 2));
}

/// Checks every block of `p` against what fork choice answers for it.
fn expectMatchesStore(p: *const Projection, store: *Store) !void {
    for (0..store.blockCount()) |i| {
        const index: fork_choice.BlockIndex = @intCast(i);
        const j = p.index.get(store.blockRoot(index)).?;
        const checkpoint = store.getCheckpointBlock(index, store.finalized_checkpoint.epoch);
        const known = checkpoint != null and std.mem.eql(u8, &store.blockRoot(checkpoint.?), &store.finalized_checkpoint.root);
        try std.testing.expectEqual(known, p.known[j]);
        const gloas = store.blocks.items(.fork)[i].gte(.gloas);
        const full: Projection.FullPayload = if (gloas and !store.isPayloadVerified(index)) .absent else switch (try store.executionStatus(.{ .block = index, .payload_status = .full })) {
            .pre_merge, .valid => .valid,
            .syncing => .syncing,
            .invalid => .invalid,
        };
        try std.testing.expectEqual(full, p.full_payloads[j]);
    }
}

test "fromStore knows the finalized block and its descendants, with their payload states" {
    const allocator = std.testing.allocator;
    var store = try Store.initFromSummary(allocator, &config.mainnet.config, 0, summary(.{ .tag = 1, .slot = 0, .pre_merge = true }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(2 * spe));
    // 1 (slot 0) <- 2 (slot spe) <- 3 (slot spe + 1), and 1 <- 4 (slot 3) <- 5 (slot spe + 2).
    try store.onBlockSummary(summary(.{ .tag = 2, .parent = 1, .slot = spe }));
    try store.onBlockSummary(summary(.{ .tag = 3, .parent = 2, .slot = spe + 1 }));
    try store.onBlockSummary(summary(.{ .tag = 4, .parent = 1, .slot = 3 }));
    try store.onBlockSummary(summary(.{ .tag = 5, .parent = 4, .slot = spe + 2 }));
    const finalized: Checkpoint = .{ .epoch = 1, .root = root(2) };
    try store.updateCheckpoints(finalized, finalized);
    try std.testing.expectEqual(fork_choice.store.VerdictResult.applied, store.onPayloadValid(hash(2)));

    var p = try Projection.fromStore(allocator, &store);
    defer p.deinit();
    try expectMatchesStore(&p, &store);
    try std.testing.expectEqual(null, p.find(&root(1)));
    try std.testing.expectEqual(null, p.find(&root(5)));
    const c = p.find(&root(3)).?;
    try std.testing.expectEqual(Projection.FullPayload.valid, p.full_payloads[p.find(&root(2)).?]);
    try std.testing.expectEqual(Projection.FullPayload.syncing, p.full_payloads[c]);
    // Walks reach the blocks below finality.
    try std.testing.expectEqual(root(1), p.shufflingDependentRoot(c, 2).?);

    // Once pruned, the finalized block still names its parent.
    _ = try store.prune();
    var pruned = try Projection.fromStore(allocator, &store);
    defer pruned.deinit();
    try expectMatchesStore(&pruned, &store);
    try std.testing.expectEqual(null, pruned.index.get(root(1)));
    try std.testing.expectEqual(root(1), pruned.shufflingDependentRoot(pruned.find(&root(3)).?, 2).?);
}

test "fromStore follows each Gloas child to the payload variant of its parent it extends" {
    const allocator = std.testing.allocator;
    const beacon_config = test_store.gloasConfig();
    var store = try Store.initFromSummary(allocator, &beacon_config, 0, summary(.{ .tag = 1, .slot = 0, .fork = .fulu }), 0, Provider.stateProvider());
    defer store.deinit();
    try store.onTick(store.slotStartMs(spe + 4));
    // 2 builds on the payload of 1; 3 on the payload of 2 (its FULL variant), 4 without it (EMPTY),
    // and 5, whose envelope never arrives, on the payload of 1.
    try store.onBlockSummary(summary(.{ .tag = 2, .parent = 1, .slot = spe, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(root(2), .syncing);
    try store.onBlockSummary(summary(.{ .tag = 3, .parent = 2, .slot = spe + 1, .fork = .gloas, .bid_parent = 2 }));
    try store.onExecutionPayloadEnvelope(root(3), .syncing);
    try store.onBlockSummary(summary(.{ .tag = 4, .parent = 2, .slot = spe + 2, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(root(4), .syncing);
    try store.onBlockSummary(summary(.{ .tag = 5, .parent = 1, .slot = spe + 3, .fork = .gloas, .bid_parent = 1 }));
    try std.testing.expectEqual(fork_choice.store.VerdictResult.applied, store.onPayloadValid(hash(1)));
    try std.testing.expectEqual(fork_choice.store.VerdictResult.applied, try store.onPayloadInvalid(root(2), hash(2), hash(1), .from_block));

    var p = try Projection.fromStore(allocator, &store);
    defer p.deinit();
    try expectMatchesStore(&p, &store);
    try std.testing.expectEqual(Projection.FullPayload.valid, p.full_payloads[p.find(&root(1)).?]);
    try std.testing.expectEqual(Projection.FullPayload.invalid, p.full_payloads[p.find(&root(2)).?]);
    try std.testing.expectEqual(Projection.FullPayload.invalid, p.full_payloads[p.find(&root(3)).?]);
    try std.testing.expectEqual(Projection.FullPayload.syncing, p.full_payloads[p.find(&root(4)).?]);
    try std.testing.expectEqual(Projection.FullPayload.absent, p.full_payloads[p.find(&root(5)).?]);
}
