const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const Cache = fc.head.Cache;
const NO_NODE = fc.store.NO_NODE;
const increment = @import("preset").preset.EFFECTIVE_BALANCE_INCREMENT;

const prefix = "fork_choice.vote_weights.";
pub const properties = .{
    p.property(
        prefix ++ "applyBalanceChange",
        "Incrementally updating vote weights produces the same result as recounting from scratch.",
        "two voters, correct initial weights, all old and new u16 balance increments, shared, distinct, absent or pruned second vote",
        applyBalanceChange,
    ),
    p.property(
        prefix ++ "balanceListTail",
        "Adding or removing the last balance updates only its vote weight and counts each pending change once.",
        "65 applied votes, first 64 balances fixed at 32 increments, nonzero u16 tail, prior changes at index 63 and optionally 64",
        balanceListTail,
    ),
    p.property(
        prefix ++ "remapVoteWeight",
        "Remapping after pruning preserves each surviving payload weight and detaches votes for discarded blocks.",
        "four blocks, block 1 finalized, all descendant masks and u64 weights, one fixed vote per block",
        remapVoteWeight,
    ),
};

const Support = enum { shared, distinct, absent, pruned };

fn applyBalanceChange() enum { unchanged, first, second, both } {
    const before = p.array("old", u32, 2);
    const after = p.array("new", u32, 2);
    inline for (0..2) |i| {
        p.assume(before[i] <= std.math.maxInt(u16));
        p.assume(after[i] <= std.math.maxInt(u16));
    }
    const old = [2]u16{ @intCast(before[0]), @intCast(before[1]) };
    const new = [2]u16{ @intCast(after[0]), @intCast(after[1]) };
    // Reuse the same expression for equal inputs so Z3 need not rediscover
    // equality after conversion to Gwei. All four change patterns are reachable.
    if (old[0] == new[0]) {
        if (old[1] == new[1]) {
            checkSupportCases(old, old);
            return .unchanged;
        }
        checkSupportCases(old, .{ old[0], new[1] });
        return .second;
    }
    if (old[1] == new[1]) {
        checkSupportCases(old, .{ new[0], old[1] });
        return .first;
    }
    checkSupportCases(old, new);
    return .both;
}

fn checkSupportCases(old: [2]u16, new: [2]u16) void {
    inline for (comptime std.enums.values(Support)) |support| checkRecount(support, old, new);
}

// Keep the two products separate. LLVM factoring their sum makes Z3 time out.
noinline fn gwei(n: u16) u64 {
    return @as(u64, n) * increment;
}

fn recount(comptime support: Support, balances: [2]u16) [3]u64 {
    const a = gwei(balances[0]);
    const b = gwei(balances[1]);
    return .{ if (support == .shared) a + b else a, if (support == .distinct) b else 0, 0 };
}

fn checkRecount(comptime support: Support, old: [2]u16, new: [2]u16) void {
    var buf: [512]u8 align(8) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    const allocator = fba.allocator();
    var cache = Cache.empty;
    defer cache.deinit(allocator);
    const nodes = [_]fc.store.NodeId{ NO_NODE, 0, if (support == .pruned) NO_NODE else 1 };
    const applied = [_]fc.VoteId{ 1, switch (support) {
        .shared => 1,
        .distinct, .pruned => 2,
        .absent => fc.distinct_votes.NO_VOTE,
    } };
    cache.changed_votes.resize(allocator, applied.len, false) catch unreachable;
    cache.applied_votes.appendSlice(allocator, &applied) catch unreachable;
    cache.vote_weight.appendSlice(allocator, &recount(support, old)) catch unreachable;
    cache.rescan_votes = false;
    cache.dirty = false;
    cache.applyBalanceChange(&nodes, &old, &new);

    const label = @tagName(support) ++ " ";
    inline for (recount(support, new), 0..) |weight, i| {
        p.equal(label ++ std.fmt.comptimePrint("recount node {d}", .{i}), weight, cache.vote_weight.items[i]);
    }
    inline for (0..2) |i| {
        p.equal(label ++ std.fmt.comptimePrint("applied vote {d}", .{i}), applied[i], cache.applied_votes.items[i]);
        p.equal(label ++ std.fmt.comptimePrint("changed vote {d}", .{i}), old[i] != new[i], cache.changed_votes.isSet(i));
    }
    p.equal(label ++ "change count", cache.changed_votes.count(), cache.changed_count);
    p.equal(label ++ "invalidate on change", cache.changed_count != 0, cache.dirty);
}

fn balanceListTail() enum { grew, shrank } {
    const amount = p.symbol("tail", u32);
    const grow = p.symbol("grow", u32);
    const pending = p.symbol("pending", u32);
    p.assume(amount >= 1 and amount <= std.math.maxInt(u16) and grow <= 1 and pending <= 1);
    var full: [65]u16 = @splat(32);
    full[64] = @intCast(amount);
    const short = full[0..64];
    var buf: [1024]u8 align(8) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    const allocator = fba.allocator();
    var cache = Cache.empty;
    defer cache.deinit(allocator);
    cache.rescan_votes = false;
    cache.changed_votes.resize(allocator, full.len, false) catch unreachable;
    cache.applied_votes.appendNTimes(allocator, 1, short.len) catch unreachable;
    cache.applied_votes.append(allocator, 2) catch unreachable;
    cache.vote_weight.appendSlice(allocator, &.{ 64 * 32 * increment, if (grow == 1) 0 else gwei(full[64]) }) catch unreachable;
    cache.markVoteChanged(63);
    if (pending == 1) cache.markVoteChanged(64);

    const old: []const u16 = if (grow == 1) short else &full;
    const new: []const u16 = if (grow == 1) &full else short;
    cache.applyBalanceChange(&.{ NO_NODE, 0, 1 }, old, new);
    p.equal("unchanged chunk", 64 * 32 * increment, cache.vote_weight.items[0]);
    p.equal("missing balance counts as zero", if (grow == 1) gwei(full[64]) else 0, cache.vote_weight.items[1]);
    p.expect("prior changes retained", cache.changed_votes.isSet(63) and cache.changed_votes.isSet(64));
    p.equal("no duplicate change", 2, cache.changed_count);
    p.equal("no extra changes", 2, cache.changed_votes.count());
    return if (grow == 1) .grew else .shrank;
}

const NO_BLOCK = fc.store.NO_BLOCK;
const slots = fc.store.NODES_PER_BLOCK;

fn remapVoteWeight() enum { only_finalized, gap, contiguous } {
    const mask = p.symbol("descendants", u32);
    p.assume(mask < 4);
    const before = p.array("weights", u64, 4 * slots);
    switch (mask) {
        0 => checkPrune(.{ NO_BLOCK, 0, NO_BLOCK, NO_BLOCK }, 1, before),
        1 => checkPrune(.{ NO_BLOCK, 0, 1, NO_BLOCK }, 2, before),
        2 => checkPrune(.{ NO_BLOCK, 0, NO_BLOCK, 1 }, 2, before),
        3 => checkPrune(.{ NO_BLOCK, 0, 1, 2 }, 3, before),
        else => unreachable,
    }
    return switch (mask) {
        0 => .only_finalized,
        2 => .gap,
        else => .contiguous,
    };
}

fn checkPrune(comptime map: [4]fc.BlockIndex, comptime kept: usize, before: [4 * slots]u64) void {
    var buf: [4096]u8 align(8) = undefined;
    var fba = std.heap.FixedBufferAllocator.init(&buf);
    const allocator = fba.allocator();
    var cache = Cache.empty;
    defer cache.deinit(allocator);
    cache.rescan_votes = false;
    cache.vote_weight.appendSlice(allocator, &before) catch unreachable;
    var votes = fc.distinct_votes.DistinctVotes.init(allocator) catch unreachable;
    defer votes.deinit(allocator);

    const status = [_]fc.PayloadStatus{ .empty, .pending, .full, .empty };
    var ids: [4]fc.VoteId = undefined;
    inline for (status, 0..) |payload, block| {
        const message = fc.LatestMessage{ .block = block, .slot = if (payload == .pending) 2 else 7, .payload_present = payload == .full };
        ids[block] = votes.getOrInsert(allocator, message, fc.store.nodeId(.{ .block = block, .payload_status = payload })) catch unreachable;
    }

    votes.remap(&map);
    cache.remapVoteWeight(&map, kept);
    p.equal("retained weight slots", kept * slots, cache.vote_weight.items.len);
    p.equal("absent vote", NO_NODE, votes.nodes.items[fc.distinct_votes.NO_VOTE]);
    inline for (map, 0..) |target, block| {
        const label = std.fmt.comptimePrint("block {d} ", .{block});
        const message = votes.messages.items[ids[block]];
        p.equal(label ++ "slot", if (status[block] == .pending) 2 else 7, message.slot);
        p.equal(label ++ "payload", status[block] == .full, message.payload_present);
        p.equal(label ++ "target", target, message.block);
        const node = votes.nodes.items[ids[block]];
        if (target == NO_BLOCK) {
            p.equal(label ++ "discarded", NO_NODE, node);
            // The two empty votes have the same slot and become one key if both are dropped.
            const first = if (status[block] == .empty) ids[0] else ids[block];
            p.equal(label ++ "first matching vote", first, votes.ids.get(message).?);
        } else {
            p.equal(label ++ "interned", ids[block], votes.ids.get(message).?);
            p.equal(label ++ "node", target * slots + @backingInt(status[block]), node);
            inline for (0..slots) |i| {
                p.equal(label ++ std.fmt.comptimePrint("weight {d}", .{i}), before[block * slots + i], cache.vote_weight.items[target * slots + i]);
            }
        }
    }
}
