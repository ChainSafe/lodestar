//! How an engine `INVALID` verdict meets the justified checkpoint. The optimistic sync spec
//! invalidates the payload and everything built on it wherever it sits in the tree, and lets a
//! client exit when that reaches the justified checkpoint. The store keeps the checkpoint's
//! payloads instead. The checkpoint is the justified block's `pending` node, so that block's own
//! payload is not part of it. Each scenario has one property for the spec rule outside the
//! checkpoint's payload chain and one for the Lodestar choice inside it.

const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");
const Tree = tree.Tree;
const Node = tree.Node;
const Verdict = fc.store.VerdictResult;
const SPE = tree.SPE;
const S = tree.anchor_slot;
const anchor_epoch = S / SPE;
const next_epoch = tree.t + SPE;

fn pick(comptime name: []const u8, comptime count: u32) u8 {
    return @intCast(tree.choose(name, count));
}

const prefix = "fork_choice.gloas_justified.";
const import_rule = "Spec optimistic sync, \"How to optimistically import payloads\". ";
const range_rule = "Spec optimistic sync, \"How to apply latestValidHash\". ";
const departs = "Lodestar, departs from spec optimistic sync, ";

const any_tree = "Gloas anchor, two blocks each built on the full or empty node of any earlier block, a last block that builds on the full node of either of them and justifies it, every payload delivered and syncing, from_block verdict with a null latest valid hash on ";
const range_tree = "Gloas anchor, block 1 on its full node, the justified block on the full or empty node of block 1, a two-block branch on block 1, imported before the justified block, or on the justified block, " ++
    "the first branch block on a full or empty node and the second on a full node, all their payloads delivered and syncing, the judged payload rejected itself (from_block) or a child of it that is not in the store (child_payload), " ++
    "latest valid hash of the payload below the anchor or that of the anchor, block 1 or the justified block, in the judged chain or not; ";
const range_exempt = "nodes whose only rejected payloads are ones the checkpoint builds on are left to the property of the same name with Protected, and so is the head when there are such payloads";
const moving_tree = "Gloas anchor, a branch of two blocks that leaves the anchor through its empty node, another through its full node with a full or empty link between its two blocks, checkpoint on the tip of the first, " ++
    "then a block that justifies the tip of the second one epoch later: unrealized before and after the epoch tick, realized by a block of the next epoch, or imported an epoch late; the payloads of the four branch blocks and the anchor delivered and syncing, from_block verdict with a null latest valid hash on ";
const shared_tree = "Gloas anchor, two equivocating blocks on its full or empty node that delivered the same payload, all payloads syncing, from_block verdict with a null latest valid hash; ";

pub const properties = .{
    p.property(
        prefix ++ "outsideCheckpoint",
        import_rule ++ "INVALID for a payload the justified checkpoint does not build on invalidates every node built on that payload and no other node, whatever the import order. The head is a node of the checkpoint that is not invalid.",
        any_tree ++ "any payload the justified checkpoint does not build on, one vote for the last block's payload",
        outsideCheckpoint,
    ),
    p.property(
        prefix ++ "protectedSet",
        departs ++ "\"How to optimistically import payloads\". INVALID for a payload the justified checkpoint builds on reports nothing to invalidate and changes no node's status. The spec invalidates that payload and every node built on it, which includes side branches outside the checkpoint.",
        any_tree ++ "any payload the justified checkpoint builds on",
        protectedSet,
    ),
    p.property(
        prefix ++ "latestValidHash",
        range_rule ++ "INVALID invalidates every payload above the latest valid hash that the justified checkpoint does not build on, with every node built on one. This also holds when the range reaches the checkpoint's payloads. " ++
            "An unknown hash invalidates the judged payload alone, or nothing when the engine rejected a child that is not in the store. Nodes built on none of the rejected payloads stay syncing, and the head is not invalid.",
        range_tree ++ "verdict from the full node of the branch tip; " ++ range_exempt,
        latestValidHash,
    ),
    p.property(
        prefix ++ "justifiedBlockRange",
        range_rule ++ "The checkpoint does not build on the justified block's own payload, so INVALID invalidates that payload like any other, with every node built on it. " ++
            "It stays syncing when the latest valid hash is its own hash, or is unknown and the engine rejected a child that is not in the store. Nodes built on none of the rejected payloads stay syncing, and the head is not invalid.",
        range_tree ++ "verdict from the full node of the justified block, the first branch block on a full node; " ++ range_exempt,
        justifiedBlockRange,
    ),
    p.property(
        prefix ++ "latestValidHashProtected",
        departs ++ "\"How to apply latestValidHash\". INVALID never invalidates a payload the justified checkpoint builds on, wherever the latest valid hash lies. Every node that builds on no rejected payload outside the checkpoint stays syncing, and the checkpoint keeps a head. The spec invalidates the whole range.",
        range_tree ++ "verdict from the full node of the branch tip; only verdicts that reject a payload the checkpoint builds on",
        latestValidHashProtected,
    ),
    p.property(
        prefix ++ "justifiedBlockRangeProtected",
        departs ++ "\"How to apply latestValidHash\". INVALID through the justified block never invalidates a payload the checkpoint builds on. Every node that builds on no rejected payload outside the checkpoint stays syncing, and the checkpoint keeps a head. When no payload outside the checkpoint is rejected, there is nothing to invalidate. The spec invalidates the whole range.",
        range_tree ++ "verdict from the full or empty node of the justified block, the first branch block on a full node; only verdicts that reject a payload the checkpoint builds on",
        justifiedBlockRangeProtected,
    ),
    p.property(
        prefix ++ "checkpointMoves",
        "Spec `update_checkpoints` and optimistic sync, \"How to optimistically import payloads\". Once the justified checkpoint moves, INVALID invalidates a payload that only the previous checkpoint builds on, like any other payload outside the current one, with every node built on it.",
        moving_tree ++ "any of these payloads the current checkpoint does not build on",
        checkpointMoves,
    ),
    p.property(
        prefix ++ "protectionMoves",
        departs ++ "\"How to optimistically import payloads\". The payloads INVALID leaves unchanged are those of the current justified checkpoint, not of an unrealized or a previous one.",
        moving_tree ++ "any of these payloads the current checkpoint builds on",
        protectionMoves,
    ),
    p.property(
        prefix ++ "sharedPayload",
        "Spec `OptimisticStore` and optimistic sync, \"How to optimistically import payloads\". INVALID for a payload that two blocks delivered invalidates the full nodes of both. The checkpoint, which builds on the empty node of one of them, keeps a head that is not invalid.",
        shared_tree ++ "justified block on the empty node of either, verdict on the shared payload through either",
        sharedPayload,
    ),
    p.property(
        prefix ++ "sharedPayloadProtected",
        departs ++ "\"How to optimistically import payloads\". INVALID for a payload the justified checkpoint builds on changes no node's status, whichever block it is reported through.",
        shared_tree ++ "justified block on the full or empty node of either, verdict through either on the shared payload when the checkpoint builds on it, or through the justified block on the payload it builds on, which may be the one below the anchor",
        sharedPayloadProtected,
    ),
    p.property(
        prefix ++ "invalidThenJustified",
        "Spec Bellatrix optimistic sync, \"Fork Choice\", and `on_tick_per_slot`. When a checkpoint that builds on an invalid payload becomes justified, getHead returns no head rather than a node built on that payload. When the new checkpoint does not build on it, the nodes built on it stay invalid and the head is another node of the checkpoint.",
        "Gloas anchor, chain of two blocks with full or empty links, a side branch on the anchor's empty node, a block on the second block's full node whose unrealized checkpoint is the second block, " ++
            "from_block verdict with a null latest valid hash on the payload of the anchor or of either chain block, then the epoch tick that realizes the checkpoint",
        invalidThenJustified,
    ),
    p.property(
        prefix ++ "higherCheckpointRevives",
        "Spec `on_block`, `update_checkpoints` and Bellatrix optimistic sync, \"Fork Choice Poisoning\". When the justified checkpoint builds on an invalid payload, a block on another branch that justifies a higher epoch is accepted, its checkpoint becomes the justified one and the head is a node of it that is not invalid.",
        "The tree of invalidThenJustified after the epoch tick, verdict on a payload the new checkpoint builds on, then a block of the new epoch on the side branch that justifies the side branch one epoch later",
        higherCheckpointRevives,
    ),
};

const node_kinds = [_]fc.PayloadStatus{ .empty, .full, .pending };

fn pending(block: u8) Node {
    return Tree.node(block, .pending);
}

fn bit(block: usize) u32 {
    return @as(u32, 1) << @intCast(block);
}

/// The blocks whose own payload `node` builds on, as a bit set.
fn payloads(tr: *const Tree, node: Node) u32 {
    var set: u32 = if (node.payload_status == .full) bit(node.block) else 0;
    var block: u8 = @intCast(node.block);
    while (block != 0) : (block = tr.parents[block]) {
        if (tr.on_full[block]) set |= bit(tr.parents[block]);
    }
    return set;
}

/// Exactly the nodes built on a payload in `invalid` are invalid. Nodes built on a payload in
/// `skipped` and on none in `invalid` are not checked.
fn checkStatuses(tr: *Tree, invalid: u32, skipped: u32) void {
    var matches = true;
    var chains: [tree.max_blocks]u32 = @splat(0);
    for (0..tr.count) |i| {
        const block: u8 = @intCast(i);
        const parent = tr.parents[block];
        if (block != 0) chains[block] = chains[parent] | if (tr.on_full[block]) bit(parent) else 0;
        for (node_kinds) |kind| {
            const set = if (kind == .full) chains[block] | bit(block) else chains[block];
            if (set & invalid == 0 and set & skipped != 0) continue;
            const expected: fc.ExecutionStatus = if (set & invalid != 0) .invalid else .syncing;
            matches = matches and tr.execution(Tree.node(block, kind)) == expected;
        }
    }
    p.expect("statuses", matches);
}

fn checkHead(tr: *Tree, justified: u8, invalid: u32) void {
    const head = tr.store.getHead() catch return p.expect("head exists", false);
    p.expect("head descends from the checkpoint", tr.descends(head, pending(justified)));
    p.expect("head is not invalid", payloads(tr, head) & invalid == 0);
}

fn checkJustified(tr: *const Tree, expected: tree.Checkpoint) void {
    p.equal("justified epoch", expected.epoch, tr.store.justified_checkpoint.epoch);
    p.expect("justified root", std.mem.eql(u8, &expected.root, &tr.store.justified_checkpoint.root));
}

fn justifies(epoch: u64, block: u8) tree.Checkpoint {
    return .{ .epoch = epoch, .root = tree.rootOf(block) };
}

fn reject(tr: *Tree, block: u8) Verdict {
    return tr.store.onPayloadInvalid(tree.rootOf(block), tree.hashOf(block), null, .from_block) catch unreachable;
}

/// Returns the justified block.
fn plantAnyTree(tr: *Tree) u8 {
    tr.tick(tr.store.slotStartMs(tree.t));
    tr.deliver(0);
    tr.deliver(tr.add(.{ .parent = 0, .slot = S + 1, .full = pick("on_full_1", 2) == 1 }));
    const parent = pick("parent_2", 2);
    tr.deliver(tr.add(.{ .parent = parent, .slot = S + 2, .full = pick("on_full_2", 2) == 1 }));
    const justified = 1 + pick("justified", 2);
    tr.deliver(tr.add(.{ .parent = justified, .slot = tree.t, .full = true, .justified = justifies(anchor_epoch + 1, justified) }));
    tr.tick(tr.store.slotStartMs(tree.t + 2));
    return justified;
}

fn outsideCheckpoint() enum { side_branch, skipped_ancestor, justified_own_payload, descendant } {
    var tr = Tree.init();
    const justified = plantAnyTree(&tr);
    tr.vote(1, 3, tree.t + 1, true);

    const judged = pick("judged", 4);
    p.assume(payloads(&tr, pending(justified)) & bit(judged) == 0);
    _ = reject(&tr, judged);
    checkStatuses(&tr, bit(judged), 0);
    checkHead(&tr, justified, bit(judged));
    if (judged == justified) return .justified_own_payload;
    if (tr.descends(pending(judged), pending(justified))) return .descendant;
    return if (tr.descends(pending(justified), pending(judged))) .skipped_ancestor else .side_branch;
}

fn protectedSet() enum { checkpoint_chain_only, side_branch_kept } {
    var tr = Tree.init();
    const justified = plantAnyTree(&tr);

    const judged = pick("judged", 2);
    p.assume(payloads(&tr, pending(justified)) & bit(judged) != 0);
    p.equal("verdict", Verdict.nothing_to_invalidate, reject(&tr, judged));
    checkStatuses(&tr, 0, 0);
    const other = 3 - justified;
    const on_judged = payloads(&tr, pending(other)) & bit(judged) != 0;
    return if (on_judged and !tr.descends(pending(justified), pending(other))) .side_branch_kept else .checkpoint_chain_only;
}

const Range = struct {
    justified: u8,
    child: bool,
    /// Whether the latest valid hash is in the judged chain.
    known: bool,
    /// Payloads the spec rejects that the checkpoint does not build on, and those it builds on.
    outside: u32,
    inside: u32,
    result: Verdict,
};

const JudgedNode = enum { branch_tip, justified_full, justified_empty };

/// `inside_only` keeps the verdicts that reject a payload the checkpoint builds on.
fn judgeRange(tr: *Tree, from: JudgedNode, comptime inside_only: bool) Range {
    tr.tick(tr.store.slotStartMs(tree.t));
    tr.deliver(0);
    tr.deliver(tr.add(.{ .parent = 0, .slot = S + 1, .full = true }));
    const above_justified = pick("branch_above_justified", 2) == 1;
    var justified: u8 = 2;
    if (above_justified) tr.deliver(tr.add(.{ .parent = 1, .slot = S + 2, .full = pick("on_full_justified", 2) == 1 }));
    const branch = tr.add(.{ .parent = if (above_justified) 2 else 1, .slot = S + 3, .full = from != .branch_tip or pick("on_full_branch", 2) == 1 });
    tr.deliver(branch);
    const tip = tr.add(.{ .parent = branch, .slot = S + 4, .full = true });
    tr.deliver(tip);
    if (!above_justified) {
        justified = tr.add(.{ .parent = 1, .slot = S + 5, .full = pick("on_full_justified", 2) == 1 });
        tr.deliver(justified);
    }
    _ = tr.add(.{ .parent = justified, .slot = tree.t, .full = false, .justified = justifies(anchor_epoch + 1, justified) });

    const start: Node = switch (from) {
        .branch_tip => Tree.node(tip, .full),
        .justified_full => Tree.node(justified, .full),
        .justified_empty => Tree.node(justified, .empty),
    };
    const lvh_block: ?u8 = switch (pick("latest_valid_hash", 4)) {
        0 => null,
        1 => 0,
        2 => 1,
        else => justified,
    };
    const child = pick("child_payload", 2) == 1;

    var rejected: u32 = 0;
    var judged: u32 = 0;
    var known = lvh_block == null;
    var node = start;
    while (true) {
        const block: u8 = @intCast(node.block);
        if (node.payload_status == .full) {
            if (block == lvh_block) {
                known = true;
                break;
            }
            if (judged == 0) judged = bit(block);
            rejected |= bit(block);
        }
        if (block == 0) break;
        node = tr.parentNode(block);
    }
    // A rejected child is not in the store, and an unknown hash rejects the child alone.
    if (!known) rejected = if (child) 0 else judged;
    const checkpoint = payloads(tr, pending(justified));
    if (inside_only) p.assume(rejected & checkpoint != 0);

    const block: u8 = @intCast(start.block);
    const start_hash = if (start.payload_status == .full) tree.hashOf(block) else tr.bidParentHash(block);
    const latest_valid_hash = if (lvh_block) |b| tree.hashOf(b) else tree.base_hash;
    const result = tr.store.onPayloadInvalid(tree.rootOf(block), start_hash, latest_valid_hash, if (child) .child_payload else .from_block) catch unreachable;
    return .{ .justified = justified, .child = child, .known = known, .outside = rejected & ~checkpoint, .inside = rejected & checkpoint, .result = result };
}

fn checkRange(tr: *Tree, range: *const Range) void {
    checkStatuses(tr, range.outside, range.inside);
    if (range.inside == 0) checkHead(tr, range.justified, range.outside);
}

fn latestValidHash() enum { whole_range, above_checkpoint, unknown_hash_judged_payload, unknown_hash_rejected_child } {
    var tr = Tree.init();
    const range = judgeRange(&tr, .branch_tip, false);
    checkRange(&tr, &range);
    if (!range.known) return if (range.child) .unknown_hash_rejected_child else .unknown_hash_judged_payload;
    return if (range.inside != 0) .above_checkpoint else .whole_range;
}

fn justifiedBlockRange() enum { own_payload_only, above_checkpoint, hash_of_judged_payload, unknown_hash_rejected_child } {
    var tr = Tree.init();
    const range = judgeRange(&tr, .justified_full, false);
    checkRange(&tr, &range);
    if (!range.known and range.child) return .unknown_hash_rejected_child;
    if (range.inside != 0) return .above_checkpoint;
    return if (range.outside != 0) .own_payload_only else .hash_of_judged_payload;
}

fn latestValidHashProtected() void {
    var tr = Tree.init();
    checkProtected(&tr, .branch_tip);
}

fn justifiedBlockRangeProtected() enum { full_node, empty_node } {
    var tr = Tree.init();
    const from_full = pick("from_full", 2) == 1;
    checkProtected(&tr, if (from_full) .justified_full else .justified_empty);
    return if (from_full) .full_node else .empty_node;
}

fn checkProtected(tr: *Tree, from: JudgedNode) void {
    const range = judgeRange(tr, from, true);
    p.equal("verdict", if (range.outside != 0) Verdict.applied else Verdict.nothing_to_invalidate, range.result);
    checkStatuses(tr, 0, range.outside);
    checkHead(tr, range.justified, range.outside);
}

/// Returns the justified block once the checkpoint moved from block 2 to block 4, or before that.
fn moveCheckpoint(tr: *Tree) u8 {
    tr.tick(tr.store.slotStartMs(next_epoch - 4));
    tr.deliver(0);
    tr.deliver(tr.add(.{ .parent = 0, .slot = S + 1, .full = false }));
    tr.deliver(tr.add(.{ .parent = 1, .slot = S + 2, .full = true }));
    tr.deliver(tr.add(.{ .parent = 0, .slot = S + 1, .full = true }));
    tr.deliver(tr.add(.{ .parent = 3, .slot = S + 2, .full = pick("on_full_4", 2) == 1 }));
    const first = justifies(anchor_epoch + 1, 2);
    _ = tr.add(.{ .parent = 2, .slot = tree.t, .full = false, .justified = first });

    const move = pick("move", 4);
    const second = justifies(anchor_epoch + 2, 4);
    if (move >= 2) tr.tick(tr.store.slotStartMs(next_epoch));
    _ = tr.add(if (move == 2)
        .{ .parent = 4, .slot = next_epoch, .full = false, .justified = second }
    else
        .{ .parent = 4, .slot = tree.t + 1, .full = false, .unrealized_justified = second });
    if (move == 1) tr.tick(tr.store.slotStartMs(next_epoch));
    checkJustified(tr, if (move == 0) first else second);
    return if (move == 0) 2 else 4;
}

fn checkpointMoves() enum { only_previous_checkpoint, neither_checkpoint } {
    var tr = Tree.init();
    const justified = moveCheckpoint(&tr);
    const judged = pick("judged", 5);
    p.assume(payloads(&tr, pending(justified)) & bit(judged) == 0);
    _ = reject(&tr, judged);
    checkStatuses(&tr, bit(judged), 0);
    checkHead(&tr, justified, bit(judged));
    return if (payloads(&tr, pending(2)) & bit(judged) != 0) .only_previous_checkpoint else .neither_checkpoint;
}

fn protectionMoves() enum { first_checkpoint, second_checkpoint } {
    var tr = Tree.init();
    const justified = moveCheckpoint(&tr);
    const judged = pick("judged", 5);
    p.assume(payloads(&tr, pending(justified)) & bit(judged) != 0);
    p.equal("verdict", Verdict.nothing_to_invalidate, reject(&tr, judged));
    checkStatuses(&tr, 0, 0);
    return if (justified == 2) .first_checkpoint else .second_checkpoint;
}

const Twins = struct { parent_hash: tree.Root, justified: u8 };

/// Blocks 1 and 2 deliver the payload `hashOf(1)`. Block 3 builds on either and is justified.
fn plantTwins(tr: *Tree, on_full: bool) Twins {
    tr.tick(tr.store.slotStartMs(tree.t));
    tr.deliver(0);
    const twins_on_full = pick("on_full_twins", 2) == 1;
    const twin_parent_hash = if (twins_on_full) tree.hashOf(0) else tree.base_hash;
    for (1..3) |_| tr.deliver(addSharing(tr, .{ .parent = 0, .slot = S + 1, .full = twins_on_full }, twin_parent_hash));
    const twin = 1 + pick("justified_parent", 2);
    const parent_hash = if (on_full) tree.hashOf(1) else twin_parent_hash;
    const justified = addSharing(tr, .{ .parent = twin, .slot = S + 2, .full = on_full }, parent_hash);
    _ = addSharing(tr, .{ .parent = justified, .slot = tree.t, .full = false, .justified = justifies(anchor_epoch + 1, justified) }, parent_hash);
    return .{ .parent_hash = parent_hash, .justified = justified };
}

fn sharedPayload() void {
    var tr = Tree.init();
    const twins = plantTwins(&tr, false);
    const through = 1 + pick("reported_block", 2);
    _ = tr.store.onPayloadInvalid(tree.rootOf(through), tree.hashOf(1), null, .from_block) catch unreachable;
    checkStatuses(&tr, bit(1) | bit(2), 0);
    checkHead(&tr, twins.justified, bit(1) | bit(2));
}

fn sharedPayloadProtected() enum { through_twin, through_justified_block } {
    var tr = Tree.init();
    const on_full = pick("on_full_justified", 2) == 1;
    const twins = plantTwins(&tr, on_full);
    const through = 1 + pick("reported_block", 3);
    p.assume(on_full or through == twins.justified);
    // The justified block's `empty` node carries the payload it builds on.
    const hash = if (through == twins.justified) twins.parent_hash else tree.hashOf(1);
    const result = tr.store.onPayloadInvalid(tree.rootOf(through), hash, null, .from_block) catch unreachable;
    p.equal("verdict", Verdict.nothing_to_invalidate, result);
    checkStatuses(&tr, 0, 0);
    return if (through == twins.justified) .through_justified_block else .through_twin;
}

/// `Tree.add` where block 2 bids for block 1's payload.
fn addSharing(tr: *Tree, new: tree.NewBlock, bid_parent_hash: tree.Root) u8 {
    const block = tr.count;
    const justified = new.justified orelse tr.anchor;
    tr.store.onBlockSummary(.{
        .root = tree.rootOf(block),
        .parent_root = tree.rootOf(new.parent),
        .slot = new.slot,
        .proposer_index = new.slot,
        .state_root = tree.rootOf(block),
        .fork = tree.config.forkSeq(new.slot),
        .justified_checkpoint = justified,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = justified,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = tree.hashOf(if (block == 2) 1 else block),
        .bid_parent_block_hash = bid_parent_hash,
        .execution_status = .syncing,
    }) catch unreachable;
    tr.parents[block] = new.parent;
    tr.on_full[block] = new.full;
    tr.slots[block] = new.slot;
    tr.count += 1;
    return block;
}

const side_branch = 3;

/// Block 2 becomes justified at the epoch tick, after the verdict on the returned block's payload.
fn justifyAfterVerdict(tr: *Tree) u8 {
    tr.tick(tr.store.slotStartMs(next_epoch - 4));
    tr.deliver(0);
    tr.deliver(tr.add(.{ .parent = 0, .slot = S + 1, .full = pick("on_full_1", 2) == 1 }));
    tr.deliver(tr.add(.{ .parent = 1, .slot = S + 2, .full = pick("on_full_2", 2) == 1 }));
    std.debug.assert(tr.add(.{ .parent = 0, .slot = S + 3, .full = false }) == side_branch);
    const justified = justifies(anchor_epoch + 1, 2);
    _ = tr.add(.{ .parent = 2, .slot = tree.t, .full = true, .unrealized_justified = justified });

    const judged = pick("judged", 3);
    _ = reject(tr, judged);
    tr.tick(tr.store.slotStartMs(next_epoch));
    checkJustified(tr, justified);
    return judged;
}

fn invalidThenJustified() enum { no_head, checkpoint_not_invalid } {
    var tr = Tree.init();
    const judged = justifyAfterVerdict(&tr);
    if (payloads(&tr, pending(2)) & bit(judged) != 0) {
        p.expect("no head", if (tr.store.getHead()) |_| false else |_| true);
        return .no_head;
    }
    checkStatuses(&tr, bit(judged), 0);
    checkHead(&tr, 2, bit(judged));
    return .checkpoint_not_invalid;
}

fn higherCheckpointRevives() void {
    var tr = Tree.init();
    const judged = justifyAfterVerdict(&tr);
    p.assume(payloads(&tr, pending(2)) & bit(judged) != 0);
    const higher = justifies(anchor_epoch + 2, side_branch);
    tr.tryAdd(.{ .parent = side_branch, .slot = next_epoch, .full = false, .justified = higher }) catch
        return p.expect("block accepted", false);
    checkJustified(&tr, higher);
    checkStatuses(&tr, bit(judged), 0);
    checkHead(&tr, side_branch, bit(judged));
}
