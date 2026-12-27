const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const tree = @import("gloas_tree.zig");

const ExecutionStatus = tree.ExecutionStatus;
const Node = tree.Node;
const PayloadStatus = fc.store.PayloadStatus;
const Root = tree.Root;
const Tree = tree.Tree;
const VerdictResult = fc.store.VerdictResult;
const base_hash = tree.base_hash;
const hashOf = tree.hashOf;
const node = Tree.node;
const rootOf = tree.rootOf;

fn choose(comptime name: []const u8, comptime count: u32) u8 {
    return @intCast(tree.choose(name, count));
}

const prefix = "fork_choice.gloas_valid.";
const on_any_node = "each block builds on the empty or full node of any older block";

const fixed_branches = "Gloas anchor and 3 fixed blocks, two of them on separate branches above the first, all payloads delivered";
const any_hash = " (null, zero, that of any payload in the tree or of the one the anchor builds on, or one that no block names)";

pub const properties = .{
    p.property(
        prefix ++ "validatesAncestors",
        "Spec optimistic sync, \"How to optimistically import payloads\". A VALID verdict validates its payload and every payload below it down to the base. Payloads above it and on other branches stay optimistic.",
        "Gloas anchor and 3 blocks, the first on the anchor's full node and the others on the empty or full node of any older block, all payloads delivered and optimistic, VALID on any one of them",
        validatesAncestors,
    ),
    p.property(
        prefix ++ "statusFollowsPayloadChain",
        "Spec `is_optimistic` and optimistic sync, \"How to optimistically import payloads\". A full node has the status of its own payload, an empty or pending node the status of the payload its block builds on. A payload is invalid when it or a payload below it was judged INVALID, valid when it or a payload above it was judged VALID, and optimistic otherwise.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", all payloads delivered, one VALID and one INVALID verdict with a null latest valid hash on any two payloads that do not conflict, in either order",
        statusFollowsPayloadChain,
    ),
    p.property(
        prefix ++ "isOptimistic",
        "Spec `is_optimistic`. A node is optimistic exactly while the payload it references is in the set of delivered payloads without a verdict. A VALID verdict removes its payload and the payloads below it from the set, an INVALID one its payload and the payloads above it.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", all payloads delivered, no verdict or one VALID or INVALID with a null latest valid hash on any payload",
        isOptimistic,
    ),
    p.property(
        prefix ++ "acrossGloasFork",
        "Spec optimistic sync, \"How to optimistically import payloads\". Verdicts cross the Gloas fork. VALID also validates the payloads of pre-Gloas blocks below its payload, and INVALID on the payload of a pre-Gloas block also invalidates the Gloas payloads above it.",
        "Fulu anchor and Fulu block, then a Gloas block on it and a Gloas block on that block's empty or full node, all payloads delivered, VALID on any payload or INVALID with a null latest valid hash on any payload but the anchor's",
        acrossGloasFork,
    ),
    p.property(
        prefix ++ "newBlockStatus",
        "Spec `is_optimistic` and optimistic sync, \"How to optimistically import blocks\". The empty and pending nodes of a block added after a verdict have the status of the payload it builds on, and its own payload is optimistic once delivered as syncing. A block that builds on an invalid payload is refused, and so is its envelope.",
        "Gloas anchor and 1 block on its empty or full node, VALID or INVALID with a null latest valid hash on either payload, then a new block on any node, the payload it builds on delivered before the verdict or as syncing after it",
        newBlockStatus,
    ),
    p.property(
        prefix ++ "validEnvelope",
        "Spec optimistic sync, \"How to optimistically import payloads\". An envelope delivered as valid validates its payload and every payload below it. When that payload or one below it is invalid, the envelope is refused and no node's status changes.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", envelope of any block, first delivery or redelivery, after no verdict, INVALID on any payload, or VALID on the anchor's payload",
        validEnvelope,
    ),
    p.property(
        prefix ++ "redeliveredEnvelope",
        "Spec `OptimisticStore`. A payload that has a VALID verdict does not become optimistic again when an envelope that carries it arrives again as syncing.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", all payloads delivered, VALID on any payload, then the envelope of any block again as syncing",
        redeliveredEnvelope,
    ),
    p.property(
        prefix ++ "invalidIsFinal",
        "Spec optimistic sync, \"Fork Choice\". Once a payload is invalid, no later verdict or envelope makes it or a node above it valid or optimistic.",
        fixed_branches ++ ", INVALID with a null latest valid hash on any payload, then on any payload VALID, INVALID with any latest valid hash" ++ any_hash ++ ", or its envelope again as valid or syncing",
        invalidIsFinal,
    ),
    p.property(
        prefix ++ "validIsFinal",
        "Lodestar, no spec text. Once a node is valid, no later verdict changes its status.",
        fixed_branches ++ ", VALID on any payload, then on any payload VALID, or INVALID with any latest valid hash" ++ any_hash,
        validIsFinal,
    ),
    p.property(
        prefix ++ "childVerdictKeepsValid",
        "Lodestar, no spec text. An INVALID verdict on a payload that is not in the store changes no valid node's status.",
        fixed_branches ++ ", VALID on any payload, then INVALID on a child of any payload with any latest valid hash" ++ any_hash,
        childVerdictKeepsValid,
    ),
    p.property(
        prefix ++ "verdictNeverFlips",
        "Lodestar, no spec text. A verdict that contradicts a resolved payload reports a contradiction and a repeated one reports that it is already applied. Neither changes any node's status. Any other verdict reports that it is applied.",
        fixed_branches ++ ", any ordered pair of VALID and INVALID verdicts on any payloads, INVALID with a null latest valid hash",
        verdictNeverFlips,
    ),
    p.property(
        prefix ++ "basePayload",
        "Spec `is_optimistic` and optimistic sync, \"How to optimistically import payloads\". VALID for the payload the anchor builds on validates the nodes that build directly on it and no payload above it.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", no verdict or INVALID on the anchor's payload before",
        basePayload,
    ),
    p.property(
        prefix ++ "unknownHash",
        "Lodestar, no spec text. VALID for a hash without a delivered payload reports an unknown hash and changes no node's status. VALID for the payload the anchor builds on reports the same once that payload is valid.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", after no verdict, VALID or INVALID on the anchor's payload, or VALID on the payload it builds on. VALID for one hash that no block names, the zero hash, the hash of the last block's undelivered payload, or, once valid, the payload the anchor builds on",
        unknownHash,
    ),
    p.property(
        prefix ++ "undeliveredPayload",
        "Lodestar, no spec text. The full node of a block whose payload was not delivered reads as optimistic, or as invalid when the block builds on an invalid payload.",
        "Gloas anchor and 2 blocks, " ++ on_any_node ++ ", the last payload not delivered, VALID or INVALID with a null latest valid hash on one of the others",
        undeliveredPayload,
    ),
    p.property(
        prefix ++ "sharedPayload",
        "Spec `OptimisticStore`. Two blocks that carry the same payload share its verdict, whichever block it comes through. A second envelope that arrives later takes a VALID verdict and is refused after an INVALID one.",
        "Gloas anchor, two blocks with one payload hash on the same parent payload, siblings or one on the other's empty node, one child with a delivered payload on either full node, VALID by hash or envelope, or INVALID with a null latest valid hash through either block, the second envelope before the verdict or as syncing after it",
        sharedPayload,
    ),
};

fn flag(comptime name: []const u8) bool {
    return choose(name, 2) == 1;
}

/// Blocks whose payload was delivered. Only these have a `full` node in the spec.
var delivered: [tree.max_blocks]bool = undefined;

fn plant() Tree {
    delivered = @splat(false);
    var tr = Tree.init();
    tr.tick(tr.store.slotStartMs(tree.anchor_slot + tree.max_blocks));
    return tr;
}

/// Each block builds on the symbolic node `link`: block `link / 2`, `full` when odd. A block is added
/// before the next choice is made, so Owi runs each shared prefix once.
fn plantAny(comptime blocks: u8) Tree {
    var tr = plant();
    inline for (0..blocks) |i| graft(&tr, choose(std.fmt.comptimePrint("block_{d}_parent", .{i + 1}), 2 * (i + 1)));
    return tr;
}

fn graft(tr: *Tree, link: u8) void {
    if (link % 2 == 1) deliverOnce(tr, link / 2);
    _ = tr.add(.{ .parent = link / 2, .full = link % 2 == 1, .slot = tree.anchor_slot + tr.count });
}

fn deliverOnce(tr: *Tree, block: u8) void {
    if (delivered[block]) return;
    tr.deliver(block);
    delivered[block] = true;
}

fn deliverAll(tr: *Tree) void {
    for (0..tr.count) |b| deliverOnce(tr, @intCast(b));
}

/// Whether `block`'s payload is in the payload chain of `of`.
fn inChain(tr: *const Tree, of: Node, block: u8) bool {
    return tr.descends(of, node(block, .full));
}

const node_kinds = [_]PayloadStatus{ .empty, .full, .pending };
const Statuses = [tree.max_blocks][node_kinds.len]ExecutionStatus;

fn statuses(tr: *Tree) Statuses {
    var all: Statuses = @splat(@splat(.pre_merge));
    for (0..tr.count) |b| {
        for (node_kinds, 0..) |kind, k| all[b][k] = tr.execution(node(@intCast(b), kind));
    }
    return all;
}

fn expectSame(comptime label: []const u8, before: Statuses, after: Statuses) void {
    for (before, after) |old, new| {
        for (old, new) |a, b| p.equal(label, a, b);
    }
}

fn invalidate(tr: *Tree, block: u8, latest_valid_hash: ?Root) VerdictResult {
    return tr.store.onPayloadInvalid(rootOf(block), hashOf(block), latest_valid_hash, .from_block) catch unreachable;
}

fn giveVerdict(tr: *Tree, block: u8, invalid: bool) VerdictResult {
    return if (invalid) invalidate(tr, block, null) else tr.store.onPayloadValid(hashOf(block));
}

/// The verdicts given so far, one per payload. `validate` applies the spec's ancestor rule and
/// `status` its descendant rule.
const Verdicts = struct {
    base: ExecutionStatus = .syncing,
    own: [tree.max_blocks]ExecutionStatus = @splat(.syncing),

    fn validate(self: *Verdicts, tr: *const Tree, block: u8) void {
        self.base = .valid;
        for (0..tr.count) |b| {
            if (inChain(tr, node(block, .full), @intCast(b))) self.own[b] = .valid;
        }
    }

    fn give(self: *Verdicts, tr: *Tree, block: u8, invalid: bool) void {
        deliverOnce(tr, block);
        if (invalid) self.own[block] = .invalid else self.validate(tr, block);
        _ = giveVerdict(tr, block, invalid);
    }

    fn status(self: *const Verdicts, tr: *const Tree, of: Node) ExecutionStatus {
        var result = self.base;
        for (0..tr.count) |b| {
            if (!inChain(tr, of, @intCast(b))) continue;
            if (self.own[b] == .invalid) return .invalid;
            if (self.own[b] == .syncing) result = .syncing;
        }
        return result;
    }

    fn check(self: *const Verdicts, comptime label: []const u8, tr: *Tree) void {
        for (0..tr.count) |b| {
            for (node_kinds) |kind| {
                if (kind == .full and !delivered[b]) continue;
                const of = node(@intCast(b), kind);
                p.equal(label, self.status(tr, of), tr.execution(of));
            }
        }
    }
};

fn validatesAncestors() enum { none_below, one_below, two_below, three_below } {
    var tr = plant();
    graft(&tr, 1);
    graft(&tr, choose("block_2_parent", 4));
    graft(&tr, choose("block_3_parent", 6));
    const judged = choose("judged", 4);
    deliverAll(&tr);

    _ = tr.store.onPayloadValid(hashOf(judged));
    var below: u8 = 0;
    for (0..tr.count) |b| {
        const block: u8 = @intCast(b);
        const covered = inChain(&tr, node(judged, .full), block);
        if (covered and block != judged) below += 1;
        p.equal("payload", if (covered) ExecutionStatus.valid else .syncing, tr.execution(node(block, .full)));
    }
    p.equal("base", ExecutionStatus.valid, tr.execution(node(0, .pending)));
    return switch (below) {
        0 => .none_below,
        1 => .one_below,
        2 => .two_below,
        3 => .three_below,
        else => unreachable,
    };
}

fn statusFollowsPayloadChain() enum { invalid_above_valid, separate_branches } {
    var tr = plantAny(2);
    deliverAll(&tr);
    const invalid_first = flag("invalid_first");
    var verdicts: Verdicts = .{};
    const first = choose("first_payload", 3);
    verdicts.give(&tr, first, invalid_first);
    verdicts.check("after the first verdict", &tr);

    const second = choose("second_payload", 3);
    const good = if (invalid_first) second else first;
    const bad = if (invalid_first) first else second;
    p.assume(!inChain(&tr, node(good, .full), bad));
    verdicts.give(&tr, second, !invalid_first);
    verdicts.check("after the second verdict", &tr);
    return if (inChain(&tr, node(bad, .full), good)) .invalid_above_valid else .separate_branches;
}

/// The block whose payload `of` references in spec `is_optimistic`, null for the base payload.
fn referenced(tr: *const Tree, of: Node) ?u8 {
    var current = of;
    for (0..tr.count) |_| {
        if (current.payload_status == .full) return @intCast(current.block);
        if (current.block == 0) return null;
        current = tr.parentNode(@intCast(current.block));
    }
    unreachable;
}

fn isOptimistic() enum { no_verdict, valid, invalid } {
    var tr = plantAny(2);
    deliverAll(&tr);
    var base_optimistic = true;
    var optimistic: [3]bool = @splat(true);
    const verdict = choose("verdict_none_valid_invalid", 3);
    if (verdict != 0) {
        const judged = choose("judged", 3);
        _ = giveVerdict(&tr, judged, verdict == 2);
        if (verdict == 1) base_optimistic = false;
        for (&optimistic, 0..) |*member, b| {
            const block: u8 = @intCast(b);
            const resolved = if (verdict == 1) inChain(&tr, node(judged, .full), block) else inChain(&tr, node(block, .full), judged);
            if (resolved) member.* = false;
        }
    }
    for (0..tr.count) |b| {
        for (node_kinds) |kind| {
            const of = node(@intCast(b), kind);
            const expected = if (referenced(&tr, of)) |block| optimistic[block] else base_optimistic;
            p.equal("is_optimistic", expected, tr.store.isOptimistic(of) catch unreachable);
        }
    }
    return switch (verdict) {
        0 => .no_verdict,
        1 => .valid,
        else => .invalid,
    };
}

/// Fulu anchor one epoch before the fork and Fulu block 1. A pre-Gloas block always has its payload,
/// so the tree records what builds on it as building on its `full` node.
fn plantFulu() Tree {
    var tr = plant();
    const slot = tree.anchor_slot - tree.SPE;
    tr.anchor.epoch = slot / tree.SPE;
    tr.slots[0] = slot;
    tr.store = tree.Store.initFromSummary(tr.store.allocator, &tree.config, 0, .{
        .root = rootOf(0),
        .parent_root = @splat(0),
        .slot = slot,
        .proposer_index = 0,
        .state_root = rootOf(0),
        .fork = tree.config.forkSeq(slot),
        .justified_checkpoint = tr.anchor,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = tr.anchor,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = hashOf(0),
        .bid_parent_block_hash = @splat(0),
        .execution_status = .syncing,
    }, slot, tr.store.provider) catch unreachable;
    tr.tick(tr.store.slotStartMs(tree.anchor_slot + tree.max_blocks));
    addWithHashes(&tr, 1, tree.anchor_slot - 1, hashOf(1), @splat(0));
    delivered[0] = true;
    delivered[1] = true;
    return tr;
}

fn acrossGloasFork() enum { valid_gloas, valid_fulu, invalid_gloas, invalid_fulu } {
    var tr = plantFulu();
    for ([_]u8{ 3, 4 + choose("block_3_on_full", 2) }) |link| {
        addWithHashes(&tr, link, tree.anchor_slot + tr.count, hashOf(tr.count), hashOf(if (link == 5) 2 else 1));
        deliverOnce(&tr, tr.count - 1);
    }
    var verdicts: Verdicts = .{ .base = .valid };
    const judged = choose("judged", 4);
    const invalid = flag("invalid");
    p.assume(!(invalid and judged == 0));
    verdicts.give(&tr, judged, invalid);
    for (0..tr.count) |b| {
        const block: u8 = @intCast(b);
        if (block < 2) {
            p.equal("pre-Gloas block", verdicts.status(&tr, node(block, .full)), tr.execution(node(block, .pending)));
        } else for (node_kinds) |kind| {
            p.equal("Gloas node", verdicts.status(&tr, node(block, kind)), tr.execution(node(block, kind)));
        }
    }
    if (invalid) return if (judged < 2) .invalid_fulu else .invalid_gloas;
    return if (judged < 2) .valid_fulu else .valid_gloas;
}

fn newBlockStatus() enum { on_valid, on_optimistic, refused, envelope_refused } {
    var tr = plantAny(1);
    const link = choose("new_block_parent", 4);
    const full = link % 2 == 1;
    const late = full and !delivered[link / 2] and flag("late_parent_envelope");
    if (full and !late) deliverOnce(&tr, link / 2);
    var verdicts: Verdicts = .{};
    const judged = choose("judged", 2);
    p.assume(!(late and judged == link / 2));
    verdicts.give(&tr, judged, flag("invalid"));

    if (late) {
        const imported = tr.store.onExecutionPayloadEnvelope(rootOf(link / 2), .syncing);
        const refused = verdicts.status(&tr, node(link / 2, .empty)) == .invalid;
        p.equal("parent envelope refused", refused, if (imported) |_| false else |_| true);
        p.equal("parent payload delivered", !refused, tr.store.isPayloadVerified(link / 2));
        delivered[link / 2] = !refused;
        verdicts.check("statuses after the parent envelope", &tr);
        if (refused) return .envelope_refused;
    }

    const inherited = verdicts.status(&tr, node(link / 2, if (full) .full else .empty));
    const added = tr.tryAdd(.{ .parent = link / 2, .full = full, .slot = tree.anchor_slot + 2 });
    if (inherited == .invalid) {
        p.expect("refused", if (added) |_| false else |_| true);
        return .refused;
    }
    p.expect("accepted", if (added) |_| true else |_| false);
    p.equal("pending before delivery", inherited, tr.execution(node(2, .pending)));
    p.equal("empty before delivery", inherited, tr.execution(node(2, .empty)));
    tr.deliver(2);
    p.equal("pending after delivery", inherited, tr.execution(node(2, .pending)));
    p.equal("empty after delivery", inherited, tr.execution(node(2, .empty)));
    p.equal("own payload", ExecutionStatus.syncing, tr.execution(node(2, .full)));
    return if (inherited == .valid) .on_valid else .on_optimistic;
}

fn validEnvelope() enum { first_delivery, redelivery, refused } {
    var tr = plantAny(2);
    var verdicts: Verdicts = .{};
    const invalidated = choose("invalidated_none_or_anchor_valid", 5);
    if (invalidated < 3) verdicts.give(&tr, invalidated, true);
    if (invalidated == 4) verdicts.give(&tr, 0, false);
    verdicts.check("before the envelope", &tr);

    const judged = choose("judged", 3);
    const redelivery = delivered[judged];
    const refused = invalidated < 3 and inChain(&tr, node(judged, .full), invalidated);
    const result = tr.store.onExecutionPayloadEnvelope(rootOf(judged), .valid);
    if (refused) {
        p.expect("refused", if (result) |_| false else |_| true);
        p.equal("not delivered", redelivery, tr.store.isPayloadVerified(judged));
        verdicts.check("refusal changes nothing", &tr);
        return .refused;
    }
    p.expect("accepted", if (result) |_| true else |_| false);
    delivered[judged] = true;
    verdicts.validate(&tr, judged);
    verdicts.check("payloads below are valid", &tr);
    return if (redelivery) .redelivery else .first_delivery;
}

fn redeliveredEnvelope() enum { judged_payload, other_payload } {
    var tr = plantAny(2);
    deliverAll(&tr);
    var verdicts: Verdicts = .{};
    const judged = choose("judged", 3);
    verdicts.give(&tr, judged, false);
    const redelivered = choose("redelivered", 3);
    tr.deliver(redelivered);
    verdicts.check("statuses after redelivery", &tr);
    return if (judged == redelivered) .judged_payload else .other_payload;
}

/// Block 1 on the anchor's payload, block 2 on block 1's, block 3 on block 1's `empty` node, and
/// every payload delivered.
fn plantBranches() Tree {
    var tr = plant();
    for ([_]u8{ 1, 3, 2 }) |link| graft(&tr, link);
    deliverAll(&tr);
    return tr;
}

fn verdictNeverFlips() enum { valid_refused, valid_repeated, invalid_refused, invalid_repeated, applied } {
    var tr = plantBranches();
    const first = choose("first_payload", 4);
    const first_invalid = flag("first_invalid");
    p.equal("first verdict", VerdictResult.applied, giveVerdict(&tr, first, first_invalid));
    const before = statuses(&tr);

    const second = choose("second_payload", 4);
    const second_invalid = flag("second_invalid");
    const result = giveVerdict(&tr, second, second_invalid);
    const resolved = if (first_invalid) inChain(&tr, node(second, .full), first) else inChain(&tr, node(first, .full), second);
    if (!resolved) {
        p.equal("unresolved payload", VerdictResult.applied, result);
        return .applied;
    }
    expectSame("no status changes", before, statuses(&tr));
    if (first_invalid == second_invalid) {
        p.equal("repeated", VerdictResult.already_applied, result);
        return if (second_invalid) .invalid_repeated else .valid_repeated;
    }
    p.equal("contradicts", VerdictResult.contradiction, result);
    return if (second_invalid) .invalid_refused else .valid_refused;
}

const unseen_hash: Root = @splat(0x99);

fn invalidateAnyHash(tr: *Tree, block: u8, judged: fc.store.InvalidJudged) void {
    const choice = choose("latest_valid_hash", 8);
    const latest_valid_hash: ?Root = switch (choice) {
        0 => null,
        1 => @splat(0),
        2 => base_hash,
        3 => unseen_hash,
        else => hashOf(choice - 4),
    };
    _ = tr.store.onPayloadInvalid(rootOf(block), hashOf(block), latest_valid_hash, judged) catch unreachable;
}

const KeptNodes = [tree.max_blocks][node_kinds.len]bool;

/// The nodes whose status is `kept`. Found before the next choice, so Owi does this once.
fn nodesWith(verdicts: *const Verdicts, tr: *const Tree, kept: ExecutionStatus) KeptNodes {
    var nodes: KeptNodes = @splat(@splat(false));
    for (0..tr.count) |b| {
        for (node_kinds, 0..) |kind, k| nodes[b][k] = verdicts.status(tr, node(@intCast(b), kind)) == kept;
    }
    return nodes;
}

fn expectKept(comptime label: []const u8, nodes: *const KeptNodes, tr: *Tree, kept: ExecutionStatus) void {
    for (0..tr.count) |b| {
        for (node_kinds, 0..) |kind, k| {
            if (nodes[b][k]) p.equal(label, kept, tr.execution(node(@intCast(b), kind)));
        }
    }
}

fn invalidIsFinal() enum { then_invalid, then_valid, then_envelope } {
    var tr = plantBranches();
    var verdicts: Verdicts = .{};
    verdicts.give(&tr, choose("first_payload", 4), true);
    const nodes = nodesWith(&verdicts, &tr, .invalid);

    const second = choose("second_payload", 4);
    const event = choose("invalid_valid_or_envelope", 4);
    switch (event) {
        0 => invalidateAnyHash(&tr, second, .from_block),
        1 => _ = tr.store.onPayloadValid(hashOf(second)),
        else => tr.store.onExecutionPayloadEnvelope(rootOf(second), if (event == 2) .valid else .syncing) catch {},
    }
    expectKept("invalid node", &nodes, &tr, .invalid);
    return switch (event) {
        0 => .then_invalid,
        1 => .then_valid,
        else => .then_envelope,
    };
}

fn validIsFinal() enum { then_invalid, then_valid } {
    var tr = plantBranches();
    var verdicts: Verdicts = .{};
    verdicts.give(&tr, choose("first_payload", 4), false);
    const nodes = nodesWith(&verdicts, &tr, .valid);

    const second = choose("second_payload", 4);
    const invalid = flag("second_invalid");
    if (invalid) invalidateAnyHash(&tr, second, .from_block) else _ = tr.store.onPayloadValid(hashOf(second));
    expectKept("valid node", &nodes, &tr, .valid);
    return if (invalid) .then_invalid else .then_valid;
}

fn childVerdictKeepsValid() enum { on_valid, on_optimistic } {
    var tr = plantBranches();
    var verdicts: Verdicts = .{};
    verdicts.give(&tr, choose("first_payload", 4), false);
    const nodes = nodesWith(&verdicts, &tr, .valid);

    const parent = choose("parent_payload", 4);
    invalidateAnyHash(&tr, parent, .child_payload);
    expectKept("valid node", &nodes, &tr, .valid);
    return if (verdicts.own[parent] == .valid) .on_valid else .on_optimistic;
}

fn basePayload() enum { no_verdict_before, invalid_above } {
    var tr = plantAny(2);
    var verdicts: Verdicts = .{};
    const invalid_above = flag("anchor_payload_invalid");
    if (invalid_above) verdicts.give(&tr, 0, true);
    _ = tr.store.onPayloadValid(base_hash);
    verdicts.base = .valid;
    verdicts.check("only the base", &tr);
    return if (invalid_above) .invalid_above else .no_verdict_before;
}

fn unknownHash() enum { unseen, zero, undelivered, base_again } {
    var tr = plantAny(2);
    const prior = choose("none_valid_invalid_base_valid", 4);
    if (prior == 1 or prior == 2) {
        deliverOnce(&tr, 0);
        _ = giveVerdict(&tr, 0, prior == 2);
    }
    if (prior == 3) _ = tr.store.onPayloadValid(base_hash);
    const which = choose("unseen_zero_undelivered_base", 4);
    p.assume(which != 3 or prior == 1 or prior == 3);
    const before = statuses(&tr);
    const hash: Root = switch (which) {
        0 => unseen_hash,
        1 => @splat(0),
        2 => hashOf(2),
        else => base_hash,
    };
    p.equal("unknown", VerdictResult.unknown_lvh, tr.store.onPayloadValid(hash));
    expectSame("no status changes", before, statuses(&tr));
    return switch (which) {
        0 => .unseen,
        1 => .zero,
        2 => .undelivered,
        else => .base_again,
    };
}

fn undeliveredPayload() enum { on_valid, on_optimistic, on_invalid } {
    var tr = plantAny(2);
    var verdicts: Verdicts = .{};
    verdicts.give(&tr, choose("judged", 2), flag("invalid"));
    const parent = verdicts.status(&tr, node(2, .empty));
    p.equal("undelivered payload", if (parent == .invalid) ExecutionStatus.invalid else .syncing, tr.execution(node(2, .full)));
    return switch (parent) {
        .valid => .on_valid,
        .syncing => .on_optimistic,
        .invalid => .on_invalid,
        .pre_merge => unreachable,
    };
}

/// `Tree.add` derives both hashes from block indices, so it cannot add a second block with the same
/// payload or a child of that block.
fn addWithHashes(tr: *Tree, link: u8, slot: u64, payload_hash: Root, parent_hash: Root) void {
    const index = tr.count;
    tr.store.onBlockSummary(.{
        .root = rootOf(index),
        .parent_root = rootOf(link / 2),
        .slot = slot,
        .proposer_index = index,
        .state_root = rootOf(index),
        .fork = tree.config.forkSeq(slot),
        .justified_checkpoint = tr.anchor,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = tr.anchor,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = payload_hash,
        .bid_parent_block_hash = parent_hash,
        .execution_status = .syncing,
    }) catch unreachable;
    tr.parents[index] = link / 2;
    tr.on_full[index] = link % 2 == 1;
    tr.slots[index] = slot;
    tr.count += 1;
}

fn sharedPayload() enum { valid, invalid, valid_then_delivered, invalid_then_refused } {
    var tr = plant();
    const link = choose("block_1_parent", 2);
    graft(&tr, link);
    addWithHashes(&tr, if (flag("block_2_on_block_1")) 2 else link, tree.anchor_slot + 2, hashOf(1), tr.bidParentHash(1));
    tr.deliver(1);
    const late = flag("late_block_2_envelope");
    if (!late) tr.deliver(2);
    const child_parent = if (late) 1 else 1 + choose("child_parent", 2);
    addWithHashes(&tr, 2 * child_parent + 1, tree.anchor_slot + 3, hashOf(3), hashOf(1));
    tr.deliver(3);

    const verdict_choice = choose("hash_envelope_1_2_invalid_1_2", 5);
    const invalid = verdict_choice >= 3;
    p.assume(!(late and verdict_choice == 4));
    switch (verdict_choice) {
        0 => _ = tr.store.onPayloadValid(hashOf(1)),
        1, 2 => tr.store.onExecutionPayloadEnvelope(rootOf(verdict_choice), .valid) catch unreachable,
        else => _ = tr.store.onPayloadInvalid(rootOf(verdict_choice - 2), hashOf(1), null, .from_block) catch unreachable,
    }
    if (late) {
        const redelivered = tr.store.onExecutionPayloadEnvelope(rootOf(2), .syncing);
        if (invalid) {
            p.expect("invalid payload is not delivered again", if (redelivered) |_| false else |_| true);
            p.expect("second block has no payload", !tr.store.isPayloadVerified(2));
        } else {
            p.expect("valid payload is delivered again", if (redelivered) |_| true else |_| false);
        }
    }

    const verdict: ExecutionStatus = if (invalid) .invalid else .valid;
    const below: ExecutionStatus = if (invalid) .syncing else .valid;
    for ([_]u8{ 1, 2 }) |block| {
        if (!(late and invalid and block == 2)) p.equal("shared verdict", verdict, tr.execution(node(block, .full)));
        p.equal("pending", below, tr.execution(node(block, .pending)));
        p.equal("empty", below, tr.execution(node(block, .empty)));
    }
    p.equal("child", verdict, tr.execution(node(3, .pending)));
    p.equal("child's payload", if (invalid) ExecutionStatus.invalid else .syncing, tr.execution(node(3, .full)));
    if (late) return if (invalid) .invalid_then_refused else .valid_then_delivered;
    return if (invalid) .invalid else .valid;
}
