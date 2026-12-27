const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");
const choose = tree.choose;

const Tree = tree.Tree;
const Node = tree.Node;
const PayloadStatus = fc.store.PayloadStatus;
const SPE = tree.SPE;
const t = tree.t;
const unit = tree.unit;
/// Fixed voters get the maximum, so few comparisons between nodes depend on the symbolic balances.
const max_increments = tree.preset.MAX_EFFECTIVE_BALANCE_ELECTRA / unit;
const half_increments = max_increments / 2;

const prefix = "fork_choice.gloas_votes.";
const small_tree = "Gloas, block 1 on the anchor, block 2 on block 1's full node, block 3 on its empty node, all older than the previous slot, no proposer boost, ";
const siblings = "Gloas, sibling blocks 1 and 2 on the anchor with block 1's payload delivered, both older than the previous slot, no proposer boost, ";

pub const properties = .{
    p.property(
        prefix ++ "weight",
        "Spec `get_attestation_score`, `get_weight`. A node's weight is the justified balance of every validator whose latest vote supports that node or a node built on it.",
        small_tree ++ "four voters on different nodes in five spreads, 0..2048 increments for one, 1..2048 for another and 2048 for the rest, one of the first two voting on each node in some spread, checked on all twelve nodes",
        weight,
    ),
    p.property(
        prefix ++ "supportedNode",
        "Spec `get_supported_node`. A vote from the block's own slot supports its pending node. A later vote supports its full node when the payload-present index is 1, else its empty node.",
        "Gloas, one block with its payload delivered and one child on each of its empty and full nodes, all older than the previous slot, vote slot 0..3 after the block, index 0 or 1, one voter with 0..2048 increments",
        supportedNode,
    ),
    p.property(
        prefix ++ "voteValidity",
        "Spec `validate_on_attestation`. A vote whose slot has ended counts only if that slot is in its target epoch, its block and target are known, the block is not newer than the vote, the target is the block's checkpoint, and the index is 0, or 1 for a delivered payload of a block from an earlier slot. A vote from the wire also needs a target in the current or previous epoch. A rejected vote adds no weight and is not kept for later.",
        "Gloas, two blocks in consecutive epochs with only the first payload delivered, five valid votes and eleven that each fail at least one check, one voter with 1..2048 increments and no earlier vote. When a vote's slot must have ended is in voteTiming",
        voteValidity,
    ),
    p.property(
        prefix ++ "latestMessage",
        "Spec `update_latest_messages`. A validator's vote is replaced only by a vote from a strictly later slot, whichever nodes the two votes support and whichever arrives first.",
        small_tree ++ "every ordered pair of six votes from four slots and two epochs, 1..2048 increments for the voter, three other fixed voters, head read between the votes",
        latestMessage,
    ),
    p.property(
        prefix ++ "voteTiming",
        "Spec `validate_on_attestation`. A vote whose slot has ended counts at once. A vote adds no weight until its slot has ended, and the validator's older vote counts until then.",
        siblings ++ "one voter with 1..2048 increments and an older vote for block 2, whose new vote is for block 1's empty or full node in the previous, current or next slot, one other fixed voter, weights read on receipt and in the last millisecond of the vote's slot",
        voteTiming,
    ),
    p.property(
        prefix ++ "queuedVotes",
        "Lodestar, departs from spec `validate_on_attestation`. The spec rejects a vote whose slot has not ended. The Store queues it and applies it on the tick that ends its slot, and no queued vote delays another validator's.",
        siblings ++ "two voters with 1..2048 increments, each voting for the previous, current or next slot, weights read at three slot starts and in the last millisecond of the first slot",
        queuedVotes,
    ),
    p.property(
        prefix ++ "queuedDoubleVote",
        "Lodestar, departs from spec `validate_on_attestation`. The spec rejects votes whose slot has not ended. The Store queues one vote per validator: a vote from a later slot replaces the queued one, and within a slot the first to arrive stays. A replaced vote never counts.",
        siblings ++ "1..2048 increments for a voter with an applied older vote, two fixed voters, each new vote for the current or next slot, the first for block 1's empty node and the second for its full node or block 2, weights read before the votes are due and at both slot starts after. Two such votes from the wire share a target epoch, so only a validator who signed a slashable double vote is affected",
        queuedDoubleVote,
    ),
    p.property(
        prefix ++ "headFromVotes",
        "Spec `get_head`, `get_payload_status_tiebreaker`. The head follows the heavier branch at each fork. A tie between blocks goes to the lexicographically greater root and a tie between payload nodes goes to full.",
        "Gloas, sibling blocks 1 and 2, either one with the greater root, block 3 on block 1's empty node and block 4 on its full node, one voter on each block, 1 increment for block 1's voter, 0..2048 for block 2's, 1..2048 for block 3's and 1024 for block 4's, all blocks older than the previous slot, no proposer boost",
        headFromVotes,
    ),
    p.property(
        prefix ++ "slashing",
        "Spec `on_attester_slashing`, `get_attestation_score`, `update_latest_messages`. After an attester slashing, an equivocator's votes add no weight to any node, whether they arrived before or after it, and its latest message does not change. Every other validator's votes still count.",
        siblings ++ "every nonempty set of equivocators from two voters and a validator with no vote, a third voter who signed only one side, 1..2048 increments for all but the third. Each voter has one applied and one queued vote before the slashing, and all four validators then sign one later attestation",
        slashing,
    ),
    p.property(
        prefix ++ "balanceChange",
        "Spec `get_weight`, `update_checkpoints`, `on_tick_per_slot`. When the justified checkpoint moves, every existing vote weighs its validator's balance in the state of the new checkpoint.",
        "Gloas, sibling blocks on a justifiable parent, four voters, old and new balance of 0..2048 increments for one, one voter dropping from 2048 to 0 and one to 2047, checkpoint moved by a block import or at an epoch start, with one vote unchanged, replaced or due in that same tick. The state provider returns the new balances only for the new checkpoint's epoch and root",
        balanceChange,
    ),
    p.property(
        prefix ++ "inactiveOrSlashed",
        "Spec `get_attestation_score`. A validator who is inactive or slashed in the justified state adds no weight to any node, and its vote counts once a later justified state has it active and unslashed.",
        "Gloas, sibling blocks on a justifiable parent, four voters who all count at first, one or both of two voters inactive or slashed in the next justified state and none in the one after, 1..2048 increments for one of those two, 1024 for the other and 2048 for the rest, one vote each before the first change, and one of the two voting again after it. The state provider reports inactive and slashed as one flag",
        inactiveOrSlashed,
    ),
    p.property(
        prefix ++ "headAfterTick",
        "Spec `get_head`, `on_tick_per_slot`, `is_previous_slot_payload_decision`. The head read right after a slot tick no longer counts the previous slot's proposer boost. A delivered block that is now two slots old, with no votes on its empty or full node, takes its full node.",
        "Gloas, sibling blocks 1 and 2 with block 1's payload delivered, a timely boosted child on block 1's empty node, one applied vote for each sibling, 1024 increments for block 1 and 0..2048 for block 2, 4096 increments that do not vote, head read before the tick",
        headAfterTick,
    ),
    p.property(
        prefix ++ "headAfterQueuedVotes",
        "Lodestar, departs from spec `validate_on_attestation`. The head read right after a slot tick already uses the queued votes that the tick applied. The spec rejects those votes instead of queueing them.",
        "Gloas, a delivered block, a timely boosted child on its empty node, one queued vote with 1024 increments for the full node and one with 0..2048 for the empty node or the child, head read before the tick",
        headAfterQueuedVotes,
    ),
    p.property(
        prefix ++ "headAfterPayload",
        "Spec `get_head`, `on_execution_payload_envelope`, `get_payload_status_tiebreaker`. The head read right after a payload arrives is the block's full node, unless votes for its empty node outweigh it.",
        "Gloas, one block 0..2 slots old whose payload arrives, at most one empty-node voter with 0..2048 increments, no PTC votes and no boost on a child, head read before the payload",
        headAfterPayload,
    ),
};

const Vote = struct { block: u8, slot: u64, present: bool = false };
const Votes = [tree.validator_count]?Vote;

fn balance(comptime name: []const u8, comptime min: u32) u16 {
    const value = p.symbol(name, u32);
    p.assume(value >= min and value <= max_increments);
    return @intCast(value);
}

fn tickSlot(tr: *Tree, slot: u64) void {
    tr.tick(tr.store.slotStartMs(slot));
}

fn cast(tr: *Tree, validator: u64, vote: Vote) void {
    tr.vote(validator, vote.block, vote.slot, vote.present);
}

/// Spec `get_supported_node`.
fn supported(tr: *const Tree, vote: Vote) Node {
    if (tr.slots[vote.block] < vote.slot) return Tree.node(vote.block, if (vote.present) .full else .empty);
    return Tree.node(vote.block, .pending);
}

/// Spec `get_attestation_score` for the votes the property recorded. Wrapping, because each checked
/// operation on a symbolic balance costs a solver query. Four balances cannot overflow a u64.
fn score(tr: *const Tree, votes: *const Votes, node: Node) u64 {
    var total: u64 = 0;
    for (votes, tree.increments) |maybe_vote, increment| {
        const vote = maybe_vote orelse continue;
        if (tr.descends(supported(tr, vote), node)) total +%= @as(u64, increment) *% unit;
    }
    return total;
}

fn expectWeights(comptime label: []const u8, tr: *Tree, votes: *const Votes) void {
    var wrong: u64 = 0;
    for (0..tr.count) |block| {
        for ([_]PayloadStatus{ .pending, .empty, .full }) |status| {
            const node = Tree.node(@intCast(block), status);
            wrong |= score(tr, votes, node) ^ tr.weight(node);
        }
    }
    p.equal(label, 0, wrong);
}

fn smallTree() Tree {
    var tr = Tree.init();
    tickSlot(&tr, t + 4);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = true });
    _ = tr.add(.{ .parent = 1, .slot = t + 2, .full = false });
    tr.deliver(2);
    return tr;
}

/// Votes on every node of `smallTree` that can have one. The last is from the previous epoch.
const small_tree_votes = [_]Vote{
    .{ .block = 0, .slot = t + 3 },
    .{ .block = 1, .slot = t + 3, .present = true },
    .{ .block = 3, .slot = t + 2 },
    .{ .block = 1, .slot = t },
    .{ .block = 2, .slot = t + 3 },
    .{ .block = 2, .slot = t + 1 },
    .{ .block = 1, .slot = t + 3 },
    .{ .block = 2, .slot = t + 3, .present = true },
    .{ .block = 3, .slot = t + 3 },
    .{ .block = 0, .slot = t - 1 },
};

fn weight() void {
    tree.increments = .{ balance("balance_0", 0), balance("balance_1", 1), max_increments, max_increments };
    var tr = smallTree();
    const spread = choose("spread", 5);
    var votes: Votes = undefined;
    for (&votes, [_]usize{ 0, 5, 2, 7 }, 0..) |*vote, offset, validator| {
        vote.* = small_tree_votes[(spread + offset) % small_tree_votes.len];
        cast(&tr, validator, vote.*.?);
    }
    expectWeights("weights", &tr, &votes);
}

fn supportedNode() enum { pending, empty, full } {
    const increment = balance("balance", 0);
    tree.increments = .{ increment, 0, 0, 0 };
    var tr = Tree.init();
    tickSlot(&tr, t + 4);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = true });
    const offset = choose("offset", 4);
    const present = offset > 0 and choose("index", 2) == 1;
    tr.vote(0, 1, t + offset, present);
    const gwei = @as(u64, increment) * unit;
    p.equal("pending weight", gwei, tr.weight(Tree.node(1, .pending)));
    p.equal("empty weight", if (offset > 0 and !present) gwei else 0, tr.weight(Tree.node(1, .empty)));
    p.equal("full weight", if (present) gwei else 0, tr.weight(Tree.node(1, .full)));
    p.equal("children", 0, tr.weight(Tree.node(2, .pending)) | tr.weight(Tree.node(3, .pending)));
    if (offset == 0) return .pending;
    return if (present) .full else .empty;
}

const ValidityCase = struct {
    block: u8,
    slot: u64,
    target_epoch: u64,
    target: u8,
    index: u64 = 0,
    from_block: bool = false,
    valid: bool = false,
};

const epoch = t / SPE;
const validity_cases = [_]ValidityCase{
    .{ .block = 1, .slot = t + 1, .target_epoch = epoch, .target = 0, .valid = true },
    .{ .block = 1, .slot = t + 2, .target_epoch = epoch, .target = 0, .index = 1, .valid = true },
    .{ .block = 1, .slot = t + SPE + 1, .target_epoch = epoch + 1, .target = 1, .valid = true },
    .{ .block = 2, .slot = t + SPE, .target_epoch = epoch + 1, .target = 2, .valid = true },
    // Only a vote from gossip needs a target in the current or previous epoch.
    .{ .block = 0, .slot = t - 1, .target_epoch = epoch - 1, .target = 0, .from_block = true, .valid = true },
    .{ .block = 0, .slot = t - 1, .target_epoch = epoch - 1, .target = 0 },
    .{ .block = 2, .slot = t + 2 * SPE, .target_epoch = epoch + 2, .target = 2 },
    // The target epoch is not the slot's epoch.
    .{ .block = 1, .slot = t + 2, .target_epoch = epoch + 1, .target = 1 },
    // Block 3 is not in the store.
    .{ .block = 1, .slot = t + 2, .target_epoch = epoch, .target = 3 },
    .{ .block = 3, .slot = t + 2, .target_epoch = epoch, .target = 0 },
    // The vote is older than its block.
    .{ .block = 1, .slot = t, .target_epoch = epoch, .target = 0 },
    // The index is not 0 or 1, is 1 in the block's own slot, or is 1 without the payload.
    .{ .block = 1, .slot = t + 2, .target_epoch = epoch, .target = 0, .index = 2 },
    .{ .block = 1, .slot = t + 1, .target_epoch = epoch, .target = 0, .index = 1 },
    .{ .block = 2, .slot = t + SPE + 1, .target_epoch = epoch + 1, .target = 2, .index = 1 },
    // The target is not the block's checkpoint at the target epoch.
    .{ .block = 1, .slot = t + 2, .target_epoch = epoch, .target = 1 },
    .{ .block = 2, .slot = t + SPE + 1, .target_epoch = epoch + 1, .target = 1 },
};

fn voteValidity() enum { rejected, counted } {
    tree.increments = .{ balance("balance", 1), 0, 0, 0 };
    var tr = Tree.init();
    tickSlot(&tr, t + SPE + 2);
    _ = tr.add(.{ .parent = 0, .slot = t + 1, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = t + SPE, .full = false });
    tr.deliver(1);
    _ = tr.head();
    const case = validity_cases[choose("case", validity_cases.len)];
    const data: fc.store.AttestationData = .{
        .slot = case.slot,
        .index = case.index,
        .beacon_block_root = tree.rootOf(case.block),
        .source = tr.anchor,
        .target = .{ .epoch = case.target_epoch, .root = tree.rootOf(case.target) },
    };
    const accepted = if (tr.store.onAttestationData(&data, &.{0}, case.from_block)) |_| true else |_| false;
    p.equal("accepted", case.valid, accepted);
    var votes: Votes = @splat(null);
    if (case.valid) votes[0] = .{ .block = case.block, .slot = case.slot, .present = case.index == 1 };
    expectWeights("weights", &tr, &votes);
    p.equal("nothing queued", 0, tr.store.queuedVoteCount());
    p.equal("a latest message only for a valid vote", case.valid, tr.store.latestMessage(0) != null);
    return if (case.valid) .counted else .rejected;
}

/// Votes in four slots and two epochs, the last three in the same slot.
const slot_votes = [_]Vote{
    .{ .block = 0, .slot = t - 1 },
    .{ .block = 1, .slot = t },
    .{ .block = 2, .slot = t + 1 },
    .{ .block = 1, .slot = t + 3 },
    .{ .block = 2, .slot = t + 3, .present = true },
    .{ .block = 3, .slot = t + 3 },
};

fn latestMessage() enum { replaced, kept_older, kept_same_slot } {
    tree.increments = .{ max_increments, balance("voter", 1), max_increments, max_increments };
    var tr = smallTree();
    var votes: Votes = .{ .{ .block = 1, .slot = t + 3 }, null, .{ .block = 2, .slot = t + 3, .present = true }, .{ .block = 3, .slot = t + 3 } };
    for ([_]u8{ 0, 2, 3 }) |validator| cast(&tr, validator, votes[validator].?);
    const first = slot_votes[choose("first", slot_votes.len)];
    cast(&tr, 1, first);
    _ = tr.head();
    const second = slot_votes[choose("second", slot_votes.len)];
    cast(&tr, 1, second);
    votes[1] = if (second.slot > first.slot) second else first;
    expectWeights("weights", &tr, &votes);
    if (second.slot > first.slot) return .replaced;
    return if (second.slot == first.slot) .kept_same_slot else .kept_older;
}

fn siblingTree(slot: u64) Tree {
    var tr = Tree.init();
    tickSlot(&tr, slot);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    tr.deliver(1);
    return tr;
}

fn dueVotes(votes: *const Votes, current_slot: u64) Votes {
    var due: Votes = @splat(null);
    for (votes, &due) |maybe_vote, *out| {
        const vote = maybe_vote orelse continue;
        if (vote.slot < current_slot) out.* = vote;
    }
    return due;
}

fn voteTiming() enum { previous_slot, current_slot, next_slot } {
    const now = t + 4;
    tree.increments = .{ balance("voter", 1), max_increments, 0, 0 };
    var tr = siblingTree(now);
    var votes: Votes = .{ .{ .block = 2, .slot = now - 2 }, .{ .block = 1, .slot = now - 1, .present = true }, null, null };
    for (votes[0..2], 0..) |vote, validator| cast(&tr, validator, vote.?);
    _ = tr.head();
    const offset = choose("slot", 3);
    const vote: Vote = .{ .block = 1, .slot = now - 1 + offset, .present = choose("index", 2) == 1 };
    cast(&tr, 0, vote);
    if (offset == 0) votes[0] = vote;
    expectWeights("on receipt", &tr, &votes);
    if (offset == 0) return .previous_slot;
    tr.tick(tr.store.slotStartMs(vote.slot + 1) - 1);
    expectWeights("end of the vote's slot", &tr, &votes);
    return if (offset == 1) .current_slot else .next_slot;
}

fn queuedVotes() void {
    const now = t + 4;
    tree.increments = .{ balance("first_balance", 1), balance("second_balance", 1), 0, 0 };
    var tr = siblingTree(now);
    const votes: Votes = .{
        .{ .block = 1, .slot = now - 1 + choose("first_slot", 3), .present = true },
        .{ .block = 2, .slot = now - 1 + choose("second_slot", 3) },
        null,
        null,
    };
    for (votes[0..2], 0..) |vote, validator| cast(&tr, validator, vote.?);
    expectWeights("current slot", &tr, &dueVotes(&votes, now));
    tr.tick(tr.store.slotStartMs(now + 1) - 1);
    expectWeights("end of the current slot", &tr, &dueVotes(&votes, now));
    tickSlot(&tr, now + 1);
    expectWeights("one slot later", &tr, &dueVotes(&votes, now + 1));
    tickSlot(&tr, now + 2);
    expectWeights("two slots later", &tr, &dueVotes(&votes, now + 2));
}

fn queuedDoubleVote() enum { same_slot, second_later, second_earlier } {
    const now = t + 4;
    tree.increments = .{ max_increments, balance("voter", 1), max_increments, 0 };
    var tr = siblingTree(now);
    var votes: Votes = .{ .{ .block = 1, .slot = now - 1 }, .{ .block = 2, .slot = now - 1 }, .{ .block = 1, .slot = now - 1, .present = true }, null };
    for (votes[0..3], 0..) |vote, validator| cast(&tr, validator, vote.?);
    _ = tr.head();

    const first: Vote = .{ .block = 1, .slot = now + choose("first_slot", 2) };
    const second_votes = [_]Vote{ .{ .block = 2, .slot = 0 }, .{ .block = 1, .slot = 0, .present = true } };
    var second = second_votes[choose("second_node", second_votes.len)];
    second.slot = now + choose("second_slot", 2);
    cast(&tr, 1, first);
    cast(&tr, 1, second);
    expectWeights("before either is due", &tr, &votes);
    const kept = if (second.slot > first.slot) second else first;
    tickSlot(&tr, now + 1);
    if (kept.slot == now) votes[1] = kept;
    expectWeights("one slot later", &tr, &votes);
    tickSlot(&tr, now + 2);
    votes[1] = kept;
    expectWeights("two slots later", &tr, &votes);
    if (first.slot == second.slot) return .same_slot;
    return if (second.slot > first.slot) .second_later else .second_earlier;
}

/// The first byte decides the order, and every later byte of `lower_root` is the greater one.
const lower_root: tree.Root = .{0x10} ++ @as([31]u8, @splat(0xff));
const greater_root: tree.Root = .{0x11} ++ @as([31]u8, @splat(0));

/// `Tree.add` with a chosen root per block, because its own roots grow in import order.
fn addWithRoots(tr: *Tree, roots: []const tree.Root, new: tree.NewBlock) void {
    const index = tr.count;
    tr.store.onBlockSummary(.{
        .root = roots[index],
        .parent_root = roots[new.parent],
        .slot = new.slot,
        .proposer_index = index,
        .state_root = roots[index],
        .fork = tree.config.forkSeq(new.slot),
        .justified_checkpoint = tr.anchor,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = tr.anchor,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = tree.hashOf(index),
        .bid_parent_block_hash = if (new.full) tree.hashOf(new.parent) else tr.bidParentHash(new.parent),
        .execution_status = .syncing,
    }) catch unreachable;
    tr.parents[index] = new.parent;
    tr.on_full[index] = new.full;
    tr.slots[index] = new.slot;
    tr.count += 1;
}

fn castWithRoots(tr: *Tree, roots: []const tree.Root, validator: u64, vote: Vote) void {
    var data = tr.attestationData(vote.block, vote.slot, vote.present);
    data.beacon_block_root = roots[vote.block];
    data.target.root = roots[tr.checkpointBlock(vote.block, data.target.epoch)];
    tr.store.onAttestationData(&data, &.{validator}, false) catch unreachable;
}

fn headFromVotes() enum { right_heavier, right_by_root, left_by_root, left_empty, left_full, left_full_tie } {
    tree.increments = .{ 1, balance("on_block_2", 0), balance("on_block_3", 1), half_increments };
    const right_greater = choose("right_has_greater_root", 2) == 1;
    const roots = [_]tree.Root{
        tree.rootOf(0),
        if (right_greater) lower_root else greater_root,
        if (right_greater) greater_root else lower_root,
        tree.rootOf(3),
        tree.rootOf(4),
    };
    var tr = Tree.init();
    tickSlot(&tr, t + 4);
    addWithRoots(&tr, &roots, .{ .parent = 0, .slot = t, .full = false });
    addWithRoots(&tr, &roots, .{ .parent = 0, .slot = t, .full = false });
    tr.store.onExecutionPayloadEnvelope(roots[1], .syncing) catch unreachable;
    addWithRoots(&tr, &roots, .{ .parent = 1, .slot = t + 1, .full = false });
    addWithRoots(&tr, &roots, .{ .parent = 1, .slot = t + 1, .full = true });
    const votes: Votes = .{ .{ .block = 1, .slot = t }, .{ .block = 2, .slot = t + 3 }, .{ .block = 3, .slot = t + 3 }, .{ .block = 4, .slot = t + 1 } };
    for (votes, 0..) |vote, validator| castWithRoots(&tr, &roots, validator, vote.?);
    const head = tr.head();
    p.equal("empty node of the head block", PayloadStatus.empty, head.payload_status);
    const left = score(&tr, &votes, Tree.node(1, .pending));
    const right = score(&tr, &votes, Tree.node(2, .pending));
    if (right > left or (right == left and right_greater)) {
        p.equal("right branch", 2, head.block);
        return if (right == left) .right_by_root else .right_heavier;
    }
    const empty = score(&tr, &votes, Tree.node(1, .empty));
    const full = score(&tr, &votes, Tree.node(1, .full));
    p.equal("left branch", @as(u32, if (empty > full) 3 else 4), head.block);
    if (right == left) return .left_by_root;
    if (empty > full) return .left_empty;
    return if (empty == full) .left_full_tie else .left_full;
}

/// `equivocators` sign both votes, validator 2 only the first.
fn slashSet(tr: *Tree, equivocators: [tree.validator_count]bool) void {
    const slot = tr.store.currentSlot() - 1;
    var data_1 = tr.attestationData(1, slot, false);
    data_1.beacon_block_root = @splat(0xa2);
    var data_2 = data_1;
    data_2.beacon_block_root = @splat(0xa3);
    var signers_1: [tree.validator_count]u64 = undefined;
    var signers_2: [tree.validator_count]u64 = undefined;
    var count_1: usize = 0;
    var count_2: usize = 0;
    for (equivocators, 0..) |equivocates, validator| {
        if (equivocates or validator == 2) {
            signers_1[count_1] = validator;
            count_1 += 1;
        }
        if (equivocates) {
            signers_2[count_2] = validator;
            count_2 += 1;
        }
    }
    tr.store.onAttesterSlashingData(&data_1, signers_1[0..count_1], &data_2, signers_2[0..count_2]) catch unreachable;
}

fn slashing() enum { voted, without_vote, voted_and_without_vote } {
    const now = t + 4;
    tree.increments = .{ balance("balance_0", 1), balance("balance_1", 1), max_increments, balance("balance_3", 1) };
    var tr = siblingTree(now);
    var votes: Votes = .{ .{ .block = 1, .slot = now - 1 }, .{ .block = 2, .slot = now - 1 }, .{ .block = 1, .slot = now - 1, .present = true }, null };
    for (votes[0..3], 0..) |vote, validator| cast(&tr, validator, vote.?);
    _ = tr.head();
    const queued: Votes = .{ .{ .block = 2, .slot = now }, .{ .block = 1, .slot = now }, .{ .block = 2, .slot = now }, null };
    for (queued[0..3], 0..) |vote, validator| cast(&tr, validator, vote.?);

    const set = choose("equivocators", 7) + 1;
    const equivocates = [_]bool{ set & 1 != 0, set & 2 != 0, false, set & 4 != 0 };
    slashSet(&tr, equivocates);
    for (&votes, equivocates) |*vote, slashed| {
        if (slashed) vote.* = null;
    }
    expectWeights("after the slashing", &tr, &votes);

    tickSlot(&tr, now + 1);
    for (&votes, queued, equivocates) |*vote, new, slashed| {
        if (!slashed) vote.* = new;
    }
    expectWeights("after the queued votes are due", &tr, &votes);

    const later: Vote = .{ .block = 1, .slot = now + 1 };
    const data = tr.attestationData(later.block, later.slot, false);
    tr.store.onAttestationData(&data, &.{ 0, 1, 2, 3 }, false) catch unreachable;
    tickSlot(&tr, now + 2);
    for (&votes, equivocates) |*vote, slashed| {
        if (!slashed) vote.* = later;
    }
    expectWeights("after later votes", &tr, &votes);
    for (equivocates[0..2], 0..) |slashed, validator| {
        const expected = if (slashed) now - 1 else later.slot;
        p.equal("an equivocator's message stays as it was", expected, tr.store.latestMessage(validator).?.slot);
    }
    p.equal("no first message for an equivocator", equivocates[3], tr.store.latestMessage(3) == null);
    if (!equivocates[3]) return .voted;
    return if (set == 4) .without_vote else .voted_and_without_vote;
}

const JustifiedState = struct {
    checkpoint: tree.Checkpoint,
    increments: [tree.validator_count]u16,
    /// Active and not slashed.
    counted: [tree.validator_count]bool = @splat(true),
};

/// The state the store must load next.
var next_state: JustifiedState = undefined;

fn sameCheckpoint(a: tree.Checkpoint, b: tree.Checkpoint) bool {
    return a.epoch == b.epoch and std.mem.eql(u8, &a.root, &b.root);
}

/// Any checkpoint but the one of `next_state` gets 1 increment each, which no property expects.
fn nextStateBalances(_: *anyopaque, allocator: std.mem.Allocator, checkpoint: tree.Checkpoint) anyerror!fc.JustifiedBalances {
    const known = sameCheckpoint(checkpoint, next_state.checkpoint);
    const values = try allocator.dupe(u16, if (known) &next_state.increments else &@as([tree.validator_count]u16, @splat(1)));
    errdefer allocator.free(values);
    var active_unslashed = try std.bit_set.Dynamic.initFull(allocator, values.len);
    if (known) {
        for (next_state.counted, 0..) |counted, validator| {
            if (!counted) active_unslashed.unset(validator);
        }
    }
    return .{ .effective_balance_increments = values, .active_unslashed = active_unslashed };
}

/// Blocks 2 and 3 on block 1, which can be justified in the previous epoch. Block 2's payload is
/// delivered.
fn justifiableTree(vtable: *fc.StateProvider.VTable) Tree {
    var tr = Tree.init();
    vtable.* = tr.store.provider.vtable.*;
    vtable.justifiedBalances = nextStateBalances;
    tr.store.provider.vtable = vtable;
    tickSlot(&tr, t + 3);
    _ = tr.add(.{ .parent = 0, .slot = t - SPE, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = t, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = t, .full = false });
    tr.deliver(2);
    return tr;
}

fn balanceChange() enum { block_import, epoch_start } {
    tree.increments = .{ balance("old", 0), max_increments, max_increments, max_increments };
    var vtable: fc.StateProvider.VTable = undefined;
    var tr = justifiableTree(&vtable);
    var votes: Votes = .{ .{ .block = 2, .slot = t + 1 }, .{ .block = 3, .slot = t + 1 }, .{ .block = 2, .slot = t + 1, .present = true }, .{ .block = 2, .slot = t + 1, .present = true } };
    for (votes, 0..) |vote, validator| cast(&tr, validator, vote.?);
    expectWeights("old balances", &tr, &votes);

    const newer: tree.Checkpoint = .{ .epoch = t / SPE - 1, .root = tree.rootOf(1) };
    const at_epoch_start = choose("at_epoch_start", 2);
    const revote = choose("revote", 3);
    p.assume(at_epoch_start == 1 or revote <= 1);
    next_state = .{ .checkpoint = newer, .increments = .{ balance("new", 0), 0, max_increments - 1, max_increments } };
    if (at_epoch_start == 0) {
        replaceVote(&tr, &votes, revote, t + 2);
        _ = tr.add(.{ .parent = 3, .slot = t + 2, .full = false, .justified = newer });
    } else {
        _ = tr.add(.{ .parent = 3, .slot = t + 2, .full = false, .unrealized_justified = newer });
        expectWeights("until the epoch start", &tr, &votes);
        replaceVote(&tr, &votes, revote, t + SPE - 1);
        tickSlot(&tr, t + SPE);
    }
    p.expect("justified checkpoint", sameCheckpoint(newer, tr.store.justified_checkpoint));
    tree.increments = next_state.increments;
    expectWeights("new balances", &tr, &votes);
    return if (at_epoch_start == 1) .epoch_start else .block_import;
}

fn replaceVote(tr: *Tree, votes: *Votes, revote: u32, last_slot: u64) void {
    const vote: Vote = switch (revote) {
        0 => return,
        1 => .{ .block = 3, .slot = t + 2 },
        else => .{ .block = 3, .slot = last_slot },
    };
    cast(tr, 0, vote);
    votes[0] = vote;
}

fn inactiveOrSlashed() enum { one_uncounted, both_uncounted } {
    const increments = [_]u16{ balance("balance", 1), half_increments, max_increments, max_increments };
    tree.increments = increments;
    var vtable: fc.StateProvider.VTable = undefined;
    var tr = justifiableTree(&vtable);
    var votes: Votes = .{ .{ .block = 2, .slot = t + 1 }, .{ .block = 3, .slot = t + 1 }, .{ .block = 2, .slot = t + 1, .present = true }, .{ .block = 3, .slot = t } };
    for (votes, 0..) |vote, validator| cast(&tr, validator, vote.?);
    expectWeights("all count", &tr, &votes);

    const set = choose("uncounted", 3) + 1;
    const counted = [_]bool{ set & 1 == 0, set & 2 == 0, true, true };
    next_state = .{ .checkpoint = .{ .epoch = t / SPE - 1, .root = tree.rootOf(1) }, .increments = increments, .counted = counted };
    _ = tr.add(.{ .parent = 3, .slot = t + 2, .full = false, .justified = next_state.checkpoint });
    for (&tree.increments, counted) |*increment, counts| {
        if (!counts) increment.* = 0;
    }
    expectWeights("votes from before the change", &tr, &votes);
    votes[0] = .{ .block = 3, .slot = t + 2 };
    cast(&tr, 0, votes[0].?);
    expectWeights("a vote from after the change", &tr, &votes);

    next_state = .{ .checkpoint = .{ .epoch = t / SPE, .root = tree.rootOf(2) }, .increments = increments };
    _ = tr.add(.{ .parent = 2, .slot = t + 2, .full = false, .justified = next_state.checkpoint });
    tree.increments = increments;
    expectWeights("all count again", &tr, &votes);
    return if (set == 3) .both_uncounted else .one_uncounted;
}

fn headAfterTick() enum { boost_dropped, full_node, same_head } {
    tree.increments = .{ half_increments, balance("for_block_2", 0), max_increments, max_increments };
    var tr = Tree.init();
    tickSlot(&tr, t + 1);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    tr.deliver(1);
    const votes: Votes = .{ .{ .block = 1, .slot = t }, .{ .block = 2, .slot = t }, null, null };
    for (votes[0..2], 0..) |vote, validator| cast(&tr, validator, vote.?);
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = false });
    const before = tr.head();

    tickSlot(&tr, t + 2);
    const head = tr.head();
    const first_wins = tree.increments[0] > tree.increments[1];
    p.equal("block", @as(u32, if (first_wins) 1 else 2), head.block);
    p.equal("payload node", if (first_wins) PayloadStatus.full else PayloadStatus.empty, head.payload_status);
    expectWeights("weights without the boost", &tr, &votes);
    if (first_wins) return .full_node;
    return if (before.block == 3) .boost_dropped else .same_head;
}

fn headAfterQueuedVotes() enum { full, empty } {
    tree.increments = .{ balance("against_full", 0), half_increments, 32, 32 };
    var tr = Tree.init();
    tickSlot(&tr, t + 1);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    tr.deliver(1);
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = false });
    const against: u8 = if (choose("against_full_on_child", 2) == 1) 2 else 1;
    const votes: Votes = .{ .{ .block = against, .slot = t + 1 }, .{ .block = 1, .slot = t + 1, .present = true }, null, null };
    for (votes[0..2], 0..) |vote, validator| cast(&tr, validator, vote.?);
    const before = tr.head();
    p.expect("boosted child is the head before the tick", before.block == 2 and before.payload_status == .empty);

    tickSlot(&tr, t + 2);
    const head = tr.head();
    const empty = score(&tr, &votes, Tree.node(1, .empty));
    const full = score(&tr, &votes, Tree.node(1, .full));
    if (empty > full) {
        p.expect("child on the empty node", head.block == 2 and head.payload_status == .empty);
        return .empty;
    }
    p.expect("full node", head.block == 1 and head.payload_status == .full);
    expectWeights("weights without the boost", &tr, &votes);
    return .full;
}

fn headAfterPayload() enum { full, empty_by_votes } {
    const increment = balance("empty_voter", 0);
    tree.increments = .{ increment, 32, 32, 32 };
    var tr = Tree.init();
    tickSlot(&tr, t + 1);
    _ = tr.add(.{ .parent = 0, .slot = t, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = t + 1, .full = false });
    const age = choose("age", 3);
    tickSlot(&tr, t + 1 + age);
    if (age == 2) tr.vote(0, 2, t + 2, false);
    const before = tr.head();
    p.expect("empty before the payload", before.block == 2 and before.payload_status == .empty);
    tr.deliver(2);
    const after = tr.head();
    p.equal("same block", 2, after.block);
    const outvoted = age == 2 and increment > 0;
    p.equal("payload decision", if (outvoted) PayloadStatus.empty else PayloadStatus.full, after.payload_status);
    return if (outvoted) .empty_by_votes else .full;
}
