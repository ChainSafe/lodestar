const p = @import("proof");
const tree = @import("gloas_tree.zig");

fn choice(comptime name: []const u8, comptime last: u8) u8 {
    return @intCast(tree.choose(name, @as(u32, last) + 1));
}
const Tree = tree.Tree;
const Node = tree.Node;
const t = tree.t;

const prefix = "fork_choice.gloas_invalid_head.";
const invalid_domain = "The engine reports INVALID for one payload with a null latest valid hash. ";
const head_domain_end = "No proposer boost. All blocks viable and older than the previous slot.";

pub const properties = .{
    p.property(
        prefix ++ "head",
        "Spec optimistic sync, \"How to optimistically import payloads\", and `get_head`. The head never descends from an invalidated payload. It is on the heaviest branch that is left, and the votes on invalidated nodes do not help the branch they were on.",
        "Five Gloas blocks. Block 1 is on the anchor's full node, block 2 on block 1's full node, block 3 on block 1's empty node, and block 4 on the anchor's empty node. " ++
            "Blocks 2, 3 and 4 have one voter each, the first two with 1..2048 increments and the last with 1024. The payloads of the anchor and of blocks 1 and 2 are delivered. " ++
            invalid_domain ++
            "The invalid payload is the anchor's, block 1's or block 2's. " ++ head_domain_end,
        headAfterNullHash,
    ),
    p.property(
        prefix ++ "headAfterLatestValidHash",
        "Spec optimistic sync, \"How to apply latestValidHash\" and \"How to optimistically import payloads\", and `get_head`. After one verdict that invalidates a range of payloads, the head is on the heaviest branch that does not build on any of them, and the votes on invalidated nodes do not help the branch they were on.",
        "The blocks, payloads and voters of the head property. The engine reports INVALID for block 2's payload with a latest valid hash: " ++
            "block 1's payload, the anchor's, or the one the anchor builds on. " ++ head_domain_end,
        headAfterLatestValidHash,
    ),
    p.property(
        prefix ++ "votes",
        "Spec optimistic sync, \"How to optimistically import payloads\", and `get_attestation_score`. A vote for the full node of an invalidated payload or for a node built on it adds nothing to the weight of any ancestor of the node it supports. Every other vote still counts.",
        "Four Gloas blocks, block 1 on the anchor's full node, one block on each of block 1's full and empty nodes. " ++
            "Two voters with 1..2048 increments each. One votes for block 2's full node before the verdict, the other casts any of eight votes before or after it. " ++ invalid_domain ++
            "The invalid payload is the anchor's, block 1's or block 2's. The weights of all nodes are checked. No proposer boost, all blocks older than the previous slot.",
        votes,
    ),
    p.property(
        prefix ++ "boost",
        "Spec optimistic sync, \"How to optimistically import payloads\", and `get_weight`. The proposer boost adds nothing to any ancestor of the boosted block when that block builds on an invalidated payload. The boosted block's own payload being invalidated does not withhold the boost.",
        "Chain of four Gloas blocks with delivered payloads, the last one timely and on the full or empty node of its parent from the previous slot. " ++
            "Four validators of equal balance. The parent has one vote, which makes it strong, or none, which makes it weak. " ++ invalid_domain ++
            "The invalid payload is that of any block, or there is no verdict. The weights of all nodes are checked, except the boosted block's own when it is invalid. No equivocating proposer.",
        boost,
    ),
    p.property(
        prefix ++ "imports",
        "Spec Bellatrix optimistic sync, \"How to optimistically import blocks\", and `on_block`. A block that builds on an invalidated payload is refused and not added. A block on the empty node of a block whose own payload is invalidated is added, unless that block itself builds on an invalidated payload.",
        "Three Gloas blocks with delivered payloads, the last on the full or empty node of its parent. " ++ invalid_domain ++
            "The invalid payload is that of any block. The new block builds on the full or empty node of either block above the anchor.",
        imports,
    ),
    p.property(
        prefix ++ "envelopes",
        "Spec optimistic sync, \"How to optimistically import payloads\". A payload is refused and not added when the payload its block builds on is invalidated.",
        "Two Gloas blocks above the anchor, the second on the full or empty node of the first. " ++ invalid_domain ++
            "The invalid payload is the anchor's or the first block's. The second block's payload arrives after that, syncing or valid.",
        envelopes,
    ),
    p.property(
        prefix ++ "latePayload",
        "Spec optimistic sync, \"How to optimistically import payloads\", and `get_head`. A payload that arrives after its parent payload was invalidated does not bring its block back: the head stays on the empty node of the block with the invalidated payload. " ++
            "On a parent payload that is not invalidated, the new payload's full node becomes the head.",
        "Two Gloas blocks above the anchor, the first on the anchor's full node, the second on the full or empty node of the first. " ++ invalid_domain ++
            "The invalid payload is the anchor's or the first block's. The second block's payload arrives after that, syncing or valid. No votes, all blocks viable and older than the previous slot.",
        latePayload,
    ),
    p.property(
        prefix ++ "previousSlotHead",
        "Spec optimistic sync, \"How to optimistically import payloads\", `should_extend_payload` and `get_head`. The head leaves the full node of a previous slot block once its payload is invalidated, although `should_extend_payload` still prefers that node.",
        "The anchor and a block from the previous slot on its full node, both payloads delivered, with no PTC votes or a PTC majority for the payload and its data. " ++
            "No child, or a boosted child from the current slot on the block's full or empty node. " ++ invalid_domain ++
            "The invalid payload is the anchor's or the block's, or there is no verdict. No votes.",
        previousSlotHead,
    ),
    p.property(
        prefix ++ "noViableNode",
        "Spec `get_head`. When every branch above the justified block is invalid or not viable, the head is the empty node of the justified block and getHead does not fail.",
        "One Gloas block on the full and one on the empty node of the justified anchor, each viable or with an outdated justified checkpoint. " ++
            "The engine reports INVALID for the anchor's payload with a null latest valid hash, or there is no verdict. One vote per block, all of equal weight, so the full node wins the tie.",
        noViableNode,
    ),
    p.property(
        prefix ++ "viableHeads",
        "Spec `filter_node_tree` and optimistic sync, \"How to optimistically import payloads\". The viable heads are the leaves that do not descend from an invalidated payload.",
        "Three Gloas blocks above the anchor. The second builds on the full or empty node of either older block, the third on one of the first two. " ++
            "All payloads delivered, all blocks viable. " ++ invalid_domain ++ "The invalid payload is that of any block, or there is no verdict.",
        viableHeads,
    ),
};

/// A value of `which` for a scenario without an INVALID verdict.
const none = 7;

const statuses = [_]@TypeOf(@as(Node, undefined).payload_status){ .pending, .empty, .full };

/// A block index up to `last`, or `none`.
fn invalidChoice(comptime last: u8) u8 {
    const which = choice("invalid", last + 1);
    return if (which > last) none else which;
}

/// The weights are read back from the provider's array, so Z3 sees the terms the store computes with.
fn symbolicBalances(comptime count: usize) [count]u64 {
    const increments = p.array("increments", u32, count);
    var weights: [count]u64 = undefined;
    for (increments, 0..) |increment, i| {
        p.assume(increment >= 1 and increment <= 2048);
        const stored: *volatile u16 = &tree.increments[i];
        stored.* = @intCast(increment);
        weights[i] = @as(u64, stored.*) * tree.unit;
    }
    return weights;
}

fn tickToSlot(tr: *Tree, slot: u64) void {
    tr.tick(tr.store.slotStartMs(slot));
}

fn invalidate(tr: *Tree, which: u8) void {
    if (which == none) return;
    _ = tr.store.onPayloadInvalid(tree.rootOf(which), tree.hashOf(which), null, .from_block) catch unreachable;
}

fn isInvalid(tr: *const Tree, which: u8, node: Node) bool {
    return which != none and tr.descends(node, Tree.node(which, .full));
}

const HeadCase = enum { all_but_one_branch_invalid, moved_to_empty_node, dropped_votes_would_win, other_branch_heaviest, leaf_payload_invalid };

fn headAfterNullHash() HeadCase {
    return head(false);
}

fn headAfterLatestValidHash() HeadCase {
    return head(true);
}

/// Payloads `which` to 2 become invalid, by a verdict on block 2's payload or on `which` itself.
fn head(comptime by_latest_valid_hash: bool) HeadCase {
    tree.increments[2] = 1024;
    const balances = symbolicBalances(2);
    const weights = [_]u64{ balances[0], balances[1], 1024 * tree.unit };
    var tr = Tree.init();
    tickToSlot(&tr, t + 4);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .full = true, .slot = t + 1 });
    tr.deliver(2);
    _ = tr.add(.{ .parent = 1, .full = false, .slot = t + 1 });
    _ = tr.add(.{ .parent = 0, .full = false, .slot = t });
    for (0..weights.len) |v| tr.vote(v, @intCast(v + 2), t + 1, false);
    const which = choice("invalid", 2);
    if (by_latest_valid_hash) {
        const latest_valid = if (which == 0) tree.base_hash else tree.hashOf(which - 1);
        _ = tr.store.onPayloadInvalid(tree.rootOf(2), tree.hashOf(2), latest_valid, .from_block) catch unreachable;
    } else invalidate(&tr, which);

    const actual = tr.head();
    p.expect("head not invalid", !isInvalid(&tr, which, actual));
    p.equal("no payload", .empty, actual.payload_status);
    if (which == 0) {
        p.equal("anchor payload invalid", 4, actual.block);
        return .all_but_one_branch_invalid;
    }
    const remaining = if (which == 1) weights[1] else weights[0] + weights[1];
    if (remaining < weights[2]) {
        p.equal("child of the anchor's empty node", 4, actual.block);
    } else if (which == 1 or weights[0] < weights[1]) {
        p.equal("child of block 1's empty node", 3, actual.block);
    } else {
        p.equal("child of block 1's full node", 2, actual.block);
    }
    if (which == 2) return .leaf_payload_invalid;
    if (remaining >= weights[2]) return .moved_to_empty_node;
    return if (weights[0] + weights[1] >= weights[2]) .dropped_votes_would_win else .other_branch_heaviest;
}

const Vote = struct { block: u8, slot: u64, full: bool };

const free_votes = [_]Vote{
    .{ .block = 0, .slot = t, .full = false },
    .{ .block = 0, .slot = t, .full = true },
    .{ .block = 1, .slot = t, .full = false },
    .{ .block = 1, .slot = t + 1, .full = false },
    .{ .block = 1, .slot = t + 1, .full = true },
    .{ .block = 2, .slot = t + 1, .full = false },
    .{ .block = 2, .slot = t + 2, .full = false },
    .{ .block = 3, .slot = t + 1, .full = false },
};

fn votes() enum { before_verdict_dropped, after_verdict_dropped, counted } {
    const weights = symbolicBalances(2);
    var tr = Tree.init();
    tickToSlot(&tr, t + 3);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .full = true, .slot = t + 1 });
    tr.deliver(2);
    _ = tr.add(.{ .parent = 1, .full = false, .slot = t + 1 });

    tr.vote(1, 2, t + 2, true);
    const vote = free_votes[choice("free_vote", free_votes.len - 1)];
    const supported = [_]Node{
        Tree.node(vote.block, if (vote.slot == tr.slots[vote.block]) .pending else if (vote.full) .full else .empty),
        Tree.node(2, .full),
    };
    const after_verdict = choice("after_verdict", 1) == 1;
    if (!after_verdict) tr.vote(0, vote.block, vote.slot, vote.full);
    const which = choice("invalid", 2);
    invalidate(&tr, which);
    if (after_verdict) tr.vote(0, vote.block, vote.slot, vote.full);

    var difference: u64 = 0;
    for (0..tr.count) |block| {
        for (statuses) |status| {
            const node = Tree.node(@intCast(block), status);
            var expected: u64 = 0;
            for (supported, weights) |target, weight| {
                const counts = target.eql(node) or !isInvalid(&tr, which, target);
                if (counts and tr.descends(target, node)) expected += weight;
            }
            difference |= expected ^ tr.weight(node);
        }
    }
    p.equal("weight of every node", 0, difference);
    if (!isInvalid(&tr, which, supported[0])) return .counted;
    return if (after_verdict) .after_verdict_dropped else .before_verdict_dropped;
}

fn boost() enum { dropped, kept_with_own_payload_invalid, kept_with_parent_payload_invalid, none_invalid } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 1);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .full = true, .slot = t + 1 });
    tr.deliver(2);
    const voted = choice("parent_voted", 1) == 1;
    if (voted) tr.vote(0, 2, t + 1, false);
    tickToSlot(&tr, t + 2);
    const on_full = choice("boosted_on_full", 1) == 1;
    _ = tr.add(.{ .parent = 2, .full = on_full, .slot = t + 2 });
    tr.deliver(3);
    const which = invalidChoice(3);
    invalidate(&tr, which);

    const balance = 32 * tree.unit;
    const score = tree.validator_count * balance / tree.SPE * tree.config.chain.PROPOSER_SCORE_BOOST / 100;
    const boosted = Tree.node(3, .pending);
    const vote_node = Tree.node(2, .pending);
    const dropped = isInvalid(&tr, which, boosted);
    for (0..tr.count) |block| {
        for (statuses) |status| {
            const node = Tree.node(@intCast(block), status);
            if (block == boosted.block and isInvalid(&tr, which, node)) continue;
            var expected: u64 = 0;
            const previous_slot_decision = block == 2 and status != .pending;
            if (!previous_slot_decision) {
                const vote_counts = voted and (vote_node.eql(node) or !isInvalid(&tr, which, vote_node));
                if (vote_counts and tr.descends(vote_node, node)) expected += balance;
                if (!dropped and tr.descends(boosted, node)) expected += score;
            }
            p.equal("weight of a node", expected, tr.weight(node));
        }
    }
    if (dropped) return .dropped;
    return switch (which) {
        2 => .kept_with_parent_payload_invalid,
        3 => .kept_with_own_payload_invalid,
        else => .none_invalid,
    };
}

fn imports() enum { refused, accepted_on_empty_node_of_invalid_payload, accepted_elsewhere } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 3);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    const second_on_full = choice("second_on_full", 1) == 1;
    _ = tr.add(.{ .parent = 1, .full = second_on_full, .slot = t + 1 });
    tr.deliver(2);
    const which = choice("invalid", 2);
    invalidate(&tr, which);
    const parent = 1 + choice("parent", 1);
    const on_full = choice("on_full", 1) == 1;

    const refused = isInvalid(&tr, which, Tree.node(parent, if (on_full) .full else .empty));
    if (tr.tryAdd(.{ .parent = parent, .full = on_full, .slot = t + 2 })) |_| {
        p.expect("accepted parent is not invalid", !refused);
        p.equal("block added", 4, tr.store.blockCount());
        p.expect("block known", tr.store.hasBlock(tree.rootOf(3)));
    } else |_| {
        p.expect("refused parent is invalid", refused);
        p.equal("no block added", 3, tr.store.blockCount());
        p.expect("block unknown", !tr.store.hasBlock(tree.rootOf(3)));
    }
    if (refused) return .refused;
    return if (which == parent) .accepted_on_empty_node_of_invalid_payload else .accepted_elsewhere;
}

fn envelopes() enum { refused, accepted } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 2);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    const on_full = choice("on_full", 1) == 1;
    _ = tr.add(.{ .parent = 1, .full = on_full, .slot = t + 1 });
    const which = choice("invalid", 1);
    invalidate(&tr, which);
    const valid = choice("valid", 1) == 1;

    const refused = isInvalid(&tr, which, tr.parentNode(2));
    const failed = if (tr.store.onExecutionPayloadEnvelope(tree.rootOf(2), if (valid) .valid else .syncing)) |_| false else |_| true;
    p.equal("payload refused", refused, failed);
    p.equal("payload added", !refused, tr.store.isPayloadVerified(2));
    return if (refused) .refused else .accepted;
}

fn latePayload() enum { stays_out, becomes_head } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 3);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    const on_full = choice("on_full", 1) == 1;
    _ = tr.add(.{ .parent = 1, .full = on_full, .slot = t + 1 });
    const which = choice("invalid", 1);
    invalidate(&tr, which);
    const valid = choice("valid", 1) == 1;
    tr.store.onExecutionPayloadEnvelope(tree.rootOf(2), if (valid) .valid else .syncing) catch {};

    const actual = tr.head();
    if (isInvalid(&tr, which, tr.parentNode(2))) {
        p.equal("block with the invalid payload", which, actual.block);
        p.equal("no payload", .empty, actual.payload_status);
        return .stays_out;
    }
    p.equal("second block", 2, actual.block);
    p.equal("with its payload", .full, actual.payload_status);
    return .becomes_head;
}

fn previousSlotHead() enum { branch_dropped, moved_to_empty_node, moved_to_child_on_empty_node, full_node_kept, child_kept } {
    var tr = Tree.init();
    tickToSlot(&tr, t);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    const ptc_majority = choice("ptc_majority", 1) == 1;
    if (ptc_majority) tr.ptcVotes(1, 0, tree.preset.PTC_SIZE / 2 + 1, true, true);
    tickToSlot(&tr, t + 1);
    const child = choice("child", 2);
    const child_on_full = child == 1;
    if (child != 0) _ = tr.add(.{ .parent = 1, .full = child_on_full, .slot = t + 1 });
    const verdict = choice("invalid", 2);
    const which: u8 = if (verdict == 2) none else verdict;
    invalidate(&tr, which);

    const extends_payload = ptc_majority or child == 0 or child_on_full;
    const on_full = extends_payload and which != 1;
    const child_is_head = child != 0 and child_on_full == on_full and which != 0;
    const actual = tr.head();
    p.expect("head not invalid", !isInvalid(&tr, which, actual));
    const expected = if (which == 0)
        Tree.node(0, .empty)
    else if (child_is_head)
        Tree.node(2, .empty)
    else
        Tree.node(1, if (on_full) .full else .empty);
    p.equal("head block", expected.block, actual.block);
    p.equal("head payload", expected.payload_status, actual.payload_status);
    if (which == 0) return .branch_dropped;
    if (which == 1 and extends_payload) return if (child_is_head) .moved_to_child_on_empty_node else .moved_to_empty_node;
    return if (child_is_head) .child_kept else .full_node_kept;
}

fn noViableNode() enum { no_branch_left, payload_invalid_other_branch_left, branch_left } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 2);
    tr.deliver(0);
    const outdated: tree.Checkpoint = .{ .epoch = tr.anchor.epoch - 1, .root = @splat(0xb0) };
    const full_viable = choice("full_viable", 1) == 1;
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t, .justified = if (full_viable) null else outdated });
    const empty_viable = choice("empty_viable", 1) == 1;
    _ = tr.add(.{ .parent = 0, .full = false, .slot = t, .justified = if (empty_viable) null else outdated });
    tr.vote(0, 1, t, false);
    tr.vote(1, 2, t, false);
    const invalid = choice("invalid", 1) == 1;
    if (invalid) invalidate(&tr, 0);

    const actual = tr.store.getHead() catch {
        p.expect("getHead does not fail", false);
        return .branch_left;
    };
    const full_left = full_viable and !invalid;
    p.equal("no payload", .empty, actual.payload_status);
    if (!full_left and !empty_viable) {
        p.equal("justified block", 0, actual.block);
        return .no_branch_left;
    }
    p.equal("remaining branch", if (full_left) @as(u32, 1) else 2, actual.block);
    return if (invalid and full_viable) .payload_invalid_other_branch_left else .branch_left;
}

fn viableHeads() enum { branch_invalid, leaf_payload_invalid, none_invalid } {
    var tr = Tree.init();
    tickToSlot(&tr, t + 4);
    tr.deliver(0);
    _ = tr.add(.{ .parent = 0, .full = true, .slot = t });
    tr.deliver(1);
    const second_on = choice("second_on", 3);
    _ = tr.add(.{ .parent = second_on / 2, .full = second_on % 2 == 1, .slot = t + 1 });
    tr.deliver(2);
    const third_on = 2 + choice("third_on", 3);
    _ = tr.add(.{ .parent = third_on / 2, .full = third_on % 2 == 1, .slot = t + 2 });
    tr.deliver(3);
    const which = invalidChoice(3);
    invalidate(&tr, which);

    const heads = tr.store.viableHeads(tr.store.allocator) catch unreachable;
    var expected: usize = 0;
    var branch_invalid = false;
    for (0..tr.count) |block| {
        for (statuses) |status| {
            const node = Tree.node(@intCast(block), status);
            var leaf = status != .pending;
            for (1..tr.count) |child| {
                if (tr.parentNode(@intCast(child)).eql(node)) leaf = false;
            }
            const invalid = isInvalid(&tr, which, node);
            if (invalid and !leaf) branch_invalid = true;
            const root = tree.rootOf(@intCast(block));
            var listed: usize = 0;
            for (heads) |viable| {
                if (viable.root[0] == root[0] and viable.payload_status == status) listed += 1;
            }
            const count: usize = @intFromBool(leaf and !invalid);
            p.equal("listed", count, listed);
            expected += count;
        }
    }
    p.equal("no other head", expected, heads.len);
    if (which == none) return .none_invalid;
    return if (branch_invalid) .branch_invalid else .leaf_payload_invalid;
}
