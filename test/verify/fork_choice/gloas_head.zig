//! Gloas head properties: `Store` against the spec transcription in `spec_head.zig`, on small
//! block trees whose shape, payload deliveries, PTC votes, proposer boost, time, votes and
//! balances are symbolic. Block roots and vote targets stay concrete, so the store's hash maps
//! see concrete keys.

const std = @import("std");
const p = @import("proof");
const fc = @import("fork_choice");
const spec = @import("spec_head.zig");
const config = @import("config").mainnet.config;
const preset = @import("preset").preset;

const Store = fc.Store;
const Root = fc.store.Root;
const Model = spec.SpecStore(preset.PTC_SIZE);
const SPE = preset.SLOTS_PER_EPOCH;
const unit = preset.EFFECTIVE_BALANCE_INCREMENT;
const slot_ms = config.chain.SLOT_DURATION_MS;
const anchor_slot = config.chain.GLOAS_FORK_EPOCH * SPE;
/// Two epochs after the anchor, so every shuffling dependent root is in the store.
const t = anchor_slot + 2 * SPE;

const prefix = "fork_choice.gloas_head.";
/// Each takes 15 to 180 s, so they run under `zig build verify:extended` only.
pub const properties = if (@import("suite_options").extended) .{
    p.property(
        prefix ++ "payloadDecision",
        "Without votes, the store's head and every node's weight equal the spec's when the head block's payload decision rests on delivery and PTC votes.",
        "Gloas anchor with delivered payload, child B on its empty or full node, B delivered or not, PTC majority for or against B's payload or no PTC votes, current slot one or two after B, 32 increments per validator",
        payloadDecision,
    ),
    p.property(
        prefix ++ "proposerBoost",
        "The store's head and every node's weight equal the spec's when a timely or late child of the previous slot's block competes for its payload decision.",
        "Gloas anchor with delivered payload, delivered child B on its empty or full node, PTC majority for or against B's payload or no PTC votes, child C on B's empty or full node at B's slot plus one, arriving 0 or 5 s into the slot, current slot C's or the next, two validators with 1 and 0..2048 increments, no votes",
        proposerBoost,
    ),
    p.property(
        prefix ++ "vote",
        "The store's head and every node's weight equal the spec's when one queued or applied vote supports a payload decision.",
        "Gloas anchor with delivered payload, delivered child B on the anchor's full node, PTC majority for or against B's payload or no PTC votes, one vote for B's empty or full node at B's slot plus one, current slot one or two after B, voter 1..64 and non-voter 0..2048 increments",
        vote,
    ),
    p.property(
        prefix ++ "invalidPayload",
        "An engine INVALID verdict marks the payload invalid unless it is in the justified checkpoint's payload chain, and afterwards every node's execution status, the head and every weight equal the spec's.",
        "Gloas anchor A, children B then C of A on its empty or full node, child D of C in the next epoch justifying C, every payload delivered, INVALID for one of A, B, C or D with the parent payload, null or an unknown latest valid hash",
        invalidPayload,
    ),
} else .{};

const validator_count = 2;
var increments: [validator_count]u16 = undefined;
var buffer: [1 << 20]u8 align(64) = undefined;
var fba: std.heap.FixedBufferAllocator = undefined;

fn inSlotCommittee(slot: u64, validator: u64) bool {
    return validator % 2 == slot % 2;
}

fn justifiedBalances(_: *anyopaque, allocator: std.mem.Allocator, _: fc.Checkpoint) anyerror!fc.JustifiedBalances {
    const values = try allocator.dupe(u16, &increments);
    errdefer allocator.free(values);
    return .{ .effective_balance_increments = values, .active_unslashed = try std.bit_set.Dynamic.initFull(allocator, values.len) };
}

fn slotCommitteeMembers(_: *anyopaque, allocator: std.mem.Allocator, _: Root, slot: u64, out: *std.ArrayList(u64)) anyerror!void {
    for (0..validator_count) |v| {
        if (inSlotCommittee(slot, v)) try out.append(allocator, v);
    }
}

const vtable: fc.StateProvider.VTable = .{ .justifiedBalances = justifiedBalances, .slotCommitteeMembers = slotCommitteeMembers };

fn checkpointBalance(_: *const anyopaque, _: spec.Checkpoint, validator: usize) u64 {
    return @as(u64, increments[validator]) * unit;
}

const model_config: spec.Config = .{
    .slots_per_epoch = SPE,
    .slot_duration_ms = slot_ms,
    .attestation_due_bps = config.chain.ATTESTATION_DUE_BPS_GLOAS,
    .payload_attestation_due_bps = config.chain.PAYLOAD_ATTESTATION_DUE_BPS,
    .proposer_score_boost = config.chain.PROPOSER_SCORE_BOOST,
    .reorg_head_weight_threshold = config.chain.REORG_HEAD_WEIGHT_THRESHOLD,
    .min_seed_lookahead = preset.MIN_SEED_LOOKAHEAD,
    .in_slot_committee = inSlotCommittee,
    .validator_count = validator_count,
    .checkpoint_balance = checkpointBalance,
    .balance_ctx = &increments,
};

/// The store and the spec model, driven with the same events.
const Pair = struct {
    store: Store,
    model: Model,
    anchor: fc.Checkpoint,

    fn init(allocator: std.mem.Allocator) Pair {
        const root = rootOf(0);
        const anchor: fc.Checkpoint = .{ .epoch = anchor_slot / SPE, .root = root };
        var store = Store.initFromSummary(allocator, &config, 0, .{
            .root = root,
            .parent_root = @splat(0),
            .slot = anchor_slot,
            .proposer_index = 0,
            .state_root = root,
            .fork = config.forkSeq(anchor_slot),
            .justified_checkpoint = anchor,
            .finalized_checkpoint = anchor,
            .unrealized_justified_checkpoint = anchor,
            .unrealized_finalized_checkpoint = anchor,
            .payload_block_hash = hashOf(0),
            .bid_parent_block_hash = @splat(0xee),
            .execution_status = .syncing,
        }, anchor_slot, .{ .ctx = &increments, .vtable = &vtable }) catch unreachable;
        const model = Model.init(allocator, model_config, 0, .{
            .root = root,
            .parent = 0,
            .slot = anchor_slot,
            .proposer_index = 0,
            .bid_block_hash = hashOf(0),
            .bid_parent_block_hash = @splat(0xee),
            .justified_checkpoint = undefined,
            .finalized_checkpoint = undefined,
            .unrealized_justified_checkpoint = undefined,
            .unrealized_finalized_checkpoint = undefined,
        }) catch unreachable;
        _ = &store;
        return .{ .store = store, .model = model, .anchor = anchor };
    }

    fn tick(self: *Pair, time: u64) void {
        self.store.onTick(time) catch unreachable;
        self.model.onTick(time);
    }

    fn deliver(self: *Pair, block: u8) void {
        self.store.onExecutionPayloadEnvelope(rootOf(block), .syncing) catch unreachable;
        self.model.onExecutionPayloadEnvelope(block, false) catch unreachable;
    }

    /// Block `index` (its index in the model) on `parent`'s full or empty node, at `slot`.
    fn addBlock(self: *Pair, index: u8, parent: u8, slot: u64, full: bool) void {
        self.addJustifyingBlock(index, parent, slot, full, self.anchor);
    }

    /// `addBlock` whose post-state justifies `justified`; the finalized checkpoint stays the anchor.
    fn addJustifyingBlock(self: *Pair, index: u8, parent: u8, slot: u64, full: bool, justified: fc.Checkpoint) void {
        const p_block = &self.model.blocks.items[parent];
        const bid_parent = if (full) p_block.bid_block_hash else p_block.bid_parent_block_hash;
        const cp = self.anchor;
        const jcp: spec.Checkpoint = .{ .epoch = justified.epoch, .root = justified.root };
        self.store.onBlockSummary(.{
            .root = rootOf(index),
            .parent_root = rootOf(parent),
            .slot = slot,
            .proposer_index = index,
            .state_root = rootOf(index),
            .fork = config.forkSeq(slot),
            .justified_checkpoint = justified,
            .finalized_checkpoint = cp,
            .unrealized_justified_checkpoint = justified,
            .unrealized_finalized_checkpoint = cp,
            .payload_block_hash = hashOf(index),
            .bid_parent_block_hash = bid_parent,
            .execution_status = .syncing,
        }) catch unreachable;
        const mcp: spec.Checkpoint = .{ .epoch = cp.epoch, .root = cp.root };
        self.model.onBlock(.{
            .root = rootOf(index),
            .parent = parent,
            .slot = slot,
            .proposer_index = index,
            .bid_block_hash = hashOf(index),
            .bid_parent_block_hash = bid_parent,
            .justified_checkpoint = jcp,
            .finalized_checkpoint = mcp,
            .unrealized_justified_checkpoint = jcp,
            .unrealized_finalized_checkpoint = mcp,
        }) catch unreachable;
    }

    fn ptcVotes(self: *Pair, block: u8, count: u16, present: bool) void {
        var positions: [preset.PTC_SIZE]u16 = undefined;
        for (0..count) |i| positions[i] = @intCast(i);
        const slot = self.model.blocks.items[block].slot;
        self.store.onPtcVotes(rootOf(block), slot, positions[0..count], present, present) catch unreachable;
        self.model.onPayloadAttestation(block, slot, positions[0..count], present, present);
    }

    fn vote(self: *Pair, validator: u8, block: u8, slot: u64, payload_present: bool) void {
        const epoch = slot / SPE;
        const target = self.model.getCheckpointBlock(block, epoch).?;
        const data: fc.store.AttestationData = .{
            .slot = slot,
            .index = @intFromBool(payload_present),
            .beacon_block_root = rootOf(block),
            .source = self.anchor,
            .target = .{ .epoch = epoch, .root = rootOf(@intCast(target)) },
        };
        self.store.onAttestationData(&data, &.{validator}, false) catch unreachable;
        self.model.onAttestation(slot, block, payload_present, &.{validator}) catch unreachable;
    }

    fn compareExecution(self: *Pair) void {
        for (self.model.blocks.items, 0..) |*block, i| {
            inline for (.{ spec.PayloadStatus.pending, spec.PayloadStatus.empty, spec.PayloadStatus.full }) |status| {
                if (status != .full or block.payload_verified) {
                    const node: Model.Node = .{ .block = i, .payload_status = status };
                    const store_node: fc.ForkChoiceNode = .{ .block = @intCast(i), .payload_status = @fromBackingInt(@intCast(@backingInt(status))) };
                    const expected: fc.ExecutionStatus = switch (self.model.executionVerdict(node)) {
                        .valid => .valid,
                        .syncing => .syncing,
                        .invalid => .invalid,
                    };
                    p.equal("execution status", @backingInt(expected), @backingInt(self.store.executionStatus(store_node) catch unreachable));
                }
            }
        }
    }

    /// The head and the weight of every node that exists agree.
    fn compare(self: *Pair) fc.ForkChoiceNode {
        const expected = self.model.getHead() catch unreachable;
        const actual = self.store.getHead() catch unreachable;
        p.equal("head block", expected.block, @as(usize, actual.block));
        p.equal("head payload status", @backingInt(expected.payload_status), @backingInt(actual.payload_status));
        for (self.model.blocks.items, 0..) |block, i| {
            inline for (.{ spec.PayloadStatus.pending, spec.PayloadStatus.empty, spec.PayloadStatus.full }) |status| {
                if (status != .full or block.payload_verified) {
                    const node: Model.Node = .{ .block = i, .payload_status = status };
                    const store_node: fc.ForkChoiceNode = .{ .block = @intCast(i), .payload_status = @fromBackingInt(@intCast(@backingInt(status))) };
                    p.equal("weight", self.model.getWeight(node), self.store.getWeight(store_node) catch unreachable);
                }
            }
        }
        return actual;
    }
};

fn rootOf(index: u8) Root {
    return @splat(index + 1);
}

fn hashOf(index: u8) Root {
    return @splat(index + 0x41);
}

const Head = enum { a, b_empty, b_full, c };

fn headOf(node: fc.ForkChoiceNode) Head {
    if (node.block == 0) return .a;
    if (node.block == 2) return .c;
    return if (node.payload_status == .full) .b_full else .b_empty;
}

fn setPtc(pair: *Pair, ptc: u32) void {
    switch (ptc) {
        0 => {},
        1 => pair.ptcVotes(1, 300, true),
        2 => pair.ptcVotes(1, 300, false),
        else => unreachable,
    }
}

/// Anchor with its payload delivered, then B at slot `t` on the anchor's full or empty node.
fn start(full: bool) Pair {
    fba = .init(&buffer);
    var pair = Pair.init(fba.allocator());
    pair.deliver(0);
    pair.tick(t * slot_ms);
    pair.addBlock(1, 0, t, full);
    return pair;
}

fn payloadDecision() enum { a, b_empty, b_full } {
    const b_full = p.symbol("b_on_full", u32);
    const b_delivered = p.symbol("b_delivered", u32);
    const ptc = p.symbol("ptc", u32);
    const later = p.symbol("later", u32);
    p.assume(b_full <= 1 and b_delivered <= 1 and ptc <= 2 and later <= 1);
    increments = .{ 32, 32 };

    var pair = start(b_full == 1);
    if (b_delivered == 1) pair.deliver(1);
    setPtc(&pair, ptc);
    pair.tick((t + 1 + later) * slot_ms + 1000);
    return switch (headOf(pair.compare())) {
        .a => .a,
        .b_empty => .b_empty,
        .b_full => .b_full,
        .c => unreachable,
    };
}

/// C always extends B, so the head never stops at B's empty node: when C builds on it the head
/// moves on to C, and when C builds on B's full node that node wins the payload decision.
fn proposerBoost() enum { a, b_full, c } {
    const other = p.symbol("increments_1", u32);
    const b_full = p.symbol("b_on_full", u32);
    const ptc = p.symbol("ptc", u32);
    const c_full = p.symbol("c_on_full", u32);
    const late = p.symbol("c_late", u32);
    const later = p.symbol("later", u32);
    p.assume(other <= 2048);
    p.assume(b_full <= 1 and ptc <= 2 and c_full <= 1 and late <= 1 and later <= 1);
    increments = .{ 1, @intCast(other) };

    var pair = start(b_full == 1);
    pair.deliver(1);
    setPtc(&pair, ptc);
    pair.tick((t + 1) * slot_ms + late * 5000);
    pair.addBlock(2, 1, t + 1, c_full == 1);
    pair.tick((t + 1 + later) * slot_ms + 6000);
    return switch (headOf(pair.compare())) {
        .a => .a,
        .b_full => .b_full,
        .c => .c,
        .b_empty => unreachable,
    };
}

fn vote() enum { b_empty, b_full } {
    const voter = p.symbol("increments_0", u32);
    const other = p.symbol("increments_1", u32);
    const ptc = p.symbol("ptc", u32);
    const present = p.symbol("payload_present", u32);
    const later = p.symbol("later", u32);
    p.assume(voter >= 1 and voter <= 64 and other <= 2048);
    p.assume(ptc <= 2 and present <= 1 and later <= 1);
    increments = .{ @intCast(voter), @intCast(other) };

    var pair = start(true);
    pair.deliver(1);
    setPtc(&pair, ptc);
    pair.tick((t + 1) * slot_ms + 1000);
    switch (present) {
        inline 0, 1 => |k| pair.vote(0, 1, t + 1, k == 1),
        else => unreachable,
    }
    pair.tick((t + 1 + later) * slot_ms + 2000);
    return switch (headOf(pair.compare())) {
        .b_empty => .b_empty,
        .b_full => .b_full,
        .a, .c => unreachable,
    };
}

const LatestValid = enum { parent, none, unknown };
const Verdict = enum { applied, justified_payload };

fn invalidPayload() Verdict {
    const b_full = p.symbol("b_on_full", u32);
    const c_full = p.symbol("c_on_full", u32);
    const target = p.symbol("invalid_block", u32);
    const lvh = p.symbol("latest_valid_hash", u32);
    p.assume(b_full <= 1 and c_full <= 1 and target <= 3 and lvh <= 2);
    increments = .{ 32, 32 };

    var pair = start(b_full == 1);
    pair.deliver(1);
    pair.addBlock(2, 0, t, c_full == 1);
    pair.deliver(2);
    pair.tick((t + SPE) * slot_ms);
    // B (index 1) is imported before the justified block C (index 2) but is not its ancestor.
    pair.addJustifyingBlock(3, 2, t + SPE, false, .{ .epoch = t / SPE, .root = rootOf(2) });
    pair.deliver(3);
    p.expect("C justified", std.mem.eql(u8, &pair.store.justified_checkpoint.root, &rootOf(2)));

    // Concrete block roots and hashes keep the store's hash map lookups concrete.
    const result = switch (target) {
        inline 0...3 => |block| switch (lvh) {
            inline 0...2 => |kind| invalidate(&pair, block, @fromBackingInt(@intCast(kind))),
            else => unreachable,
        },
        else => unreachable,
    };
    pair.compareExecution();
    _ = pair.compare();
    return result;
}

fn invalidate(pair: *Pair, comptime block: u8, comptime latest_valid: LatestValid) Verdict {
    const b = &pair.model.blocks.items[block];
    const lvh: ?Root = switch (latest_valid) {
        .parent => b.bid_parent_block_hash,
        .none => null,
        .unknown => @splat(0x77),
    };
    const actual = pair.store.onPayloadInvalid(rootOf(block), hashOf(block), lvh, .from_block) catch unreachable;
    // With a null or unknown latest valid hash the spec invalidates the payload in question alone,
    // the same payload a latest valid hash naming its parent leaves.
    return switch (pair.model.onPayloadInvalid(block)) {
        .applied => blk: {
            p.equal("verdict", @backingInt(fc.store.VerdictResult.applied), @backingInt(actual));
            break :blk .applied;
        },
        .justified_payload => blk: {
            p.equal("verdict", @backingInt(fc.store.VerdictResult.nothing_to_invalidate), @backingInt(actual));
            break :blk .justified_payload;
        },
        .already_applied, .contradiction => unreachable,
    };
}
