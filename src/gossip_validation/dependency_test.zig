const std = @import("std");
const preset = @import("preset").preset;
const config = @import("config");
const fork_choice = @import("fork_choice");
const dependency = @import("dependency.zig");
const test_store = @import("test_store.zig");

const spe = preset.SLOTS_PER_EPOCH;
const Store = fork_choice.Store;
const root = test_store.root;
const hash = test_store.hash;
const summary = test_store.summary;

/// 1 (fulu, slot 0) <- 2 (gloas, bid on 1's payload, envelope pending) <- 3 (gloas, bid on 1's
/// payload too, so on 2's EMPTY variant, envelope delivered). 9 is unknown.
fn gloasStore(allocator: std.mem.Allocator, beacon_config: *const config.BeaconConfig) !Store {
    var store = try Store.initFromSummary(allocator, beacon_config, 0, summary(.{ .tag = 1, .slot = 0, .fork = .fulu }), 0, test_store.Provider.stateProvider());
    errdefer store.deinit();
    try store.onTick(store.slotStartMs(spe + 2));
    try store.onBlockSummary(summary(.{ .tag = 2, .parent = 1, .slot = spe, .fork = .gloas, .bid_parent = 1 }));
    try store.onBlockSummary(summary(.{ .tag = 3, .parent = 2, .slot = spe + 1, .fork = .gloas, .bid_parent = 1 }));
    try store.onExecutionPayloadEnvelope(root(3), .syncing);
    return store;
}

test "messages wait for an unknown block and search it" {
    const beacon_config = test_store.gloasConfig();
    var store = try gloasStore(std.testing.allocator, &beacon_config);
    defer store.deinit();

    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .other, .root = root(2) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_block, .search_block = true }), dependency.decide(&store, .{ .need = .other, .root = root(9) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_block, .search_block = true }), dependency.decide(&store, .{ .need = .vote, .root = root(9) }));
    // A block names its parent, which the queue does not wait for.
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready, .search_block = true }), dependency.decide(&store, .{ .need = .block, .root = root(9), .parent_block_hash = hash(9) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_block, .search_block = true }), dependency.decide(&store, .{ .need = .bid, .root = root(9), .parent_block_hash = hash(9) }));
}

test "payload votes wait for the payload, and other messages naming it only search it" {
    const beacon_config = test_store.gloasConfig();
    var store = try gloasStore(std.testing.allocator, &beacon_config);
    defer store.deinit();

    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_payload, .search_payload = true }), dependency.decide(&store, .{ .need = .vote, .root = root(2), .payload_present = true }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .vote, .root = root(3), .payload_present = true }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .vote, .root = root(2) }));
    // Before Gloas the block carries its payload.
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .vote, .root = root(1), .payload_present = true }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_payload, .search_block = true, .search_payload = true }), dependency.decide(&store, .{ .need = .vote, .root = root(9), .payload_present = true }));

    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready, .search_payload = true }), dependency.decide(&store, .{ .need = .payload_search, .root = root(2), .payload_present = true }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .payload_search, .root = root(3), .payload_present = true }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_block, .search_block = true, .search_payload = true }), dependency.decide(&store, .{ .need = .payload_search, .root = root(9), .payload_present = true }));
}

test "blocks and bids building on a payload fork choice lacks search it" {
    const beacon_config = test_store.gloasConfig();
    var store = try gloasStore(std.testing.allocator, &beacon_config);
    defer store.deinit();

    // On 2's payload, whose envelope is pending: a bid waits for it, a block does not.
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready, .search_payload = true }), dependency.decide(&store, .{ .need = .block, .root = root(2), .parent_block_hash = hash(2) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_payload, .search_payload = true }), dependency.decide(&store, .{ .need = .bid, .root = root(2), .parent_block_hash = hash(2) }));
    // On 3's delivered payload (FULL), or skipping it to the payload 3's bid builds on (EMPTY).
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(3), .parent_block_hash = hash(3) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(3), .parent_block_hash = hash(1) }));
    // Before Gloas, on the parent's own payload or another one.
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(1), .parent_block_hash = hash(1) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_payload, .search_payload = true }), dependency.decide(&store, .{ .need = .bid, .root = root(1), .parent_block_hash = hash(7) }));
}

test "a parent before the merge has no payload to search" {
    var store = try Store.initFromSummary(std.testing.allocator, &config.mainnet.config, 0, summary(.{ .tag = 1, .slot = 0, .pre_merge = true }), 0, test_store.Provider.stateProvider());
    defer store.deinit();

    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(1), .parent_block_hash = hash(7) }));
}

test "a parent with no known payload hash, or off the finalized chain, has no payload to search" {
    const beacon_config = test_store.gloasConfig();
    var store = try gloasStore(std.testing.allocator, &beacon_config);
    defer store.deinit();
    // 4 stands in for an anchor ancestor: a Gloas block whose bid names no parent payload.
    try store.onBlockSummary(summary(.{ .tag = 4, .parent = 1, .slot = spe + 1, .fork = .gloas, .bid_parent = 0 }));
    // 5 forks off 1 below the block finality moves to.
    try store.onBlockSummary(summary(.{ .tag = 5, .parent = 1, .slot = spe + 1, .fork = .gloas, .bid_parent = 1 }));

    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(4), .parent_block_hash = hash(7) }));
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .await_payload, .search_payload = true }), dependency.decide(&store, .{ .need = .bid, .root = root(5), .parent_block_hash = hash(7) }));
    const finalized: fork_choice.Checkpoint = .{ .epoch = 1, .root = root(2) };
    try store.updateCheckpoints(finalized, finalized);
    try std.testing.expectEqualDeep(@as(dependency.Outcome, .{ .decision = .ready }), dependency.decide(&store, .{ .need = .bid, .root = root(5), .parent_block_hash = hash(7) }));
}
