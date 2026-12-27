const std = @import("std");
const p = @import("proof");
const tree = @import("gloas_tree.zig");
const choose = tree.choose;

const Tree = tree.Tree;
const Node = tree.Node;
const Root = tree.Root;
const InvalidJudged = @import("fork_choice").store.InvalidJudged;
const VerdictResult = @import("fork_choice").store.VerdictResult;

const prefix = "fork_choice.gloas_invalid.";
/// The tree of `branches`.
const branches_domain = "Gloas, anchor block 0 justified and finalized, chain 0-1-2-3-4 with block 2 on block 1's empty node and the others on full nodes, " ++
    "side branches 5 on block 1's full node and 6 on block 3's empty node, every payload delivered and not validated; ";

/// The trees of `anyBranches`.
const any_branches_domain = "Gloas, anchor block 0 justified and finalized, block 1 on its full node, block 2 on block 1's full node, " ++
    "chain 1-3-4-5 with each block on its parent's full or empty node, block 6 on block 4's empty node, every payload delivered and not validated; ";

const valid_domain = branches_domain ++ "VALID on block 2's payload, then INVALID from the full node of block 2, 3 or 4, both judged values, ";

pub const properties = .{
    p.property(
        prefix ++ "descendants",
        "Spec optimistic sync, \"How to optimistically import payloads\". INVALID with a null latest valid hash invalidates the judged payload's full node and every node built on it. " ++
            "The same block's empty and pending nodes and every other node keep their status.",
        any_branches_domain ++ "any of the seven payloads judged, by from_block",
        descendants,
    ),
    p.property(
        prefix ++ "latestValidHash",
        "Spec optimistic sync, \"How to apply latestValidHash\". INVALID with a latest valid hash in the judged payload's chain invalidates the child of that payload and every node built on it, " ++
            "and nothing when that child is not in the store. The hash may name the payload the anchor builds on.",
        any_branches_domain ++ "block 3 on block 1's empty node; verdict from the full or empty node of block 5 or the full node of block 6, " ++
            "both judged values, any payload in the chain or the anchor's base as latest valid hash, except the judged payload itself",
        latestValidHash,
    ),
    p.property(
        prefix ++ "laterBlock",
        "Spec optimistic sync, \"How to optimistically import payloads\". A block added on the empty node of the block whose payload was judged invalid is not invalid. The nodes the verdict made invalid stay invalid.",
        branches_domain ++ "any of the seven payloads judged by from_block with a null latest valid hash, then a block added on that block's empty node",
        laterBlock,
    ),
    p.property(
        prefix ++ "unknownLatestValidHash",
        "Spec optimistic sync, \"How to apply latestValidHash\". INVALID with a null latest valid hash, or a nonzero one that names no payload in the judged payload's chain, invalidates the judged payload and the nodes built on it. " ++
            "It changes nothing when the judged payload is not in the store.",
        branches_domain ++ "verdict from the full node of block 3, both judged values, null or every nonzero 32 byte hash that names no payload in the chain, " ++
            "which includes the payloads of blocks 1, 4, 5 and 6",
        unknownLatestValidHash,
    ),
    p.property(
        prefix ++ "zeroLatestValidHash",
        "Lodestar, departs from spec optimistic sync, \"How to apply latestValidHash\". For a zero latest valid hash the spec invalidates the first payload of the chain and so the whole chain. " ++
            "The first payload of the chain is not in this store, and the store treats the hash as unknown: it invalidates the judged payload and the nodes built on it, or nothing when the judged payload is not in the store.",
        branches_domain ++ "verdict from the full node of any block, both judged values, zero as latest valid hash",
        zeroLatestValidHash,
    ),
    p.property(
        prefix ++ "sharedPayload",
        "Spec `OptimisticStore` and optimistic sync, \"How to optimistically import payloads\". INVALID applies to the payload, so the full nodes of all blocks that carry it are invalid with every node built on them, " ++
            "and a later block that carries it cannot deliver it.",
        "Gloas, blocks 2 and 3 with one payload hash, block 2 on the empty node of block 1 and block 3 on the full node of the anchor, " ++
            "blocks 4 and 5 on their full nodes and block 6 on block 3's empty node; the payload judged through block 2 or 3, " ++
            "or the payload of block 4 with the anchor's payload as latest valid hash; block 7 carries the payload after the verdict, and its envelope arrives as syncing",
        sharedPayload,
    ),
    p.property(
        prefix ++ "validPayload",
        "Spec optimistic sync, \"How to optimistically import payloads\" and \"How to apply latestValidHash\". INVALID never changes a VALID payload. " ++
            "When the latest valid hash is a VALID payload or one above it, INVALID invalidates the payloads above that hash and nothing else.",
        valid_domain ++ "any payload in the chain of that node or the anchor's base as latest valid hash. " ++
            "For a verdict that contradicts VALID or names the judged payload itself as valid, only the VALID nodes are checked",
        validPayload,
    ),
    p.property(
        prefix ++ "contradictoryVerdict",
        "Lodestar, departs from spec optimistic sync, \"How to apply latestValidHash\". When the range above the latest valid hash holds a VALID payload, the spec still invalidates every payload in it that is not validated, with its descendants. " ++
            "The store then invalidates only the judged payload and the nodes built on it, and nothing when the judged payload is itself VALID or not in the store.",
        valid_domain ++ "the anchor's payload or the anchor's base as latest valid hash",
        contradictoryVerdict,
    ),
    p.property(
        prefix ++ "repeatedVerdict",
        "Spec optimistic sync, \"How to optimistically import payloads\". A second INVALID with a null latest valid hash on a payload that is already invalid changes nothing. " ++
            "On any other payload it adds its own invalid nodes to the first verdict's.",
        branches_domain ++ "from_block verdicts with a null latest valid hash on block 2's payload and then on any of the seven payloads",
        repeatedVerdict,
    ),
    p.property(
        prefix ++ "lowerLatestValidHash",
        "Spec optimistic sync, \"How to apply latestValidHash\". INVALID on an already invalid payload still invalidates every payload above its latest valid hash. Payloads that are already invalid stay invalid.",
        branches_domain ++ "from_block verdict on the payload of block 2 or 4 with a null latest valid hash, then a verdict from the full node of block 4, both judged values, " ++
            "any payload below block 4's in its chain or the anchor's base as latest valid hash",
        lowerLatestValidHash,
    ),
    p.property(
        prefix ++ "isOptimistic",
        "Spec `is_optimistic` and optimistic sync, \"How to optimistically import payloads\". A node is optimistic if and only if the payload it carries is not validated. A node whose payload is INVALIDATED or VALID is not optimistic.",
        branches_domain ++ "VALID on block 2's payload, then INVALID by from_block with a null latest valid hash on the payload of block 1, 3, 4, 5 or 6",
        isOptimistic,
    ),
    p.property(
        prefix ++ "basePayload",
        "Lodestar, departs from spec optimistic sync, \"How to optimistically import payloads\". The spec invalidates a judged payload and every node built on it. " ++
            "The store ignores INVALID for the payload the anchor builds on, since every node descends from it.",
        "Gloas, anchor block 0 justified and finalized, chain 0-1-2 on empty nodes, block 3 on the anchor's full node, block 4 on block 1's full node, every payload delivered and not validated; " ++
            "from_block verdict from the empty node of block 0, 1 or 2, null, zero or an unknown hash as latest valid hash",
        basePayload,
    ),
    p.property(
        prefix ++ "verdictResult",
        "Lodestar, no spec text. INVALID returns `applied` if and only if it changes the status of a node. Otherwise it returns `contradiction` when the payload it starts from is VALID, also for a rejected child, or when it rejects a child and the latest valid hash is below a VALID payload, " ++
            "`nothing_to_invalidate` when the latest valid hash is the payload the verdict starts from, `already_applied` when the payloads it covers are already invalid or it starts from an invalid payload with a null or unknown latest valid hash, and `unusable_lvh` for any other rejected child with such a hash.",
        branches_domain ++ "verdict from the full node of block 4 with no earlier verdict, after VALID on block 2's payload or after INVALID on block 3's payload, " ++
            "or from the full node of block 2 after VALID on its payload; both judged values; null, an unknown hash, the anchor's base or the payload of block 0, 2, 3 or 4 as latest valid hash",
        verdictResult,
    ),
};

fn chooseJudged() InvalidJudged {
    return if (choose("child_payload", 2) == 1) .child_payload else .from_block;
}

fn full(block: u8) Node {
    return Tree.node(block, .full);
}

fn eql(a: Root, b: Root) bool {
    return std.mem.eql(u8, &a, &b);
}

fn build(parents: []const u8, on_full: []const bool) Tree {
    var tr: Tree = .init();
    tr.tick(tr.store.slotStartMs(tree.t + 9));
    tr.deliver(0);
    for (parents, on_full) |parent, is_full| addDelivered(&tr, parent, is_full);
    _ = tr.head();
    return tr;
}

fn addDelivered(tr: *Tree, parent: u8, is_full: bool) void {
    tr.deliver(tr.add(.{ .parent = parent, .slot = tree.t + tr.count, .full = is_full }));
}

const tree_blocks = 7;

fn branches() Tree {
    return build(&.{ 0, 1, 2, 3, 1, 3 }, &.{ true, false, true, true, true, false });
}

/// Spec `invalidPayload` for a `latestValidHash` in `from`'s payload chain: the child of the
/// payload with that hash. Null when the child is a payload the store does not hold.
fn invalidPayload(tr: *const Tree, from: Node, latest_valid_hash: Root) ?u8 {
    for (0..tr.count) |i| {
        const block: u8 = @intCast(i);
        if (tr.descends(from, full(block)) and eql(tr.bidParentHash(block), latest_valid_hash)) return block;
    }
    return null;
}

fn isInvalid(tr: *const Tree, of: Node, invalid: []const ?u8) bool {
    for (invalid) |maybe| {
        const block = maybe orelse continue;
        if (tr.descends(of, full(block))) return true;
    }
    return false;
}

/// The block whose payload `of` carries, null for the payload the anchor builds on.
fn payloadBlock(tr: *const Tree, of: Node) ?u8 {
    if (of.payload_status == .full) return @intCast(of.block);
    var current: u8 = @intCast(of.block);
    while (current != 0) : (current = tr.parents[current]) {
        if (tr.on_full[current]) return tr.parents[current];
    }
    return null;
}

/// Checks every node: invalid if and only if it is or builds on the `full` node of a block in
/// `invalid`, valid if and only if it carries the payload of block `valid` or one below it.
fn checkStatuses(tr: *Tree, invalid: []const ?u8, valid: ?u8) void {
    for (0..tr.count) |i| {
        const block: u8 = @intCast(i);
        inline for (.{ .pending, .empty, .full }) |payload_status| {
            const node = Tree.node(block, payload_status);
            const expected: tree.ExecutionStatus = if (isInvalid(tr, node, invalid))
                .invalid
            else if (valid != null and isBelow(tr, payloadBlock(tr, node), valid.?))
                .valid
            else
                .syncing;
            p.equal(@tagName(payload_status) ++ " node status", expected, tr.execution(node));
        }
    }
}

fn isBelow(tr: *const Tree, payload: ?u8, valid: u8) bool {
    return tr.descends(full(valid), full(payload orelse return true));
}

fn verdict(tr: *Tree, from: Node, latest_valid_hash: ?Root, judged: InvalidJudged) VerdictResult {
    const block: u8 = @intCast(from.block);
    const hash = if (from.payload_status == .full) tree.hashOf(block) else tr.bidParentHash(block);
    return tr.store.onPayloadInvalid(tree.rootOf(block), hash, latest_valid_hash, judged) catch unreachable;
}

/// Block 2 and the chain 3-4-5 on block 1, block 6 on block 4. The symbolic choices come late, so
/// their paths share the blocks before them.
fn anyBranches(b3_on_full: ?bool) Tree {
    var tr = build(&.{ 0, 1 }, &.{ true, true });
    addDelivered(&tr, 1, b3_on_full orelse (choose("b3_on_full", 2) == 1));
    addDelivered(&tr, 3, choose("b4_on_full", 2) == 1);
    addDelivered(&tr, 4, choose("b5_on_full", 2) == 1);
    addDelivered(&tr, 4, false);
    _ = tr.head();
    return tr;
}

fn descendants() void {
    var tr = anyBranches(null);
    const judged: u8 = @intCast(choose("judged", tree_blocks));
    _ = verdict(&tr, full(judged), null, .from_block);
    checkStatuses(&tr, &.{judged}, null);
}

fn laterBlock() void {
    var tr = branches();
    const judged: u8 = @intCast(choose("judged", tree_blocks));
    _ = verdict(&tr, full(judged), null, .from_block);
    _ = tr.add(.{ .parent = judged, .slot = tree.t + 8, .full = false });
    checkStatuses(&tr, &.{judged}, null);
}

/// Any hash of a payload in the chain of `from`, which includes the payload the anchor builds on.
fn choosePayloadHash(tr: *const Tree, from: Node) Root {
    const choice = choose("latest_valid_payload", tree_blocks + 1);
    if (choice == tree_blocks) return tree.base_hash;
    const block: u8 = @intCast(choice);
    p.assume(tr.descends(from, full(block)));
    return tree.hashOf(block);
}

fn latestValidHash() enum { applied, child_not_in_store } {
    var tr = anyBranches(false);
    const starts = [_]Node{ full(5), Tree.node(5, .empty), full(6) };
    const from = starts[choose("from", starts.len)];
    const judged = chooseJudged();
    const hash = choosePayloadHash(&tr, from);

    const lowest = invalidPayload(&tr, from, hash);
    p.assume(lowest != null or judged == .child_payload);
    _ = verdict(&tr, from, hash, judged);
    checkStatuses(&tr, &.{lowest}, null);
    return if (lowest == null) .child_not_in_store else .applied;
}

fn unknownLatestValidHash() JudgedOnly {
    var tr = branches();
    const judged = chooseJudged();
    const words = p.array("latest_valid_hash", u64, 4);
    // Payloads 3, 2 and 0 and the anchor's base are the chain. Each hash repeats one byte.
    inline for (.{ tree.hashOf(3), tree.hashOf(2), tree.hashOf(0), tree.base_hash }) |hash| {
        const word = std.mem.readInt(u64, hash[0..8], .little);
        p.assume((words[0] ^ word) | (words[1] ^ word) | (words[2] ^ word) | (words[3] ^ word) != 0);
    }

    p.assume(words[0] | words[1] | words[2] | words[3] != 0);

    const hash: ?Root = if (choose("null_hash", 2) == 1) null else @bitCast(words);
    _ = verdict(&tr, full(3), hash, judged);
    return checkJudgedOnly(&tr, 3, judged);
}

const JudgedOnly = enum { judged_payload_only, unchanged };

fn checkJudgedOnly(tr: *Tree, from: u8, judged: InvalidJudged) JudgedOnly {
    if (judged == .child_payload) {
        checkStatuses(tr, &.{}, null);
        return .unchanged;
    }
    checkStatuses(tr, &.{from}, null);
    return .judged_payload_only;
}

fn zeroLatestValidHash() JudgedOnly {
    var tr = branches();
    const from: u8 = @intCast(choose("from", tree_blocks));
    const judged = chooseJudged();
    _ = verdict(&tr, full(from), @splat(0), judged);
    return checkJudgedOnly(&tr, from, judged);
}

/// Adds a block with payload hash `payload_hash`, which `Tree.add` cannot repeat, on the payload `parent_hash`.
fn addWithHashes(tr: *Tree, parent: u8, is_full: bool, payload_hash: Root, parent_hash: Root) u8 {
    const block = tr.count;
    const slot = tree.t + block;
    tr.store.onBlockSummary(.{
        .root = tree.rootOf(block),
        .parent_root = tree.rootOf(parent),
        .slot = slot,
        .proposer_index = block,
        .state_root = tree.rootOf(block),
        .fork = tree.config.forkSeq(slot),
        .justified_checkpoint = tr.anchor,
        .finalized_checkpoint = tr.anchor,
        .unrealized_justified_checkpoint = tr.anchor,
        .unrealized_finalized_checkpoint = tr.anchor,
        .payload_block_hash = payload_hash,
        .bid_parent_block_hash = parent_hash,
        .execution_status = .syncing,
    }) catch unreachable;
    tr.parents[block] = parent;
    tr.on_full[block] = is_full;
    tr.slots[block] = slot;
    tr.count += 1;
    return block;
}

fn sharedPayload() void {
    var tr = build(&.{ 0, 1 }, &.{ true, false });
    const shared = tree.hashOf(2);
    tr.deliver(addWithHashes(&tr, 0, true, shared, tree.hashOf(0)));
    tr.deliver(tr.add(.{ .parent = 2, .slot = tree.t + 4, .full = true }));
    tr.deliver(addWithHashes(&tr, 3, true, tree.hashOf(5), shared));
    tr.deliver(tr.add(.{ .parent = 3, .slot = tree.t + 6, .full = false }));

    _ = switch (choose("judged_through", 3)) {
        0 => verdict(&tr, full(2), null, .from_block),
        1 => tr.store.onPayloadInvalid(tree.rootOf(3), shared, null, .from_block) catch unreachable,
        else => verdict(&tr, full(4), tree.hashOf(0), .from_block),
    };
    checkStatuses(&tr, &.{ 2, 3 }, null);

    const late = addWithHashes(&tr, 0, true, shared, tree.hashOf(0));
    const refused = if (tr.store.onExecutionPayloadEnvelope(tree.rootOf(late), .syncing)) |_| false else |_| true;
    p.expect("late delivery refused", refused and !tr.store.isPayloadVerified(late));
}

const ValidThenInvalid = struct {
    from: u8,
    judged: InvalidJudged,
    /// Spec `invalidPayload`, null when it is not in the store.
    lowest: ?u8,
    hash: Root,
};

fn chooseValidThenInvalid(tr: *Tree) ValidThenInvalid {
    p.equal("valid verdict", VerdictResult.applied, tr.store.onPayloadValid(tree.hashOf(2)));
    const from: u8 = @intCast(2 + choose("from", 3));
    const judged = chooseJudged();
    const hash = choosePayloadHash(tr, full(from));
    return .{ .from = from, .judged = judged, .lowest = invalidPayload(tr, full(from), hash), .hash = hash };
}

fn validPayload() enum { above_valid, child_not_in_store, contradictory } {
    var tr = branches();
    const case = chooseValidThenInvalid(&tr);
    _ = verdict(&tr, full(case.from), case.hash, case.judged);
    const consistent = if (case.lowest) |lowest| lowest > 2 else case.judged == .child_payload;
    if (consistent) {
        checkStatuses(&tr, &.{case.lowest}, 2);
        return if (case.lowest == null) .child_not_in_store else .above_valid;
    }
    for (0..tr.count) |i| {
        inline for (.{ .pending, .empty, .full }) |payload_status| {
            const node = Tree.node(@intCast(i), payload_status);
            if (isBelow(&tr, payloadBlock(&tr, node), 2)) p.equal("stays valid", tree.ExecutionStatus.valid, tr.execution(node));
        }
    }
    return .contradictory;
}

fn contradictoryVerdict() enum { judged_payload_only, unchanged } {
    var tr = branches();
    const case = chooseValidThenInvalid(&tr);
    p.assume(case.lowest != null and case.lowest.? <= 2);
    _ = verdict(&tr, full(case.from), case.hash, case.judged);
    if (case.from == 2 or case.judged == .child_payload) {
        checkStatuses(&tr, &.{}, 2);
        return .unchanged;
    }
    checkStatuses(&tr, &.{case.from}, 2);
    return .judged_payload_only;
}

fn repeatedVerdict() enum { already_invalid, second_payload } {
    var tr = branches();
    _ = verdict(&tr, full(2), null, .from_block);
    _ = tr.head();
    const second: u8 = @intCast(choose("second", tree_blocks));
    _ = verdict(&tr, full(second), null, .from_block);
    checkStatuses(&tr, &.{ 2, second }, null);
    return if (tr.descends(full(second), full(2))) .already_invalid else .second_payload;
}

fn lowerLatestValidHash() enum { start_judged_before, ancestor_judged_before } {
    var tr = branches();
    const first: u8 = if (choose("first", 2) == 0) 2 else 4;
    _ = verdict(&tr, full(first), null, .from_block);
    const judged = chooseJudged();
    const hash = choosePayloadHash(&tr, full(4));
    p.assume(!eql(hash, tree.hashOf(4)));

    const lowest = invalidPayload(&tr, full(4), hash);
    _ = verdict(&tr, full(4), hash, judged);
    checkStatuses(&tr, &.{ first, lowest }, null);
    return if (first == 4) .start_judged_before else .ancestor_judged_before;
}

fn isOptimistic() void {
    var tr = branches();
    _ = tr.store.onPayloadValid(tree.hashOf(2));
    const candidates = [_]u8{ 1, 3, 4, 5, 6 };
    const judged = candidates[choose("judged", candidates.len)];
    _ = verdict(&tr, full(judged), null, .from_block);
    for (0..tr.count) |i| {
        inline for (.{ .pending, .empty, .full }) |payload_status| {
            const node = Tree.node(@intCast(i), payload_status);
            const resolved = isInvalid(&tr, node, &.{judged}) or isBelow(&tr, payloadBlock(&tr, node), 2);
            p.equal("optimistic", !resolved, tr.store.isOptimistic(node) catch unreachable);
        }
    }
}

fn basePayload() void {
    var tr = build(&.{ 0, 1, 0, 1 }, &.{ false, false, true, true });
    const from: u8 = @intCast(choose("from", 3));
    const hashes = [_]?Root{ null, @splat(0), @splat(0x99) };
    _ = verdict(&tr, Tree.node(from, .empty), hashes[choose("latest_valid_hash", hashes.len)], .from_block);
    checkStatuses(&tr, &.{}, null);
}

const History = enum { none, valid, valid_start, invalid };

fn verdictResult() enum { applied, already_applied, contradiction, unusable_lvh, nothing_to_invalidate } {
    var tr = branches();
    const history: History = @fromBackingInt(@intCast(choose("history", 4)));
    switch (history) {
        .none => {},
        .valid, .valid_start => _ = tr.store.onPayloadValid(tree.hashOf(2)),
        .invalid => _ = verdict(&tr, full(3), null, .from_block),
    }
    const from = full(if (history == .valid_start) 2 else 4);
    const judged = chooseJudged();
    const hashes = [_]?Root{ null, @splat(0x99), tree.base_hash, tree.hashOf(0), tree.hashOf(2), tree.hashOf(3), tree.hashOf(4) };
    const choice = choose("latest_valid_hash", hashes.len);
    const hash = hashes[choice];

    const before = statuses(&tr);
    const result = verdict(&tr, from, hash, judged);
    p.equal("applied", !std.mem.eql(tree.ExecutionStatus, &before, &statuses(&tr)), result == .applied);
    const expected = expectedResult(&tr, history, from, judged, if (choice < 2) null else hash);
    p.equal("result", expected, result);
    return switch (expected) {
        .applied => .applied,
        .already_applied => .already_applied,
        .contradiction => .contradiction,
        .unusable_lvh => .unusable_lvh,
        .nothing_to_invalidate => .nothing_to_invalidate,
        .unknown_lvh => unreachable,
    };
}

fn expectedResult(tr: *const Tree, history: History, from: Node, judged: InvalidJudged, known_hash: ?Root) VerdictResult {
    if (history == .valid_start) return .contradiction;
    const hash = known_hash orelse {
        if (history == .invalid) return .already_applied;
        return if (judged == .child_payload) .unusable_lvh else .applied;
    };
    const lowest = invalidPayload(tr, from, hash) orelse return .nothing_to_invalidate;
    if (history == .valid and lowest <= 2 and judged == .child_payload) return .contradiction;
    if (history == .invalid and lowest >= 3) return .already_applied;
    return .applied;
}

fn statuses(tr: *Tree) [tree_blocks * 3]tree.ExecutionStatus {
    var result: [tree_blocks * 3]tree.ExecutionStatus = undefined;
    for (0..tree_blocks) |i| {
        inline for (.{ .pending, .empty, .full }, 0..) |payload_status, offset| {
            result[3 * i + offset] = tr.execution(Tree.node(@intCast(i), payload_status));
        }
    }
    return result;
}
