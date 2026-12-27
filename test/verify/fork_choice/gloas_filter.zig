const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");
const choice = tree.choose;
const Tree = tree.Tree;
const Node = tree.Node;
const Checkpoint = tree.Checkpoint;
const PayloadStatus = fc.store.PayloadStatus;
const SPE = tree.SPE;
const first_epoch = tree.anchor_slot / SPE;
const prefix = "fork_choice.gloas_filter.";

const later_calls_domain = "The tree of the prune property. An applied and a queued vote on a dropped block and an applied vote on a kept leaf. After the prune the three validators vote for kept leaves, at their old slots or at later ones, and a block on either kept leaf arrives. ";

pub const properties = .{
    p.property(
        prefix ++ "votingSource",
        "Spec `get_voting_source`, `filter_node_tree`. A leaf on the finalized block can be head exactly when its voting source is at the store's justified epoch or at most two epochs old. The source is the unrealized justified checkpoint once the block's epoch has passed, else the realized one. With no viable leaf the head is the justified block's empty node.",
        "One leaf on the justified block, seen in its own epoch and one or two epochs later. Symbolic epochs for the leaf's justified and unrealized justified checkpoints and for the store's justified checkpoint, over up to five epochs. The store's justified epoch is past genesis and the anchor stays finalized.",
        votingSource,
    ),
    p.property(
        prefix ++ "finalizedLeaf",
        "Spec `filter_node_tree`, `get_checkpoint_block`. A leaf can be head only when its checkpoint block at the finalized epoch is the finalized block.",
        "A chain of a justified block, a middle block and a leaf with an eligible voting source. The justified block is finalized at any of three epochs. The middle block and the leaf have any slots over three epochs, so either can be the checkpoint block.",
        finalizedLeaf,
    ),
    p.property(
        prefix ++ "viableLeafWins",
        "Spec `get_head`, `filter_node_tree`. A leaf that is not viable never beats a viable one, whatever their weights. Between two viable leaves the heavier wins. With no viable leaf the head is the justified block's empty node.",
        "Two sibling leaves on the justified block, each with a current or a stale voting source and one vote. One vote has 0..2048 increments, the other 32. The justified block's payload is delivered and its own voting source is stale.",
        viableLeafWins,
    ),
    p.property(
        prefix ++ "viableParent",
        "Spec `filter_node_tree`, `get_node_children`. A node with children is viable exactly when a leaf below it is, whatever its own block's voting source. When a leaf is viable, the viable heads are exactly the viable leaves and the head is one of them. With no viable leaf the head is the justified block's empty node.",
        "A delivered justified block with two children: a delivered block with two children, and a leaf. The two children are both on the full node or on one node each. Each leaf has a current or a stale voting source. The branch or the leaf has 2048 increments and the other has 1.",
        viableParent,
    ),
    p.property(
        prefix ++ "headUnderJustified",
        "Spec `get_head`. The head is the justified block or builds on it, even when another viable branch has more weight.",
        "Two branches of two blocks on the anchor. Any of the four blocks becomes justified, at import or at the next epoch start, through one more block on it. One vote on each branch, one with 0..2048 increments and the other with 32.",
        headUnderJustified,
    ),
    p.property(
        prefix ++ "importCheckpoints",
        "Spec `update_checkpoints`, `update_unrealized_checkpoints`, `compute_pulled_up_tip`. Importing a block raises each store checkpoint only to a later epoch. A block from a past epoch also raises the realized checkpoints to its unrealized ones.",
        "A store at realized epoch 1 and unrealized epoch 2 after the anchor. One block of the current or the previous epoch with four symbolic checkpoint epochs, each 0 to 3 after the anchor, and its own checkpoint root.",
        importCheckpoints,
    ),
    p.property(
        prefix ++ "epochStartPullUp",
        "Spec `on_tick`, `on_tick_per_slot`. The store's unrealized checkpoints become its realized ones, where they are later, at the first slot of the next epoch and not before.",
        "One block of the current epoch with four symbolic checkpoint epochs, then one tick of 0 to 3 slots that starts two slots before the next epoch.",
        epochStartPullUp,
    ),
    p.property(
        prefix ++ "epochStartOnce",
        "Spec `on_tick_per_slot`. After the first tick into an epoch, no later tick of that slot or the next one changes a checkpoint.",
        "One block of the epoch's first slot with four symbolic checkpoint epochs, imported in that slot. Then one tick later in the slot, at its last millisecond, or at the next slot.",
        epochStartOnce,
    ),
    p.property(
        prefix ++ "finalizedDescendant",
        "Spec `on_block`. A block on a known parent enters the store exactly when its slot is after the finalized slot and its parent's checkpoint block at the finalized epoch is the finalized block. A refused block changes none of the four checkpoints.",
        "Six blocks, with either of two blocks finalized. The epoch start of the later one is an empty slot on its chain and holds a block on a competing chain. The new block has any parent's empty node, any later slot up to the current one, and four checkpoints later than the store's with their own root.",
        finalizedDescendant,
    ),
    p.property(
        prefix ++ "refusedBlock",
        "Spec `on_block`. A block with an unknown parent, on a parent payload that is not verified, or from a future slot does not enter the store and changes nothing. The same block enters once its parent, the payload or its slot has come. A block that is already known changes nothing.",
        "One block on a small chain, with checkpoints later than the store's. A future block is one to three slots early. Changes are looked for in the block count, the four checkpoints, the boosted block, the head and the known block's payload votes.",
        refusedBlock,
    ),
    p.property(
        prefix ++ "ancestors",
        "Spec `get_ancestor`, `is_ancestor`, `get_checkpoint_block`. getAncestor, isAncestor and getCheckpointBlock follow the parent links. A pending ancestor matches the empty and full nodes of its block, while an empty ancestor does not match the full node.",
        "Every pair of the 12 nodes of four delivered blocks with one fork and skipped slots. Each block builds on the empty or full node of its parent. Ancestor slots are the slots of the blocks and the slots next to them, from the store's first block on.",
        ancestors,
    ),
    p.property(
        prefix ++ "ancestorBelowStore",
        "Lodestar, no spec text. getAncestor and getCheckpointBlock return null when the ancestor is older than the store's first block.",
        "Every node of a chain of three blocks. Any ancestor slot before the first block, and the epoch before its epoch.",
        ancestorBelowStore,
    ),
    p.property(
        prefix ++ "prune",
        "Lodestar, no spec text. Prune drops exactly the blocks that do not descend from the finalized block. After the next tick, the head, the four checkpoints, and the votes, weights and execution statuses of the kept blocks are as in a store that did not prune.",
        "The anchor and six delivered blocks, three of them kept, with a dropped block between the kept ones. One applied and one queued vote, each on a dropped block or on its own kept leaf. The applied vote has 0..2048 increments, the queued one 32. No block is boosted. The same calls run on a second store without prune.",
        prune,
    ),
    p.property(
        prefix ++ "pruneBoosted",
        "Lodestar, no spec text. A prune in the slot of a boosted block keeps the boost. Right after the prune, the head, the four checkpoints, and the weights and execution statuses of the kept blocks are as in a store that did not prune.",
        "The tree of the prune property, pruned in the slot of its two kept leaves, one of which is boosted. One applied vote with 0..2048 increments on the finalized block or on a dropped block.",
        pruneBoosted,
    ),
    p.property(
        prefix ++ "pruneLaterCallsAvailable",
        "Lodestar, no spec text. Votes for kept blocks and new blocks that arrive after a prune give the same head, checkpoints, weights and execution statuses as in a store that did not prune, whether a validator's earlier vote was on a dropped or a kept block. The payload votes of a kept block stay.",
        later_calls_domain ++ "The payload votes of one leaf report its data available.",
        pruneLaterCallsAvailable,
    ),
    p.property(
        prefix ++ "pruneLaterCallsWithheld",
        "Lodestar, no spec text. Votes for kept blocks and new blocks that arrive after a prune give the same head, checkpoints, weights and execution statuses as in a store that did not prune, whether a validator's earlier vote was on a dropped or a kept block. The payload votes of a kept block stay.",
        later_calls_domain ++ "The payload votes of one leaf report its data not available.",
        pruneLaterCallsWithheld,
    ),
    p.property(
        prefix ++ "pruneDroppedVote",
        "Lodestar, departs from spec `validate_on_attestation`, `update_latest_messages`, `get_weight`. In the spec a later vote for a block off the finalized chain replaces the validator's earlier vote, which stops counting. A store that pruned that block refuses the later vote, so the earlier one keeps counting and can decide the head.",
        "The tree of the prune property with a third kept leaf. A validator with 0..2048 increments votes for that leaf and another with 32 for a second leaf. After the prune the first validator votes for a dropped block, in the same epoch (a slashable double vote) or one epoch after its first vote (not slashable, as both votes have the anchor as source). A second store without prune shows the spec's behaviour.",
        pruneDroppedVote,
    ),
    p.property(
        prefix ++ "pruneEquivocation",
        "Lodestar, departs from spec `should_apply_proposer_boost`. The spec withholds the boost from a block on a weak parent when the parent's proposer made a second timely block in the parent's slot. A store that pruned the second block gives the boost.",
        "A weak parent in the last slot of an epoch, and a timely block of the same slot, by the same or another proposer, on a block below the one that becomes finalized at the epoch start. A child of the parent arrives at the epoch start, before or after the prune. A second store without prune shows the spec's behaviour.",
        pruneEquivocation,
    ),
    p.property(
        prefix ++ "pruneVerdict",
        "Lodestar, no spec text. After a prune, an engine verdict on a kept payload gives every kept node the same execution status as in a store that did not prune.",
        "Three kept delivered payloads in a chain on a dropped payload. Any of five verdicts before the prune and nine after it: VALID for one of the four payloads or, before it, for the one below them, or INVALID for a kept one with the finalized block's payload or the dropped one as latest valid hash.",
        pruneVerdict,
    ),
};

fn epochStart(epoch: u64) u64 {
    return epoch * SPE;
}

fn at(epoch: u64, block: u8) Checkpoint {
    return .{ .epoch = epoch, .root = tree.rootOf(block) };
}

fn epochChoice(comptime label: []const u8, comptime last: u32) u64 {
    return first_epoch + choice(label, last + 1);
}

fn symbolicBalance() void {
    const balance = p.symbol("balance", u32);
    p.assume(balance <= 2048);
    tree.increments = @splat(32);
    tree.increments[0] = @intCast(balance);
}

fn tickTo(tr: *Tree, slot: u64) void {
    tr.tick(tr.store.slotStartMs(slot));
}

fn expectNode(comptime label: []const u8, expected: Node, actual: Node) void {
    p.equal(label ++ " block", expected.block, actual.block);
    p.equal(label ++ " payload status", expected.payload_status, actual.payload_status);
}

fn expectCheckpoint(comptime label: []const u8, expected: Checkpoint, actual: Checkpoint) void {
    p.equal(label ++ " epoch", expected.epoch, actual.epoch);
    p.expect(label ++ " root", std.mem.eql(u8, &expected.root, &actual.root));
}

fn votingSource() enum { same_epoch, recent, stale } {
    const slot = epochStart(first_epoch + 3) + 1;
    tree.increments = @splat(32);
    var tr = Tree.init();
    tickTo(&tr, slot + 1);
    const base = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1), .full = false });
    const epochs_later = choice("epochs_later", 3);
    if (epochs_later > 0) tickTo(&tr, slot + epochs_later * SPE);

    const current_epoch = first_epoch + 3 + epochs_later;
    const justified = epochChoice("justified", 3);
    const unrealized = epochChoice("unrealized", 3);
    p.assume(justified <= unrealized);
    const source = if (epochs_later > 0) unrealized else justified;
    const store_justified = epochChoice("store_justified", 4);
    p.assume(source <= store_justified and store_justified > first_epoch and store_justified < current_epoch);
    const leaf = tr.add(.{ .parent = base, .slot = slot, .full = false, .justified = at(justified, base), .unrealized_justified = at(unrealized, base) });
    tr.store.updateCheckpoints(at(store_justified, base), tr.anchor) catch unreachable;

    const recent = source + 2 >= current_epoch;
    const eligible = source == store_justified or recent;
    expectNode("head", Tree.node(if (eligible) leaf else base, .empty), tr.head());
    if (source == store_justified) return .same_epoch;
    return if (recent) .recent else .stale;
}

fn finalizedLeaf() enum { on_finalized, leaf_is_checkpoint_block, middle_is_checkpoint_block } {
    tree.increments = @splat(32);
    var tr = Tree.init();
    const first_slot = epochStart(first_epoch + 1);
    const end = epochStart(first_epoch + 4);
    tickTo(&tr, end + 1);
    const base = tr.add(.{ .parent = 0, .slot = first_slot, .full = false });
    const middle_slot = p.symbol("middle_slot", u64);
    p.assume(middle_slot > first_slot and middle_slot < end);
    const middle = tr.add(.{ .parent = base, .slot = middle_slot, .full = false });
    const leaf_slot = p.symbol("leaf_slot", u64);
    p.assume(leaf_slot > middle_slot and leaf_slot < end);
    const leaf = tr.add(.{ .parent = middle, .slot = leaf_slot, .full = false, .unrealized_justified = at(first_epoch + 2, base) });
    const finalized = first_epoch + 1 + choice("finalized", 3);
    tr.store.updateCheckpoints(at(first_epoch + 3, base), at(finalized, base)) catch unreachable;
    const checkpoint_block = tr.checkpointBlock(leaf, finalized);
    expectNode("head", Tree.node(if (checkpoint_block == base) leaf else base, .empty), tr.head());
    if (checkpoint_block == base) return .on_finalized;
    return if (checkpoint_block == leaf) .leaf_is_checkpoint_block else .middle_is_checkpoint_block;
}

/// A delivered justified block at the store's justified epoch 4, seen in epoch 5. Its own voting
/// source is stale, so its full node, a leaf, is not viable.
fn justifiedTree() Tree {
    var tr = Tree.init();
    tickTo(&tr, epochStart(first_epoch + 5) + 1);
    _ = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1), .full = false });
    tr.deliver(1);
    tr.store.updateCheckpoints(at(first_epoch + 4, 1), tr.anchor) catch unreachable;
    return tr;
}

fn votingSourceAt(fresh: bool) Checkpoint {
    return at(if (fresh) first_epoch + 4 else first_epoch + 2, 1);
}

fn viableLeafWins() enum { none, lighter, heavier } {
    symbolicBalance();
    const slot = epochStart(first_epoch + 4) + 1;
    var tr = justifiedTree();
    var fresh: [2]bool = undefined;
    inline for (.{ "left_fresh", "right_fresh" }, 0..) |label, i| {
        fresh[i] = choice(label, 2) == 1;
        const leaf = tr.add(.{ .parent = 1, .slot = slot, .full = false, .unrealized_justified = votingSourceAt(fresh[i]) });
        tr.vote(i, leaf, slot + 1, false);
    }
    const head = tr.head();
    p.equal("payload status", PayloadStatus.empty, head.payload_status);
    if (!fresh[0] and !fresh[1]) {
        p.equal("no viable leaf", 1, head.block);
        return .none;
    }
    // The right leaf has the greater root, which wins a tie.
    const right_heavier = tree.increments[1] >= tree.increments[0];
    const right_wins = fresh[1] and (right_heavier or !fresh[0]);
    p.equal("winner", if (right_wins) @as(u32, 3) else 2, head.block);
    return if (right_wins == right_heavier) .heavier else .lighter;
}

fn viableParent() enum { none, one_branch, both_branches } {
    const parent = 2;
    const left = 3;
    const right = 4;
    const sibling = 5;
    tree.increments = .{ 2048, 1, 0, 0 };
    const slot = epochStart(first_epoch + 4) + 1;
    var tr = justifiedTree();
    const Shape = enum { split, both_full, both_full_fresh_parent };
    const shape: Shape = @fromBackingInt(@intCast(choice("shape", 3)));
    _ = tr.add(.{ .parent = 1, .slot = slot, .full = false, .unrealized_justified = votingSourceAt(shape == .both_full_fresh_parent) });
    tr.deliver(parent);
    const left_fresh = choice("left_fresh", 2) == 1;
    _ = tr.add(.{ .parent = parent, .slot = slot + 1, .full = shape != .split, .unrealized_justified = votingSourceAt(left_fresh) });
    const right_fresh = choice("right_fresh", 2) == 1;
    _ = tr.add(.{ .parent = parent, .slot = slot + 1, .full = true, .unrealized_justified = votingSourceAt(right_fresh) });
    const sibling_fresh = choice("sibling_fresh", 2) == 1;
    _ = tr.add(.{ .parent = 1, .slot = slot, .full = false, .unrealized_justified = votingSourceAt(sibling_fresh) });
    const sibling_heavier = choice("sibling_heavier", 2) == 1;
    tr.vote(@intFromBool(sibling_heavier), parent, slot + 3, true);
    tr.vote(@intFromBool(!sibling_heavier), sibling, slot + 3, false);

    const leaves = [_]struct { Node, bool }{
        .{ Tree.node(left, .empty), left_fresh },
        .{ Tree.node(right, .empty), right_fresh },
        .{ Tree.node(sibling, .empty), sibling_fresh },
        .{ Tree.node(parent, .empty), shape == .both_full_fresh_parent },
    };
    const under_parent = left_fresh or right_fresh or shape == .both_full_fresh_parent;
    const head = tr.head();
    if (!under_parent and !sibling_fresh) {
        expectNode("no viable leaf", Tree.node(1, .empty), head);
        return .none;
    }
    const heads = tr.store.viableHeads(tr.store.allocator) catch unreachable;
    var viable_count: usize = 0;
    var on_viable = false;
    for (leaves) |leaf| {
        var listed = false;
        for (heads) |item| {
            if (item.root[0] == tree.rootOf(@intCast(leaf[0].block))[0] and item.payload_status == leaf[0].payload_status) listed = true;
        }
        p.equal("viable heads", leaf[1], listed);
        if (!leaf[1]) continue;
        viable_count += 1;
        if (head.eql(leaf[0])) on_viable = true;
    }
    p.equal("viable head count", viable_count, heads.len);
    p.expect("head is a viable leaf", on_viable);
    if (!under_parent or !sibling_fresh) return .one_branch;
    p.equal("heavier branch", sibling_heavier, head.block == sibling);
    return .both_branches;
}

fn headUnderJustified() enum { heavier_inside, heavier_outside } {
    symbolicBalance();
    const boundary = epochStart(first_epoch + 2);
    var tr = Tree.init();
    tickTo(&tr, boundary - 1);
    for ([_]u8{ 0, 0, 1, 2 }, [_]u64{ 2, 2, 1, 1 }) |parent, before| {
        _ = tr.add(.{ .parent = parent, .slot = epochStart(first_epoch + 1) - before, .full = false });
    }
    tr.vote(0, 3, boundary - 2, false);
    tr.vote(1, 4, boundary - 2, false);

    const at_import = choice("at_import", 2) == 1;
    const justified: u8 = @intCast(1 + choice("justified", 4));
    const checkpoint = at(first_epoch + 1, justified);
    if (at_import) {
        tickTo(&tr, boundary + 2);
        _ = tr.add(.{ .parent = justified, .slot = boundary + 1, .full = false, .justified = checkpoint });
    } else {
        _ = tr.add(.{ .parent = justified, .slot = boundary - 1, .full = false, .unrealized_justified = checkpoint });
        tickTo(&tr, boundary + 2);
    }
    p.expect("head builds on the justified block", tr.descends(tr.head(), Tree.node(justified, .pending)));
    const inside: usize = if (justified % 2 == 1) 0 else 1;
    return if (tree.increments[inside] >= tree.increments[1 - inside]) .heavier_inside else .heavier_outside;
}

fn newer(current: Checkpoint, candidate: Checkpoint) Checkpoint {
    return if (candidate.epoch > current.epoch) candidate else current;
}

fn epochSymbol(comptime label: []const u8) u64 {
    const offset = p.symbol(label, u64);
    p.assume(offset <= 3);
    return first_epoch + offset;
}

const Checkpoints = struct {
    justified: Checkpoint,
    finalized: Checkpoint,
    unrealized_justified: Checkpoint,
    unrealized_finalized: Checkpoint,

    fn symbolic(root: u8) Checkpoints {
        return .{
            .justified = at(epochSymbol("justified"), root),
            .finalized = at(epochSymbol("finalized"), root),
            .unrealized_justified = at(epochSymbol("unrealized_justified"), root),
            .unrealized_finalized = at(epochSymbol("unrealized_finalized"), root),
        };
    }

    fn pullUp(self: *Checkpoints, justified: Checkpoint, finalized: Checkpoint) void {
        self.justified = newer(self.justified, justified);
        self.finalized = newer(self.finalized, finalized);
    }

    fn import(self: *Checkpoints, new: Checkpoints, past_epoch: bool) void {
        self.pullUp(new.justified, new.finalized);
        self.unrealized_justified = newer(self.unrealized_justified, new.unrealized_justified);
        self.unrealized_finalized = newer(self.unrealized_finalized, new.unrealized_finalized);
        if (past_epoch) self.pullUp(new.unrealized_justified, new.unrealized_finalized);
    }

    fn expect(self: *const Checkpoints, comptime label: []const u8, tr: *const Tree) void {
        expectCheckpoint(label ++ " justified", self.justified, tr.store.justified_checkpoint);
        expectCheckpoint(label ++ " finalized", self.finalized, tr.store.finalized_checkpoint);
        expectCheckpoint(label ++ " unrealized justified", self.unrealized_justified, tr.store.unrealized_justified_checkpoint);
        expectCheckpoint(label ++ " unrealized finalized", self.unrealized_finalized, tr.store.unrealized_finalized_checkpoint);
    }

    fn block(self: *const Checkpoints, slot: u64) tree.NewBlock {
        return .{
            .parent = 2,
            .slot = slot,
            .full = false,
            .justified = self.justified,
            .finalized = self.finalized,
            .unrealized_justified = self.unrealized_justified,
            .unrealized_finalized = self.unrealized_finalized,
        };
    }
};

/// Blocks 1 and 2 give two distinct checkpoint roots. Block 3 brings the store to realized epoch
/// 1 and unrealized epoch 2 with block 2's root.
fn raisedStore(slot: u64) struct { Tree, Checkpoints } {
    tree.increments = @splat(32);
    var tr = Tree.init();
    tickTo(&tr, slot);
    _ = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1) - 2, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = epochStart(first_epoch + 1) - 1, .full = false });
    const realized = at(first_epoch + 1, 2);
    const unrealized = at(first_epoch + 2, 2);
    const checkpoints: Checkpoints = .{ .justified = realized, .finalized = realized, .unrealized_justified = unrealized, .unrealized_finalized = unrealized };
    _ = tr.add(checkpoints.block(slot));
    checkpoints.expect("setup", &tr);
    return .{ tr, checkpoints };
}

fn importCheckpoints() enum { current_epoch, past_epoch } {
    const slot = epochStart(first_epoch + 3) + 1;
    var tr, var expected = raisedStore(slot);
    const past = choice("past", 2) == 1;
    const new: Checkpoints = .symbolic(1);
    _ = tr.add(new.block(if (past) slot - SPE else slot));
    expected.import(new, past);
    expected.expect("import", &tr);
    return if (past) .past_epoch else .current_epoch;
}

fn epochStartPullUp() enum { same_epoch, next_epoch } {
    const slot = epochStart(first_epoch + 4) - 2;
    var tr, var expected = raisedStore(slot);
    const new: Checkpoints = .symbolic(1);
    _ = tr.add(new.block(slot));
    expected.import(new, false);
    const steps = choice("steps", 4);
    tr.tick(tr.store.slotStartMs(slot + steps) + 1);
    if (steps >= 2) expected.pullUp(expected.unrealized_justified, expected.unrealized_finalized);
    expected.expect("tick", &tr);
    return if (steps >= 2) .next_epoch else .same_epoch;
}

fn epochStartOnce() enum { same_slot, next_slot } {
    const slot = epochStart(first_epoch + 4);
    var tr, var expected = raisedStore(slot);
    const new: Checkpoints = .symbolic(1);
    _ = tr.add(new.block(slot));
    expected.import(new, false);
    const start = tr.store.slotStartMs(slot);
    const next = tr.store.slotStartMs(slot + 1);
    const which = choice("tick", 3);
    const times = [_]u64{ start + 1, next - 1, next };
    tr.tick(times[which]);
    expected.expect("tick", &tr);
    return if (which == 2) .next_slot else .same_slot;
}

fn storeCheckpoints(tr: *const Tree) Checkpoints {
    return .{
        .justified = tr.store.justified_checkpoint,
        .finalized = tr.store.finalized_checkpoint,
        .unrealized_justified = tr.store.unrealized_justified_checkpoint,
        .unrealized_finalized = tr.store.unrealized_finalized_checkpoint,
    };
}

fn finalizedDescendant() enum { accepted, not_after_finalized_slot, not_descendant } {
    const boundary = epochStart(first_epoch + 2);
    const now = epochStart(first_epoch + 4);
    tree.increments = @splat(32);
    var tr = Tree.init();
    tickTo(&tr, now);
    _ = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1), .full = false });
    _ = tr.add(.{ .parent = 1, .slot = boundary - 2, .full = false });
    _ = tr.add(.{ .parent = 2, .slot = boundary, .full = false });
    _ = tr.add(.{ .parent = 1, .slot = boundary + 1, .full = false });
    const finalized = if (choice("later", 2) == 1) at(first_epoch + 2, 2) else at(first_epoch + 1, 1);
    _ = tr.add(.{ .parent = 2, .slot = boundary + 1, .full = false, .justified = finalized, .finalized = finalized });
    var expected: Checkpoints = .{ .justified = finalized, .finalized = finalized, .unrealized_justified = finalized, .unrealized_finalized = finalized };

    const parent: u8 = @intCast(choice("parent", 6));
    const slot = p.symbol("slot", u64);
    p.assume(slot > tr.slots[parent] and slot <= now);
    const after_finalized = slot > epochStart(finalized.epoch);
    const on_finalized = tree.rootOf(tr.checkpointBlock(parent, finalized.epoch))[0] == finalized.root[0];
    const realized = at(first_epoch + 3, 5);
    const unrealized = at(first_epoch + 4, 5);
    const new: Checkpoints = .{ .justified = realized, .finalized = realized, .unrealized_justified = unrealized, .unrealized_finalized = unrealized };
    var block = new.block(slot);
    block.parent = parent;
    tr.tryAdd(block) catch {};
    const accepted = after_finalized and on_finalized;
    p.equal("block stored", accepted, tr.store.hasBlock(tree.rootOf(6)));
    if (accepted) expected.import(new, slot < now);
    expected.expect("store", &tr);
    if (accepted) return .accepted;
    return if (after_finalized) .not_descendant else .not_after_finalized_slot;
}

const NotImported = enum { unknown_parent, payload_not_verified, future, known };

fn refusedBlock() NotImported {
    tree.increments = @splat(32);
    var tr = Tree.init();
    const slot = epochStart(first_epoch + 3) + 1;
    tickTo(&tr, slot);
    _ = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1), .full = false });
    const parent: tree.NewBlock = .{ .parent = 1, .slot = slot - 1, .full = false };
    const case: NotImported = @fromBackingInt(@intCast(choice("case", 4)));
    const early = if (case == .future) 1 + choice("slots_early", 3) else 0;
    const checkpoint = at(first_epoch + 2, 1);
    const block: tree.NewBlock = .{ .parent = 2, .slot = slot + early, .full = case == .payload_not_verified, .justified = checkpoint, .finalized = checkpoint };
    if (case == .unknown_parent) {
        // Only the tree's record knows the parent, for `tryAdd` to look up.
        tr.parents[2] = parent.parent;
        tr.on_full[2] = parent.full;
        tr.slots[2] = parent.slot;
        tr.count = 3;
    } else _ = tr.add(parent);
    if (case == .known) {
        tr.deliver(tr.add(block));
        tr.ptcVotes(3, 0, tree.preset.PTC_SIZE, true, true);
        tr.count = 3;
    }
    const count = tr.store.blockCount();
    const boosted = tr.store.proposer_boost_root;
    const checkpoints = storeCheckpoints(&tr);
    const head = tr.head();
    tr.tryAdd(block) catch {};
    p.equal("block count", count, tr.store.blockCount());
    p.expect("boosted block", std.mem.eql(u8, &boosted, &tr.store.proposer_boost_root));
    checkpoints.expect("store", &tr);
    expectNode("head", head, tr.head());
    if (case == .known) {
        p.expect("payload votes", tr.store.payloadTimeliness(3, true) and tr.store.payloadDataAvailability(3, true));
        return case;
    }
    p.expect("refused", !tr.store.hasBlock(tree.rootOf(3)));

    switch (case) {
        .unknown_parent => {
            tr.count = 2;
            _ = tr.add(parent);
        },
        .payload_not_verified => tr.deliver(2),
        .future => tickTo(&tr, slot + early),
        .known => unreachable,
    }
    tr.count = 3;
    tr.tryAdd(block) catch {};
    p.expect("accepted later", tr.store.hasBlock(tree.rootOf(3)));
    return case;
}

const statuses = [_]PayloadStatus{ .empty, .full, .pending };

fn ancestors() void {
    tree.increments = @splat(32);
    var tr = Tree.init();
    tickTo(&tr, epochStart(first_epoch + 2) + 1);
    tr.deliver(0);
    const parents = [_]u8{ 0, 1, 1 };
    const slots = [_]u64{ epochStart(first_epoch + 1) - 1, epochStart(first_epoch + 1), epochStart(first_epoch + 1) + 2 };
    inline for (parents, slots, 0..) |parent, slot, i| {
        const full = choice(std.fmt.comptimePrint("on_full[{d}]", .{i}), 2) == 1;
        tr.deliver(tr.add(.{ .parent = parent, .slot = slot, .full = full }));
    }
    for (0..4) |b| {
        const block: u8 = @intCast(b);
        for (first_epoch..first_epoch + 3) |epoch| {
            p.equal("checkpoint block", @as(?u32, tr.checkpointBlock(block, epoch)), tr.store.getCheckpointBlock(block, epoch));
        }
        for (statuses) |status| {
            const node = Tree.node(block, status);
            for (0..4) |a| {
                for (statuses) |ancestor_status| {
                    const ancestor = Tree.node(@intCast(a), ancestor_status);
                    p.equal("is ancestor", tr.descends(node, ancestor), tr.store.isAncestor(node, ancestor));
                }
                for (0..3) |offset| {
                    const slot = tr.slots[a] - 1 + offset;
                    if (slot >= tree.anchor_slot) expectAncestor(&tr, node, slot);
                }
            }
        }
    }
}

fn expectAncestor(tr: *const Tree, node: Node, slot: u64) void {
    const actual = tr.store.getAncestor(node, slot);
    var expected = node;
    while (tr.slots[expected.block] > slot) expected = tr.parentNode(@intCast(expected.block));
    expectNode("ancestor", expected, actual.?);
}

fn ancestorBelowStore() void {
    tree.increments = @splat(32);
    var tr = Tree.init();
    tickTo(&tr, epochStart(first_epoch + 1) + 1);
    for (0..2) |parent| _ = tr.add(.{ .parent = @intCast(parent), .slot = epochStart(first_epoch + 1) + parent, .full = false });
    const slot = p.symbol("slot", u64);
    p.assume(slot < tree.anchor_slot);
    for (0..3) |block| {
        for (statuses) |status| p.expect("ancestor", tr.store.getAncestor(Tree.node(@intCast(block), status), slot) == null);
        p.expect("checkpoint block", tr.store.getCheckpointBlock(@intCast(block), first_epoch - 1) == null);
    }
}

var twin_buffer: [1 << 18]u8 align(64) = undefined;
var twin_fba: std.heap.FixedBufferAllocator = undefined;

/// The tree a `Tree.init` returns, in memory of its own, so two stores can get the same calls.
fn initTwin(first: *const Tree) Tree {
    twin_fba = .init(&twin_buffer);
    const root = tree.rootOf(0);
    var twin = first.*;
    twin.store = tree.Store.initFromSummary(twin_fba.allocator(), &tree.config, 0, .{
        .root = root,
        .parent_root = @splat(0),
        .slot = tree.anchor_slot,
        .proposer_index = 0,
        .state_root = root,
        .fork = tree.config.forkSeq(tree.anchor_slot),
        .justified_checkpoint = first.anchor,
        .finalized_checkpoint = first.anchor,
        .unrealized_justified_checkpoint = first.anchor,
        .unrealized_finalized_checkpoint = first.anchor,
        .payload_block_hash = tree.hashOf(0),
        .bid_parent_block_hash = tree.base_hash,
        .execution_status = .syncing,
    }, tree.anchor_slot, first.store.provider) catch unreachable;
    return twin;
}

/// Compares what two stores answer about `blocks`, by block root.
fn expectSame(comptime label: []const u8, unpruned: *Tree, pruned: *Tree, blocks: []const u8) void {
    const expected_head = unpruned.head();
    const head = pruned.head();
    p.expect(label ++ " head block", std.mem.eql(u8, &unpruned.store.blockRoot(expected_head.block), &pruned.store.blockRoot(head.block)));
    p.equal(label ++ " head payload status", expected_head.payload_status, head.payload_status);
    storeCheckpoints(unpruned).expect(label, pruned);
    for (blocks) |block| {
        const index = pruned.store.blockIndex(tree.rootOf(block)).?;
        for (statuses) |status| {
            const node = Tree.node(block, status);
            const pruned_node: Node = .{ .block = index, .payload_status = status };
            p.equal(label ++ " weight", unpruned.weight(node), pruned.weight(pruned_node));
            p.equal(label ++ " execution status", unpruned.execution(node), pruned.execution(pruned_node));
        }
    }
}

const prune_slot = epochStart(first_epoch + 3) + 1;

/// Block 3 is finalized and kept with its children 5 and 6. Blocks 1, 2 and 4 do not descend from it.
fn addPruneBlocks(tr: *Tree) void {
    tickTo(tr, prune_slot);
    const boundary = epochStart(first_epoch + 1);
    const new = [_]tree.NewBlock{
        .{ .parent = 0, .slot = boundary - 1, .full = false },
        .{ .parent = 0, .slot = boundary - 1, .full = false },
        .{ .parent = 1, .slot = boundary, .full = true },
        .{ .parent = 2, .slot = boundary + 1, .full = true },
        .{ .parent = 3, .slot = prune_slot, .full = true, .justified = at(first_epoch + 2, 3), .finalized = at(first_epoch + 1, 3), .unrealized_justified = at(first_epoch + 3, 3), .unrealized_finalized = at(first_epoch + 2, 3) },
        .{ .parent = 3, .slot = prune_slot, .full = true, .justified = at(first_epoch + 2, 3), .finalized = at(first_epoch + 1, 3) },
    };
    for (new) |block| tr.deliver(tr.add(block));
}

fn expectPrune(tr: *Tree) void {
    p.equal("dropped blocks", 4, tr.store.prune() catch unreachable);
    p.equal("kept block count", 3, tr.store.blockCount());
    for (0..7) |block| {
        p.equal("kept block", block == 3 or block >= 5, tr.store.hasBlock(tree.rootOf(@intCast(block))));
    }
}

fn prune() enum { both_kept, applied_dropped, queued_dropped, both_dropped } {
    symbolicBalance();
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    addPruneBlocks(&unpruned);
    addPruneBlocks(&pruned);
    const votes = [2]u8{ if (choice("applied_kept", 2) == 1) 5 else 4, if (choice("queued_kept", 2) == 1) 6 else 4 };
    for ([_]*Tree{ &unpruned, &pruned }) |tr| {
        tr.vote(0, votes[0], prune_slot, false);
        tickTo(tr, prune_slot + 1);
        tr.vote(1, votes[1], prune_slot + 1, false);
    }
    expectPrune(&pruned);
    p.expect("queued vote waits", pruned.store.latestMessage(1) == null);
    tickTo(&unpruned, prune_slot + 2);
    tickTo(&pruned, prune_slot + 2);
    expectSame("after tick", &unpruned, &pruned, &.{ 3, 5, 6 });
    for (votes, 0..) |block, v| {
        const message = pruned.store.latestMessage(v).?;
        p.equal("vote slot", prune_slot + v, message.slot);
        p.equal("vote block", pruned.store.blockIndex(tree.rootOf(block)) orelse fc.store.NO_BLOCK, message.block);
    }
    if (votes[0] == 4) return if (votes[1] == 4) .both_dropped else .applied_dropped;
    return if (votes[1] == 4) .queued_dropped else .both_kept;
}

fn pruneBoosted() enum { on_finalized, on_dropped } {
    symbolicBalance();
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    addPruneBlocks(&unpruned);
    addPruneBlocks(&pruned);
    const dropped = choice("dropped", 2) == 1;
    for ([_]*Tree{ &unpruned, &pruned }) |tr| tr.vote(0, if (dropped) 4 else 3, prune_slot - 1, false);
    expectPrune(&pruned);
    for ([_]*const Tree{ &unpruned, &pruned }) |tr| {
        p.expect("boosted block", std.mem.eql(u8, &tree.rootOf(6), &tr.store.proposer_boost_root));
    }
    p.expect("boost counts", unpruned.weight(Tree.node(6, .pending)) > 0);
    expectSame("after prune", &unpruned, &pruned, &.{ 3, 5, 6 });
    return if (dropped) .on_dropped else .on_finalized;
}

const LaterCalls = enum { old_slot, new_slot };

fn pruneLaterCallsAvailable() LaterCalls {
    return pruneLaterCalls(true);
}

fn pruneLaterCallsWithheld() LaterCalls {
    return pruneLaterCalls(false);
}

fn pruneLaterCalls(available: bool) LaterCalls {
    tree.increments = .{ 32, 64, 32, 32 };
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    for ([_]*Tree{ &unpruned, &pruned }) |tr| {
        addPruneBlocks(tr);
        tr.vote(0, 4, prune_slot, false);
        tr.vote(2, 5, prune_slot, false);
        tickTo(tr, prune_slot + 1);
        tr.vote(1, 4, prune_slot + 1, false);
    }
    for ([_]*Tree{ &unpruned, &pruned }) |tr| tr.ptcVotes(5, 0, tree.preset.PTC_SIZE, true, available);
    expectPrune(&pruned);
    p.expect("payload votes", pruned.store.payloadDataAvailability(pruned.store.blockIndex(tree.rootOf(5)).?, available));

    const old_slot = choice("old_slot", 2) == 1;
    const first: u8 = @intCast(5 + choice("first_vote", 2));
    const child_parent: u8 = @intCast(5 + choice("child_parent", 2));
    for ([_]*Tree{ &unpruned, &pruned }) |tr| {
        tickTo(tr, prune_slot + 2);
        tr.vote(0, first, if (old_slot) prune_slot else prune_slot + 1, false);
        tr.vote(2, 6, if (old_slot) prune_slot else prune_slot + 1, false);
        tr.vote(1, 11 - first, if (old_slot) prune_slot + 1 else prune_slot + 2, !old_slot);
        tickTo(tr, prune_slot + 3);
        _ = tr.add(.{ .parent = child_parent, .slot = prune_slot + 3, .full = true });
    }
    expectSame("after later calls", &unpruned, &pruned, &.{ 3, 5, 6, 7 });
    return if (old_slot) .old_slot else .new_slot;
}

fn pruneDroppedVote() enum { double_vote, next_epoch } {
    symbolicBalance();
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    for ([_]*Tree{ &unpruned, &pruned }) |tr| {
        addPruneBlocks(tr);
        _ = tr.add(.{ .parent = 3, .slot = epochStart(first_epoch + 2), .full = true, .unrealized_justified = at(first_epoch + 2, 3) });
        tr.vote(1, 5, prune_slot, false);
    }
    const next_epoch = choice("next_epoch", 2) == 1;
    const first_slot = if (next_epoch) prune_slot + 1 - SPE else prune_slot;
    for ([_]*Tree{ &unpruned, &pruned }) |tr| {
        tr.vote(0, 7, first_slot, false);
        tickTo(tr, prune_slot + 2);
    }
    p.equal("dropped blocks", 4, pruned.store.prune() catch unreachable);
    const kept = pruned.store.blockIndex(tree.rootOf(7)).?;
    const second = unpruned.attestationData(4, prune_slot + 1, false);
    unpruned.store.onAttestationData(&second, &.{0}, false) catch unreachable;
    if (pruned.store.onAttestationData(&second, &.{0}, false)) |_| {
        p.expect("vote for a dropped block refused", false);
    } else |err| p.equal("refusal", error.UnknownAttestationTarget, err);

    const spec_message = unpruned.store.latestMessage(0).?;
    p.equal("spec vote slot", prune_slot + 1, spec_message.slot);
    p.equal("spec vote block", 4, spec_message.block);
    p.equal("spec weight of the earlier vote", 0, unpruned.weight(Tree.node(7, .pending)));
    p.equal("spec head block", 5, unpruned.head().block);

    const message = pruned.store.latestMessage(0).?;
    p.equal("vote slot", first_slot, message.slot);
    p.equal("vote block", kept, message.block);
    p.equal("weight of the earlier vote", @as(u64, tree.increments[0]) * tree.unit, pruned.weight(tree.Store.pendingNode(kept)));
    // Block 7 has the greater root, which wins a tie.
    const head: u8 = if (tree.increments[0] >= tree.increments[1]) 7 else 5;
    p.equal("head block", pruned.store.blockIndex(tree.rootOf(head)).?, pruned.head().block);
    return if (next_epoch) .next_epoch else .double_vote;
}

fn pruneEquivocation() enum { equivocation, other_proposer } {
    const weak = 5;
    const child = 6;
    tree.increments = @splat(32);
    const start = epochStart(first_epoch + 3);
    const finalized = at(first_epoch + 1, 2);
    const justified = at(first_epoch + 2, 3);
    const same_proposer = choice("same_proposer", 2) == 1;
    const prune_first = choice("prune_first", 2) == 1;
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    for ([_]*Tree{ &unpruned, &pruned }, [_]bool{ false, true }) |tr, prunes| {
        tickTo(tr, start - 1);
        _ = tr.add(.{ .parent = 0, .slot = epochStart(first_epoch + 1) - 1, .full = false });
        _ = tr.add(.{ .parent = 1, .slot = epochStart(first_epoch + 1), .full = false });
        _ = tr.add(.{ .parent = 2, .slot = epochStart(first_epoch + 2), .full = false });
        _ = tr.add(.{ .parent = 1, .slot = start - 1, .full = false, .proposer = if (same_proposer) weak else null });
        _ = tr.add(.{ .parent = 3, .slot = start - 1, .full = false, .unrealized_justified = justified, .unrealized_finalized = finalized });
        tickTo(tr, start);
        if (prunes and prune_first) p.equal("dropped blocks", 3, tr.store.prune() catch unreachable);
        _ = tr.add(.{ .parent = weak, .slot = start, .full = false, .justified = justified, .finalized = finalized });
        if (prunes and !prune_first) p.equal("dropped blocks", 3, tr.store.prune() catch unreachable);
    }
    const total = tree.validator_count * 32 * tree.unit;
    const boost = total / SPE * tree.config.chain.PROPOSER_SCORE_BOOST / 100;
    p.equal("spec weight", if (same_proposer) 0 else boost, unpruned.weight(Tree.node(child, .pending)));
    p.equal("weight", boost, pruned.weight(tree.Store.pendingNode(pruned.store.blockIndex(tree.rootOf(child)).?)));
    return if (same_proposer) .equivocation else .other_proposer;
}

const Verdict = struct {
    valid: bool,
    block: ?u8,
    latest_valid: u8 = 1,

    const all = [_]Verdict{
        .{ .valid = true, .block = null },
        .{ .valid = true, .block = 3 },
        .{ .valid = false, .block = 3 },
        .{ .valid = false, .block = 4, .latest_valid = 2 },
        .{ .valid = true, .block = 1 },
        .{ .valid = true, .block = 2 },
        .{ .valid = true, .block = 4 },
        .{ .valid = false, .block = 2 },
        .{ .valid = false, .block = 3, .latest_valid = 2 },
        .{ .valid = false, .block = 4 },
    };

    fn apply(self: Verdict, tr: *Tree) bool {
        const block = self.block orelse return tr.store.onPayloadValid(tree.base_hash) == .applied;
        const hash = tree.hashOf(block);
        if (self.valid) return tr.store.onPayloadValid(hash) == .applied;
        const result = tr.store.onPayloadInvalid(tree.rootOf(block), hash, tree.hashOf(self.latest_valid), .from_block) catch unreachable;
        return result == .applied;
    }
};

fn addVerdictBlocks(tr: *Tree) void {
    const slot = epochStart(first_epoch + 3) + 1;
    tickTo(tr, slot + 2);
    const new = [_]tree.NewBlock{
        .{ .parent = 0, .slot = epochStart(first_epoch + 1) - 1, .full = false },
        .{ .parent = 1, .slot = epochStart(first_epoch + 1), .full = true },
        .{ .parent = 2, .slot = slot, .full = true, .justified = at(first_epoch + 2, 2), .finalized = at(first_epoch + 1, 2) },
        .{ .parent = 3, .slot = slot + 1, .full = true },
    };
    for (new) |block| tr.deliver(tr.add(block));
}

fn pruneVerdict() enum { valid_valid, valid_invalid, invalid_valid, invalid_invalid } {
    tree.increments = @splat(32);
    var unpruned = Tree.init();
    var pruned = initTwin(&unpruned);
    addVerdictBlocks(&unpruned);
    addVerdictBlocks(&pruned);
    const before = Verdict.all[choice("before_prune", 5)];
    _ = before.apply(&unpruned);
    _ = before.apply(&pruned);
    p.equal("dropped blocks", 2, pruned.store.prune() catch unreachable);
    expectSame("after prune", &unpruned, &pruned, &.{ 2, 3, 4 });
    const after = Verdict.all[1 + choice("after_prune", Verdict.all.len - 1)];
    p.equal("verdict applied", after.apply(&unpruned), after.apply(&pruned));
    expectSame("after verdict", &unpruned, &pruned, &.{ 2, 3, 4 });
    if (before.valid) return if (after.valid) .valid_valid else .valid_invalid;
    return if (after.valid) .invalid_valid else .invalid_invalid;
}
