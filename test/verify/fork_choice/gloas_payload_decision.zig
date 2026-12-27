const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");
const choice = tree.choose;
const Tree = tree.Tree;
const Node = tree.Node;
const PTC_SIZE = tree.preset.PTC_SIZE;
/// Spec `PTC_SIZE // PAYLOAD_TIMELY_THRESHOLD_DENOMINATOR`, the same for data availability.
const half = PTC_SIZE / 2;
/// Slot of the block whose payload is decided.
const slot = tree.t + 1;

const prefix = "fork_choice.gloas_payload_decision.";

pub const properties = .{
    p.property(
        prefix ++ "thresholds",
        "Spec `payload_timeliness`, `payload_data_availability`. A payload is timely, or its data available, only once it is delivered and if strictly more than half the PTC voted so. The two votes count separately and a silent member counts for neither side.",
        "one block, before and after delivery, half - 1 members vote for and half - 1 against, the last two members each stay silent or cast any vote",
        thresholds,
    ),
    p.property(
        prefix ++ "previousSlotHead",
        "Spec `should_extend_payload`, `get_payload_status_tiebreaker`, `get_weight`. The empty and full nodes of the previous slot's block weigh 0. The head takes the full node unless the payload is missing, or the boosted block builds on the empty node and the PTC majority for timely or for available is missing. This holds even when the boost weight is withheld.",
        "a block and its sibling in the previous slot, no attestations, before and after delivery, half or half + 1 PTC votes for present and for available independently, a next-slot child on the block's empty node after the attestation deadline, or a boosted one on its empty or full node with the sibling by the same proposer or not, or on the sibling by the same proposer",
        previousSlotHead,
    ),
    p.property(
        prefix ++ "otherSlotHead",
        "Spec `get_payload_status_tiebreaker`, `get_node_children`, `should_extend_payload`. With no votes and no proposer boost on a later block, a block that is not from the previous slot resolves to its full node if the payload was delivered, else to its empty node, whatever the PTC voted. `should_extend_payload` is refused for a block of the current slot.",
        "one block in the current slot and two slots back, delivered in its own slot or two slots later, a next-slot child on its empty node whose boost has expired, no PTC votes or a majority against the payload",
        otherSlotHead,
    ),
    p.property(
        prefix ++ "olderSlotVotes",
        "Spec `get_weight`, `get_supported_node`, `get_payload_status_tiebreaker`. In the slot after a block, its pending node weighs the votes from the block's own slot. One slot later the votes for empty and full count and the heavier node wins, with ties going to full.",
        "one block with a delivered payload and one vote in its slot, an unboosted child in the next slot on its empty node, one vote in that slot for the child and one for either node of the block, 1..2048 increments for each of the two voters",
        olderSlotVotes,
    ),
    p.property(
        prefix ++ "shouldBuildOnFull",
        "Spec `should_build_on_full`. A proposer builds on full only from a full head. If the head block is from the slot just before the proposal, a PTC majority for absent or for unavailable also forces empty.",
        "one block, empty head before and after delivery and full head, every u64 proposal slot, half of the PTC votes against the payload, one more member stays silent or casts any vote, the others stay silent",
        shouldBuildOnFull,
    ),
    p.property(
        prefix ++ "ptcVoteSlot",
        "Spec `on_payload_attestation_message`, `notify_ptc_messages`. PTC votes from a block change neither the PTC result nor the head when their slot is not the attested block's slot, and do when it is.",
        "one previous-slot block with a delivered payload and a boosted child on its empty node, a PTC split evenly but for two members who first vote for or against, then the opposite with any u64 slot",
        ptcVoteSlot,
    ),
    p.property(
        prefix ++ "ptcVoteReplaced",
        "Spec `on_payload_attestation_message`. Each PTC position counts once, with its latest vote on both presence and availability.",
        "one delivered payload, a PTC split evenly but for two members who decide both majorities and vote twice, all present and available flags",
        ptcVoteReplaced,
    ),
    p.property(
        prefix ++ "payloadAttestationMessage",
        "Spec `on_payload_attestation_message`. A payload attestation message counts at every PTC position its validator holds. It is ignored for another slot than the block's, and rejected from a non-member or when it arrives on the wire after the block's slot.",
        "one delivered payload, half - 1 or half PTC votes for present and unavailable, one more such message from a validator holding two positions, one position or none, any u64 data slot, current slot at the block or one later, on the wire or from a block",
        payloadAttestationMessage,
    ),
    p.property(
        prefix ++ "messageForUnknownBlock",
        "Spec `on_payload_attestation_message`, `on_execution_payload_envelope`. A payload attestation message or a payload envelope for an unknown block is refused and changes nothing. The same message or envelope counts once the block is imported.",
        "one block in the current slot, sent before and after its import, a message with any present and available flags from a validator that holds half + 1 PTC positions, any u64 data slot before the import and the block's slot after it, on the wire or from a block",
        messageForUnknownBlock,
    ),
    p.property(
        prefix ++ "refusedBlock",
        "Spec `on_block`, `is_parent_node_full`, `is_payload_verified`. A block is refused while its parent is unknown, while it builds on the full node of a parent whose payload is not delivered, and while its slot is in the future. A refused block leaves the head, the boost and the stored blocks as they were. The same block is accepted once none of the three holds.",
        "a parent from the previous slot that is unknown, undelivered or delivered, a block on its empty or full node at any u64 slot after the parent's, sent at the start of a slot and sent again each time one reason is gone, no votes. A block more than two slots ahead is only checked to be refused. The checks against the finalized checkpoint always pass",
        refusedBlock,
    ),
};

fn flag(comptime name: []const u8) bool {
    return choice(name, 2) == 1;
}

const PtcVote = struct { present: bool, available: bool };

fn ptcVote(comptime name: []const u8) PtcVote {
    const flags = choice(name, 4);
    return .{ .present = flags & 1 != 0, .available = flags & 2 != 0 };
}

fn optionalPtcVote(comptime name: []const u8) ?PtcVote {
    const flags = choice(name, 5);
    return if (flags == 4) null else .{ .present = flags & 1 != 0, .available = flags & 2 != 0 };
}

fn isRefused(result: anytype) bool {
    return if (result) |_| false else |_| true;
}

fn addBlock(tr: *Tree) void {
    tr.tick(slot * tree.slot_ms);
    _ = tr.add(.{ .parent = 0, .slot = slot, .full = false });
}

/// All PTC members but the two at `half - 1` and `half` vote, half - 1 for and half - 1 against.
fn splitPtc(tr: *Tree) void {
    tr.ptcVotes(1, 0, half - 1, true, true);
    tr.ptcVotes(1, half + 1, half - 1, false, false);
}

fn expectHead(comptime label: []const u8, tr: *Tree, block: u8, full: bool) void {
    const head = tr.head();
    p.equal(label ++ " block", block, head.block);
    p.equal(label ++ " payload status", if (full) fc.PayloadStatus.full else .empty, head.payload_status);
}

fn thresholds() enum { one_side, same_side } {
    var tr = Tree.init();
    addBlock(&tr);
    splitPtc(&tr);
    var present: [2]u32 = @splat(half - 1);
    var available: [2]u32 = @splat(half - 1);
    const votes = [_]?PtcVote{ optionalPtcVote("first"), optionalPtcVote("second") };
    for (votes, half - 1..) |maybe_vote, position| {
        const vote = maybe_vote orelse continue;
        tr.ptcVotes(1, @intCast(position), 1, vote.present, vote.available);
        present[@intFromBool(vote.present)] += 1;
        available[@intFromBool(vote.available)] += 1;
    }

    const store = &tr.store;
    p.expect("undelivered is never timely", !store.payloadTimeliness(1, true) and store.payloadTimeliness(1, false));
    p.expect("undelivered is never available", !store.payloadDataAvailability(1, true) and store.payloadDataAvailability(1, false));
    tr.deliver(1);
    p.equal("timely", present[1] > half, store.payloadTimeliness(1, true));
    p.equal("not timely", present[0] > half, store.payloadTimeliness(1, false));
    p.equal("available", available[1] > half, store.payloadDataAvailability(1, true));
    p.equal("not available", available[0] > half, store.payloadDataAvailability(1, false));
    return if ((present[1] > half) == (available[1] > half)) .same_side else .one_side;
}

const Child = enum(u32) { late_on_empty, on_sibling, on_empty, on_full };

fn previousSlotHead() enum { full, empty, empty_with_boost_withheld } {
    const sibling = 1;
    const block = 2;
    const child_block = 3;
    const same_proposer = p.symbol("same_proposer", u32);
    p.assume(same_proposer <= 1);
    var tr = Tree.init();
    tr.tick(slot * tree.slot_ms);
    // The block has no votes, so a second timely block by its proposer withholds the child's boost.
    _ = tr.add(.{ .parent = 0, .slot = slot, .full = false, .proposer = block + 1 - same_proposer });
    _ = tr.add(.{ .parent = 0, .slot = slot, .full = false, .proposer = block });
    tr.ptcVotes(block, 0, half, true, true);
    tr.tick((slot + 1) * tree.slot_ms);

    const child: Child = @fromBackingInt(@intCast(choice("child", 4)));
    p.assume(child != .on_sibling or same_proposer == 1);
    if (child == .on_full) tr.deliver(block);
    // Half a slot is past the attestation deadline.
    if (child == .late_on_empty) tr.tick((slot + 1) * tree.slot_ms + tree.slot_ms / 2);
    _ = tr.add(.{ .parent = if (child == .on_sibling) sibling else block, .slot = slot + 1, .full = child == .on_full });
    p.equal("boosted block", if (child == .late_on_empty) null else @as(?u32, child_block), tr.store.blockIndex(tr.store.proposer_boost_root));
    if (child != .on_full) {
        expectHead("undelivered", &tr, if (child == .on_sibling) block else child_block, false);
        p.equal("extends an undelivered payload", false, tr.store.shouldExtendPayload(block) catch unreachable);
        tr.deliver(block);
    }
    const last = ptcVote("last");
    tr.ptcVotes(block, half, 1, last.present, last.available);

    const extend = (last.present and last.available) or child != .on_empty;
    const child_wins = child == .on_full or !extend;
    expectHead("delivered", &tr, if (child_wins) child_block else block, !child_wins);
    p.equal("empty weight", 0, tr.weight(Tree.node(block, .empty)));
    p.equal("full weight", 0, tr.weight(Tree.node(block, .full)));
    if (extend) return .full;
    return if (same_proposer == 1) .empty_with_boost_withheld else .empty;
}

fn otherSlotHead() enum { delivered_at_once, delivered_late } {
    var tr = Tree.init();
    addBlock(&tr);
    expectHead("current slot, undelivered", &tr, 1, false);
    if (flag("against")) tr.ptcVotes(1, 0, half + 1, false, false);
    const at_once = flag("at_once");
    if (at_once) {
        tr.deliver(1);
        expectHead("current slot, delivered", &tr, 1, true);
    }
    p.expect("extension refused", isRefused(tr.store.shouldExtendPayload(1)));

    tr.tick((slot + 1) * tree.slot_ms);
    _ = tr.add(.{ .parent = 1, .slot = slot + 1, .full = false });
    tr.tick((slot + 2) * tree.slot_ms);
    if (!at_once) {
        expectHead("older, undelivered", &tr, 2, false);
        tr.deliver(1);
    }
    expectHead("older, delivered", &tr, 1, true);
    return if (at_once) .delivered_at_once else .delivered_late;
}

fn olderSlotVotes() enum { full, empty } {
    const balances = p.array("increments", u32, 2);
    inline for (balances, 0..) |balance, i| {
        p.assume(balance >= 1 and balance <= 2048);
        tree.increments[i] = @intCast(balance);
    }
    var tr = Tree.init();
    addBlock(&tr);
    tr.deliver(1);
    tr.vote(2, 1, slot, false);
    const own = @as(u64, tree.increments[2]) * tree.unit;
    tr.tick((slot + 1) * tree.slot_ms + tree.slot_ms / 2);
    _ = tr.add(.{ .parent = 1, .slot = slot + 1, .full = false });
    tr.vote(1, 2, slot + 1, false);
    const votes_full = flag("votes_full");
    tr.vote(0, 1, slot + 1, votes_full);
    p.equal("previous-slot pending", own, tr.weight(Tree.node(1, .pending)));

    tr.tick((slot + 2) * tree.slot_ms);
    // Add products, not increments, as the store does, so the solver sees equal terms.
    const vote = @as(u64, balances[0]) * tree.unit;
    const child_vote = @as(u64, balances[1]) * tree.unit;
    const empty_weight = child_vote + if (votes_full) 0 else vote;
    const full_weight = if (votes_full) vote else 0;
    p.equal("older empty", empty_weight, tr.weight(Tree.node(1, .empty)));
    p.equal("older full", full_weight, tr.weight(Tree.node(1, .full)));
    const full = full_weight >= empty_weight;
    expectHead("older", &tr, if (full) 1 else 2, full);
    return if (full) .full else .empty;
}

fn shouldBuildOnFull() enum { other_slot, previous_slot } {
    const proposal_slot = p.symbol("proposal_slot", u64);
    var tr = Tree.init();
    addBlock(&tr);
    tr.ptcVotes(1, 0, half, false, false);
    const empty_head = Tree.node(1, .empty);
    p.equal("empty head, undelivered", false, tr.store.shouldBuildOnFull(empty_head, proposal_slot));
    tr.deliver(1);
    p.equal("empty head", false, tr.store.shouldBuildOnFull(empty_head, proposal_slot));

    const last = optionalPtcVote("last");
    if (last) |vote| tr.ptcVotes(1, half, 1, vote.present, vote.available);
    const majority_against = if (last) |vote| !vote.present or !vote.available else false;
    const previous = proposal_slot == slot + 1;
    p.equal("full head", !(previous and majority_against), tr.store.shouldBuildOnFull(Tree.node(1, .full), proposal_slot));
    return if (previous) .previous_slot else .other_slot;
}

fn ptcVoteSlot() enum { ignored, counted } {
    const vote_slot = p.symbol("vote_slot", u64);
    var tr = Tree.init();
    addBlock(&tr);
    tr.deliver(1);
    splitPtc(&tr);
    tr.tick((slot + 1) * tree.slot_ms);
    _ = tr.add(.{ .parent = 1, .slot = slot + 1, .full = false });

    const first = flag("first");
    tr.ptcVotes(1, half - 1, 2, first, first);
    expectHead("first", &tr, if (first) 1 else 2, first);
    tr.store.onPtcVotes(tree.rootOf(1), vote_slot, &.{ half - 1, half }, !first, !first) catch unreachable;

    const counted = vote_slot == slot;
    const last = first != counted;
    p.equal("timely", last, tr.store.payloadTimeliness(1, true));
    p.equal("available", last, tr.store.payloadDataAvailability(1, true));
    expectHead("last", &tr, if (last) 1 else 2, last);
    return if (counted) .counted else .ignored;
}

fn ptcVoteReplaced() enum { changed, unchanged } {
    var tr = Tree.init();
    addBlock(&tr);
    tr.deliver(1);
    splitPtc(&tr);
    const first = ptcVote("first");
    const last = ptcVote("last");
    tr.ptcVotes(1, half - 1, 2, first.present, first.available);
    tr.ptcVotes(1, half - 1, 2, last.present, last.available);
    p.equal("timely", last.present, tr.store.payloadTimeliness(1, true));
    p.equal("not timely", !last.present, tr.store.payloadTimeliness(1, false));
    p.equal("available", last.available, tr.store.payloadDataAvailability(1, true));
    p.equal("not available", !last.available, tr.store.payloadDataAvailability(1, false));
    return if (first.present == last.present and first.available == last.available) .unchanged else .changed;
}

fn payloadAttestationMessage() enum { other_slot, rejected, counted } {
    const from_block = p.symbol("from_block", u32);
    p.assume(from_block <= 1);
    const data_slot = p.symbol("data_slot", u64);
    var tr = Tree.init();
    addBlock(&tr);
    tr.deliver(1);
    const earlier: u16 = @intCast(half - 1 + choice("earlier", 2));
    tr.ptcVotes(1, 0, earlier, true, false);
    var ptc: [PTC_SIZE]u64 = @splat(9);
    ptc[half] = 0;
    ptc[half + 1] = 0;
    ptc[half + 2] = 1;

    const next_slot = flag("next_slot");
    if (next_slot) tr.tick((slot + 1) * tree.slot_ms);
    const validator = choice("validator", 3);
    const rejected = data_slot == slot and (validator == 2 or (from_block == 0 and next_slot));
    p.equal("rejected", rejected, isRefused(tr.store.onPayloadAttestationMessage(&.{
        .beacon_block_root = tree.rootOf(1),
        .slot = data_slot,
        .payload_present = true,
        .blob_data_available = false,
    }, validator, &ptc, from_block == 1)));

    const counted: u16 = if (data_slot == slot and !rejected) 2 - @as(u16, @intCast(validator)) else 0;
    const majority = earlier + counted > half;
    p.equal("timely", majority, tr.store.payloadTimeliness(1, true));
    p.equal("not available", majority, tr.store.payloadDataAvailability(1, false));
    if (data_slot != slot) return .other_slot;
    return if (rejected) .rejected else .counted;
}

fn messageForUnknownBlock() void {
    const from_block = p.symbol("from_block", u32);
    p.assume(from_block <= 1);
    const early_slot = p.symbol("early_slot", u64);
    const vote = ptcVote("vote");
    var ptc: [PTC_SIZE]u64 = @splat(9);
    @memset(ptc[0 .. half + 1], 0);
    var tr = Tree.init();
    tr.tick(slot * tree.slot_ms);
    var data: fc.store.PayloadAttestationData = .{
        .beacon_block_root = tree.rootOf(1),
        .slot = early_slot,
        .payload_present = vote.present,
        .blob_data_available = vote.available,
    };
    const store = &tr.store;
    p.expect("early message refused", isRefused(store.onPayloadAttestationMessage(&data, 0, &ptc, from_block == 1)));
    p.expect("early envelope refused", isRefused(store.onExecutionPayloadEnvelope(tree.rootOf(1), .syncing)));
    expectHead("before import", &tr, 0, false);

    _ = tr.add(.{ .parent = 0, .slot = slot, .full = false });
    expectHead("imported", &tr, 1, false);
    tr.deliver(1);
    expectHead("delivered", &tr, 1, true);
    p.expect("early message not counted", !store.payloadTimeliness(1, vote.present) and !store.payloadDataAvailability(1, vote.available));
    data.slot = slot;
    store.onPayloadAttestationMessage(&data, 0, &ptc, from_block == 1) catch unreachable;
    p.expect("message counted", store.payloadTimeliness(1, vote.present) and store.payloadDataAvailability(1, vote.available));
}

const refused_parent = 1;
const refused_block = 2;

/// Sends a block whose parent may be unknown, which `Tree.add` cannot do.
fn sendBlock(tr: *Tree, block_slot: u64, on_full: bool) !void {
    const root = tree.rootOf(refused_block);
    try tr.store.onBlockSummary(.{
        .root = root,
        .parent_root = tree.rootOf(refused_parent),
        .slot = block_slot,
        .proposer_index = refused_block,
        .state_root = root,
        .fork = tree.config.forkSeq(slot),
        .justified_checkpoint = tr.anchor,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = tr.anchor,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = tree.hashOf(refused_block),
        // The parent builds on the empty node of the anchor, so its empty node carries `base_hash`.
        .bid_parent_block_hash = if (on_full) tree.hashOf(refused_parent) else tree.base_hash,
        .execution_status = .syncing,
    });
}

const RefusedBlock = enum { accepted_at_once, unknown_parent, undelivered_payload, future_slot, far_future_slot };

fn refusedBlock() RefusedBlock {
    const Parent = enum(u32) { unknown, undelivered, delivered };
    var tr = Tree.init();
    var now: u64 = slot + 1;
    tr.tick(now * tree.slot_ms);
    var parent: Parent = @fromBackingInt(@intCast(choice("parent", 3)));
    if (parent != .unknown) _ = tr.add(.{ .parent = 0, .slot = slot, .full = false });
    if (parent == .delivered) tr.deliver(refused_parent);
    const on_full = flag("on_full");
    const block_slot = p.symbol("block_slot", u64);
    p.assume(block_slot > slot);

    var first_reason: ?RefusedBlock = null;
    // One refusal per reason, a second one for the block two slots ahead, then the accepted call.
    for (0..5) |_| {
        const reason: ?RefusedBlock = if (parent == .unknown)
            .unknown_parent
        else if (on_full and parent == .undelivered)
            .undelivered_payload
        else if (block_slot > now)
            .future_slot
        else
            null;
        p.equal("refused", reason != null, isRefused(sendBlock(&tr, block_slot, on_full)));
        p.equal("block known", reason == null, tr.store.hasBlock(tree.rootOf(refused_block)));
        const current = reason orelse break;
        if (first_reason == null) first_reason = current;
        p.equal("stored blocks", tr.count, tr.store.blocks.len);
        p.equal("boost", 0, tr.store.proposer_boost_root[0]);
        expectHead("refused", &tr, if (parent == .unknown) 0 else refused_parent, parent == .delivered);

        switch (current) {
            .unknown_parent => {
                _ = tr.add(.{ .parent = 0, .slot = slot, .full = false });
                parent = .undelivered;
            },
            .undelivered_payload => {
                tr.deliver(refused_parent);
                parent = .delivered;
            },
            else => {
                if (block_slot > slot + 3) return .far_future_slot;
                now += 1;
                tr.tick(now * tree.slot_ms);
            },
        }
    } else unreachable;
    p.equal("stored blocks, accepted", tr.count + 1, tr.store.blocks.len);
    p.equal("boost, accepted", tree.rootOf(refused_block)[0], tr.store.proposer_boost_root[0]);
    expectHead("accepted", &tr, refused_block, false);
    return first_reason orelse .accepted_at_once;
}
