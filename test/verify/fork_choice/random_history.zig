//! Random event histories on a Gloas `Store`.
//!
//! - After every event, `Rules` checks one spec rule at a time against `Record`, which holds only
//!   what was sent to the store: blocks, votes, slashings, engine verdicts and prunes. Which viable
//!   head wins and whether the boost applies are not recomputed here. The Owi properties next to
//!   this file cover them.
//! - `checkAllocationFailures` runs every event once per allocation it makes, failing that
//!   allocation and all later ones, and the same for resizes. It compares the store with one that
//!   never failed, right after the event and again at the next epoch start.
//!
//! Each rule names the spec function or section it comes from. "Lodestar" marks behaviour the spec
//! does not define, or where the store departs from it on purpose.

const std = @import("std");
const fc = @import("fork_choice");
const config = @import("config").mainnet.config;
const preset = @import("preset").preset;

const Allocator = std.mem.Allocator;
const Store = fc.Store;
const Root = fc.store.Root;
const Node = fc.ForkChoiceNode;
const Checkpoint = fc.Checkpoint;
const ExecutionStatus = fc.ExecutionStatus;
const SPE = preset.SLOTS_PER_EPOCH;
const unit = preset.EFFECTIVE_BALANCE_INCREMENT;
const slot_ms = config.chain.SLOT_DURATION_MS;
const anchor_slot = config.chain.GLOAS_FORK_EPOCH * SPE;
/// From here on every shuffling dependent block is in the store.
const usual_start_slot = anchor_slot + 2 * SPE;

const validator_count = 24;
const events_per_seed = 150;
/// The past bugs this test catches all fail within the first 200 seeds when planted in the store,
/// most within the first 20. The rest look for rarer ones, and the whole test takes about 8 s in
/// ReleaseSafe.
const rule_seed_count = 4000;
/// How many of those seeds also run with failed allocations.
const fault_seed_count = 100;
/// Ends the search for a failing index if a call never stops allocating.
const max_faults = 64;

const no_root: Root = @splat(0);
const statuses = [_]fc.PayloadStatus{ .empty, .full, .pending };

/// Justified balance of `validator` in increments, zero when it is inactive. Depends on the
/// checkpoint, so a new justified checkpoint changes vote weights.
fn justifiedIncrements(checkpoint: Checkpoint, validator: usize) u16 {
    const mix = checkpoint.root[validator] +% @as(u8, @truncate(checkpoint.epoch));
    if (mix % 11 == 0) return 0;
    return if (validator % 5 == 0) 16 + mix % 17 else 1 + mix % 6;
}

const Provider = struct {
    fn justifiedBalances(_: *anyopaque, allocator: Allocator, checkpoint: Checkpoint) anyerror!fc.JustifiedBalances {
        const values = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(values);
        var active = try std.bit_set.Dynamic.initEmpty(allocator, validator_count);
        for (values, 0..) |*value, v| {
            const increments = justifiedIncrements(checkpoint, v);
            active.setValue(v, increments > 0);
            value.* = if (increments > 0) increments else 32;
        }
        return .{ .effective_balance_increments = values, .active_unslashed = active };
    }

    fn slotCommitteeMembers(_: *anyopaque, allocator: Allocator, _: Root, slot: u64, out: *std.ArrayList(u64)) anyerror!void {
        for (0..validator_count) |v| {
            if (v % 4 == slot % 4) try out.append(allocator, v);
        }
    }

    const vtable: fc.StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
    };
};

const Event = union(enum) {
    tick: u64,
    block: NewBlock,
    envelope: Envelope,
    attestation: Attestation,
    slashing: Slashing,
    ptc: PtcVotes,
    valid: Valid,
    invalid: Invalid,
    /// How many blocks the store must drop.
    prune: usize,

    const NewBlock = struct {
        summary: fc.store.BlockSummary,
        parent: u32,
        on: fc.PayloadStatus,
        /// The parent node is invalid.
        refused: bool,
    };
    const Envelope = struct {
        block: u32,
        root: Root,
        status: ExecutionStatus,
        /// The payload, or one below it, is invalid.
        refused: bool,
    };
    const Attestation = struct {
        data: fc.store.AttestationData,
        block: u32,
        validators: [3]u64,
        count: usize,
    };
    const Slashing = struct { validator: u64, roots: [3]Root, slot: u64 };
    const PtcVotes = struct { root: Root, slot: u64, block_slot: u64, first: u16, count: u16, present: bool, available: bool };
    const Valid = struct {
        hash: Root,
        /// Null for a hash that names no payload in the store.
        payload: ?u32,
        contradiction: bool,
        /// The verdict changes the status of a payload.
        changes: bool,
    };
    const Invalid = struct { start: Node, root: Root, hash: Root, latest_valid_hash: ?Root, judged: fc.store.InvalidJudged, changes: bool = false };

    /// Sends the event to `store` and checks the outcome the event itself predicts. The refusals:
    /// - A block on an invalid payload: spec Bellatrix optimistic sync, "How to optimistically
    ///   import blocks".
    /// - An envelope on an invalid payload: spec optimistic sync, "How to optimistically import
    ///   payloads".
    ///
    /// Lodestar, no spec text: the error names, the `VerdictResult` tags, refusing an envelope that
    /// repeats an invalid payload, and how many blocks a prune drops.
    fn apply(event: *const Event, store: *Store) !void {
        switch (event.*) {
            .tick => |time_ms| try store.onTick(time_ms),
            .block => |*b| try expectRefusal(store.onBlockSummary(b.summary), b.refused, &.{error.ParentPayloadInvalid}),
            .envelope => |*e| {
                const names: []const anyerror = if (e.status == .valid) &.{error.PayloadInvalidToValid} else &.{ error.ParentPayloadInvalid, error.PayloadInvalidToValid };
                try expectRefusal(store.onExecutionPayloadEnvelope(e.root, e.status), e.refused, names);
            },
            .attestation => |*a| try store.onAttestationData(&a.data, a.validators[0..a.count], false),
            .slashing => |*s| {
                const data_1: fc.store.AttestationData = .{
                    .slot = s.slot,
                    .index = 0,
                    .beacon_block_root = s.roots[0],
                    .source = .{ .epoch = 0, .root = no_root },
                    .target = .{ .epoch = s.slot / SPE, .root = s.roots[2] },
                };
                var data_2 = data_1;
                data_2.beacon_block_root = s.roots[1];
                try store.onAttesterSlashingData(&data_1, &.{s.validator}, &data_2, &.{s.validator});
            },
            .ptc => |*p| {
                var positions: [preset.PTC_SIZE]u16 = undefined;
                for (positions[0..p.count], p.first..) |*position, i| position.* = @intCast(i);
                try store.onPtcVotes(p.root, p.slot, positions[0..p.count], p.present, p.available);
            },
            .valid => |*v| {
                const result = store.onPayloadValid(v.hash);
                if ((result == .contradiction) != v.contradiction or (result == .applied) != v.changes) return broken("VALID on {x} returned {t}", .{ v.hash[0..2], result });
            },
            .invalid => |*v| {
                const result = try store.onPayloadInvalid(v.root, v.hash, v.latest_valid_hash, v.judged);
                if ((result == .applied) != v.changes) return broken("INVALID on {x} returned {t}, it {s} a payload", .{ v.hash[0..2], result, if (v.changes) "invalidates" else "does not invalidate" });
            },
            .prune => |expected| {
                const dropped = try store.prune();
                if (dropped != expected) return broken("prune dropped {d} blocks, {d} do not descend from the finalized block", .{ dropped, expected });
            },
        }
    }

    fn expectRefusal(result: anyerror!void, refused: bool, names: []const anyerror) !void {
        if (result) |_| {
            if (refused) return broken("accepted, expected {t}", .{names[0]});
        } else |err| {
            if (err == error.OutOfMemory) return err;
            if (!refused) return broken("refused with {t}", .{err});
            if (std.mem.findScalar(anyerror, names, err) == null) return broken("refused with {t}, expected {t}", .{ err, names[0] });
        }
    }

    fn print(event: *const Event) void {
        switch (event.*) {
            .tick => |time_ms| std.debug.print("tick to slot +{d} ms {d}", .{ time_ms / slot_ms - anchor_slot, time_ms % slot_ms }),
            .block => |*b| {
                const s = &b.summary;
                std.debug.print("block {x} slot +{d} on {x} {t} proposer {d} payload {x}{s}", .{ s.root[0..2], s.slot - anchor_slot, s.parent_root[0..2], b.on, s.proposer_index, s.payload_block_hash[0..2], if (b.refused) " (refused)" else "" });
                const checkpoints = [_]Checkpoint{ s.justified_checkpoint, s.finalized_checkpoint, s.unrealized_justified_checkpoint, s.unrealized_finalized_checkpoint };
                for ([_][]const u8{ "j", "f", "uj", "uf" }, checkpoints) |name, c| std.debug.print(" {s} {d}/{x}", .{ name, c.epoch, c.root[0..2] });
            },
            .envelope => |*e| std.debug.print("envelope of {x} {t}{s}", .{ e.root[0..2], e.status, if (e.refused) " (refused)" else "" }),
            .attestation => |*a| std.debug.print("attestation by {any} for {x} slot +{d} index {d}", .{ a.validators[0..a.count], a.data.beacon_block_root[0..2], a.data.slot - anchor_slot, a.data.index }),
            .slashing => |*s| std.debug.print("slashing of {d}", .{s.validator}),
            .ptc => |*p| std.debug.print("ptc votes [{d}..{d}) for {x} slot +{d} (block +{d}) present {} available {}", .{ p.first, p.first + p.count, p.root[0..2], p.slot - anchor_slot, p.block_slot - anchor_slot, p.present, p.available }),
            .valid => |*v| std.debug.print("engine VALID {x}", .{v.hash[0..2]}),
            .invalid => |*v| {
                std.debug.print("engine INVALID at {x} {t} payload {x} {t} latest valid ", .{ v.root[0..2], v.start.payload_status, v.hash[0..2], v.judged });
                if (v.latest_valid_hash) |hash| std.debug.print("{x}", .{hash[0..2]}) else std.debug.print("null", .{});
            },
            .prune => |expected| std.debug.print("prune, {d} to drop", .{expected}),
        }
        std.debug.print("\n", .{});
    }
};

fn broken(comptime fmt: []const u8, args: anytype) error{RuleBroken} {
    std.debug.print("\nrule broken: " ++ fmt ++ "\n", args);
    return error.RuleBroken;
}

/// What the store was told, kept without asking the store. Blocks stay here after a prune.
const Record = struct {
    allocator: Allocator,
    time_ms: u64,
    blocks: std.ArrayList(Block) = .empty,
    /// Linked by `parent_hash`. The first is the payload the anchor builds on.
    payloads: std.ArrayList(Payload) = .empty,
    latest: [validator_count]?Vote = @splat(null),
    queued: [validator_count]?Vote = @splat(null),
    slashed: [validator_count]bool = @splat(false),
    justified: Checkpoint,
    finalized: Checkpoint,
    unrealized_justified: Checkpoint,
    unrealized_finalized: Checkpoint,

    const Block = struct {
        root: Root,
        /// The node the block builds on, null for the anchor.
        parent: ?Node,
        slot: u64,
        payload: u32,
        parent_payload: u32,
        justified: Checkpoint,
        finalized: Checkpoint,
        unrealized_justified: Checkpoint,
        unrealized_finalized: Checkpoint,
        delivered: bool = false,
        pruned: bool = false,
        ptc_votes: fc.store.PtcVotes = @splat(.{}),
    };
    const Payload = struct { hash: Root, parent: ?u32, verdict: ExecutionStatus = .syncing };
    const Vote = struct { slot: u64, block: u32, full: bool };

    fn init(allocator: Allocator, anchor: *const fc.store.BlockSummary, start_slot: u64) !Record {
        const checkpoint = anchor.justified_checkpoint;
        var self: Record = .{
            .allocator = allocator,
            .time_ms = start_slot * slot_ms,
            .justified = checkpoint,
            .finalized = checkpoint,
            .unrealized_justified = checkpoint,
            .unrealized_finalized = checkpoint,
        };
        try self.payloads.append(allocator, .{ .hash = anchor.bid_parent_block_hash, .parent = null });
        try self.payloads.append(allocator, .{ .hash = anchor.payload_block_hash, .parent = 0 });
        try self.blocks.append(allocator, .{
            .root = anchor.root,
            .parent = null,
            .slot = anchor.slot,
            .payload = 1,
            .parent_payload = 0,
            .justified = checkpoint,
            .finalized = checkpoint,
            .unrealized_justified = checkpoint,
            .unrealized_finalized = checkpoint,
        });
        return self;
    }

    fn currentSlot(self: *const Record) u64 {
        return self.time_ms / slot_ms;
    }

    fn block(self: *const Record, index: u32) *const Block {
        return &self.blocks.items[index];
    }

    fn find(self: *const Record, root: Root) ?u32 {
        for (self.blocks.items, 0..) |*b, i| {
            if (std.mem.eql(u8, &b.root, &root)) return @intCast(i);
        }
        return null;
    }

    fn parentNode(self: *const Record, node: Node) ?Node {
        if (node.payload_status != .pending) return pendingNode(node.block);
        return self.block(node.block).parent;
    }

    fn descends(self: *const Record, node: Node, ancestor: Node) bool {
        var current: ?Node = node;
        while (current) |n| : (current = self.parentNode(n)) {
            if (n.eql(ancestor)) return true;
        }
        return false;
    }

    fn descendsFromRoot(self: *const Record, index: u32, root: Root) bool {
        return self.descends(pendingNode(index), pendingNode(self.find(root).?));
    }

    /// The first block at or before `slot` in the chain of `index`.
    fn blockAtSlot(self: *const Record, index: u32, slot: u64) ?u32 {
        var current = index;
        while (self.block(current).slot > slot) current = (self.block(current).parent orelse return null).block;
        return current;
    }

    /// Spec `get_shuffling_dependent_root` at the current epoch, null when the block is not in the
    /// store.
    fn dependentBlock(self: *const Record, index: u32) ?u32 {
        const epoch = self.currentSlot() / SPE;
        const dependent = self.blockAtSlot(index, (epoch - preset.MIN_SEED_LOOKAHEAD) * SPE - 1) orelse return null;
        return if (self.block(dependent).pruned) null else dependent;
    }

    /// The payload a node's chain starts at: the block's own for `full`, else the one it builds on.
    fn nodePayload(self: *const Record, node: Node) u32 {
        const b = self.block(node.block);
        return if (node.payload_status == .full) b.payload else b.parent_payload;
    }

    fn payloadStatus(self: *const Record, payload: u32) ExecutionStatus {
        var status: ExecutionStatus = .valid;
        var current: ?u32 = payload;
        while (current) |i| : (current = self.payloads.items[i].parent) {
            switch (self.payloads.items[i].verdict) {
                .invalid => return .invalid,
                .syncing => status = .syncing,
                else => {},
            }
        }
        return status;
    }

    fn nodeStatus(self: *const Record, node: Node) ExecutionStatus {
        return self.payloadStatus(self.nodePayload(node));
    }

    /// Whether `payload` is in the chain of the block `root` builds on.
    fn inCheckpointChain(self: *const Record, payload: u32, root: Root) bool {
        var current: ?u32 = self.block(self.find(root).?).parent_payload;
        while (current) |i| : (current = self.payloads.items[i].parent) {
            if (i == payload) return true;
        }
        return false;
    }

    fn justifiedInvalid(self: *const Record) bool {
        return self.nodeStatus(pendingNode(self.find(self.justified.root).?)) == .invalid;
    }

    /// Whether a block in the store delivered `payload`.
    fn isHeld(self: *const Record, payload: u32) bool {
        for (self.blocks.items) |*b| {
            if (b.payload == payload and b.delivered and !b.pruned) return true;
        }
        return false;
    }

    fn markValid(self: *Record, payload: u32) void {
        var current: ?u32 = payload;
        while (current) |i| : (current = self.payloads.items[i].parent) self.payloads.items[i].verdict = .valid;
    }

    const Invalidated = struct {
        payloads: []const u32,
        /// A payload the justified checkpoint builds on ended the range.
        meets_justified: bool = false,
    };

    /// Spec optimistic sync, "How to apply `latestValidHash` when payload status is `INVALID`": the
    /// payloads an `INVALID` verdict covers, nearest first.
    /// - They run from the judged payload down to the child of the latest valid hash. For a null or
    ///   unknown hash they are the judged payload alone.
    /// - `.child_payload` judges a payload built on `start` that is not in the store, so alone it
    ///   covers nothing here.
    ///
    /// Lodestar, departs from the spec: a payload the justified checkpoint builds on is never
    /// invalidated.
    ///
    /// Lodestar, no spec text: a `VALID` payload in the range means a faulty engine, a case spec
    /// Bellatrix optimistic sync leaves out. Then only the judged payload is covered.
    fn invalidated(self: *const Record, verdict: *const Event.Invalid, buffer: *std.ArrayList(u32)) !Invalidated {
        buffer.clearRetainingCapacity();
        var hash_found = false;
        var current: ?u32 = self.nodePayload(verdict.start);
        while (current) |i| : (current = self.payloads.items[i].parent) {
            if (verdict.latest_valid_hash) |*hash| hash_found = std.mem.eql(u8, hash, &self.payloads.items[i].hash);
            // After a prune, hashes below the payload the oldest block builds on are unknown.
            if (hash_found or !self.isHeld(i)) break;
            try buffer.append(self.allocator, i);
        }
        const judged_count: usize = if (verdict.judged == .from_block) @min(1, buffer.items.len) else 0;
        const range = buffer.items[0..if (hash_found) buffer.items.len else judged_count];
        for (range, 0..) |payload, i| {
            if (self.payloads.items[payload].verdict == .valid) return .{ .payloads = range[0..@min(i, judged_count)] };
            if (self.inCheckpointChain(payload, self.justified.root)) return .{ .payloads = range[0..i], .meets_justified = true };
        }
        return .{ .payloads = range };
    }

    fn raise(current: *Checkpoint, candidate: Checkpoint) void {
        if (candidate.epoch > current.epoch) current.* = candidate;
    }

    /// Spec `update_latest_messages`.
    fn applyVote(self: *Record, validator: usize, vote: Vote) void {
        if (self.slashed[validator]) return;
        if (self.latest[validator]) |latest| if (vote.slot <= latest.slot) return;
        self.latest[validator] = vote;
    }

    fn apply(self: *Record, event: *const Event, buffer: *std.ArrayList(u32)) !void {
        switch (event.*) {
            .tick => |time_ms| {
                const previous_epoch = self.currentSlot() / SPE;
                self.time_ms = time_ms;
                if (self.currentSlot() / SPE > previous_epoch) {
                    raise(&self.justified, self.unrealized_justified);
                    raise(&self.finalized, self.unrealized_finalized);
                }
                for (&self.queued, 0..) |*queued, v| {
                    const vote = queued.* orelse continue;
                    if (vote.slot >= self.currentSlot()) continue;
                    self.applyVote(v, vote);
                    queued.* = null;
                }
            },
            .block => |*b| {
                if (b.refused) return;
                const s = &b.summary;
                const parent: Node = .{ .block = b.parent, .payload_status = b.on };
                const parent_payload = self.nodePayload(parent);
                const payload: u32 = for (self.payloads.items, 0..) |*known, i| {
                    if (std.mem.eql(u8, &known.hash, &s.payload_block_hash)) break @intCast(i);
                } else new: {
                    try self.payloads.append(self.allocator, .{ .hash = s.payload_block_hash, .parent = parent_payload });
                    break :new @intCast(self.payloads.items.len - 1);
                };
                try self.blocks.append(self.allocator, .{
                    .root = s.root,
                    .parent = parent,
                    .slot = s.slot,
                    .payload = payload,
                    .parent_payload = parent_payload,
                    .justified = s.justified_checkpoint,
                    .finalized = s.finalized_checkpoint,
                    .unrealized_justified = s.unrealized_justified_checkpoint,
                    .unrealized_finalized = s.unrealized_finalized_checkpoint,
                });
                raise(&self.justified, s.justified_checkpoint);
                raise(&self.finalized, s.finalized_checkpoint);
                raise(&self.unrealized_justified, s.unrealized_justified_checkpoint);
                raise(&self.unrealized_finalized, s.unrealized_finalized_checkpoint);
                if (s.slot / SPE < self.currentSlot() / SPE) {
                    raise(&self.justified, s.unrealized_justified_checkpoint);
                    raise(&self.finalized, s.unrealized_finalized_checkpoint);
                }
            },
            .envelope => |*e| {
                if (e.refused) return;
                const b = &self.blocks.items[e.block];
                b.delivered = true;
                if (e.status == .valid) self.markValid(b.payload);
            },
            .attestation => |*a| {
                const vote: Vote = .{ .slot = a.data.slot, .block = a.block, .full = a.data.index == 1 };
                for (a.validators[0..a.count]) |v| {
                    if (vote.slot < self.currentSlot()) {
                        self.applyVote(@intCast(v), vote);
                    } else {
                        // Lodestar, departs from spec `validate_on_attestation`, which rejects the
                        // vote: the store queues it until its slot ends. It keeps one vote per
                        // validator, the first of the latest slot.
                        const queued = &self.queued[@intCast(v)];
                        if (queued.* == null or vote.slot > queued.*.?.slot) queued.* = vote;
                    }
                }
            },
            .slashing => |*s| self.slashed[@intCast(s.validator)] = true,
            .ptc => |*p| {
                if (p.slot != p.block_slot) return;
                const votes = &self.blocks.items[self.find(p.root).?].ptc_votes;
                @memset(votes[p.first..][0..p.count], .{ .voted = true, .payload_present = p.present, .blob_data_available = p.available });
            },
            .valid => |*v| if (!v.contradiction) if (v.payload) |payload| self.markValid(payload),
            .invalid => |*v| {
                const covered = try self.invalidated(v, buffer);
                for (covered.payloads) |payload| self.payloads.items[payload].verdict = .invalid;
            },
            .prune => {
                for (self.blocks.items, 0..) |*b, i| {
                    if (!self.descendsFromRoot(@intCast(i), self.finalized.root)) b.pruned = true;
                }
                // Lodestar, no spec text: the store forgets the verdict on a payload that only
                // dropped blocks delivered.
                for (self.payloads.items, 0..) |*payload, i| {
                    const index: u32 = @intCast(i);
                    if (!self.isHeld(index) and !self.inCheckpointChain(index, self.finalized.root)) payload.verdict = .syncing;
                }
            },
        }
    }
};

fn pendingNode(index: u32) Node {
    return .{ .block = index, .payload_status = .pending };
}

/// Draws events the store must accept, or refuse with a known error, from the record alone.
const Generator = struct {
    record: *const Record,
    random: std.Random,
    candidates: *std.ArrayList(u32),

    fn oneIn(self: *const Generator, n: u32) bool {
        return self.random.uintLessThan(u32, n) == 0;
    }

    fn randomRoot(self: *const Generator) Root {
        var root: Root = undefined;
        self.random.bytes(&root);
        return root;
    }

    const Filter = enum { any, live, undelivered, delivered, parent_of_valid, parent_of_refused };

    /// A random block in the store that passes `filter`, half the time the newest one, so that
    /// chains grow long.
    fn pick(self: *const Generator, filter: Filter) !?u32 {
        const r = self.record;
        self.candidates.clearRetainingCapacity();
        for (r.blocks.items, 0..) |*b, i| {
            if (b.pruned) continue;
            const index: u32 = @intCast(i);
            const live = r.nodeStatus(pendingNode(index)) != .invalid;
            const passes = switch (filter) {
                .any => true,
                .live => live,
                .undelivered => live and !b.delivered,
                .delivered => b.delivered,
                .parent_of_valid => live and self.canHaveChild(index),
                .parent_of_refused => (!live or (b.delivered and r.nodeStatus(.{ .block = index, .payload_status = .full }) == .invalid)) and self.canHaveChild(index),
            };
            if (passes) try self.candidates.append(r.allocator, index);
        }
        if (self.candidates.items.len == 0) return null;
        if (self.random.boolean()) return self.candidates.getLast();
        return self.candidates.items[self.random.uintLessThan(usize, self.candidates.items.len)];
    }

    /// The `on_block` slot and finalized checks for a child in the current slot.
    fn canHaveChild(self: *const Generator, index: u32) bool {
        const r = self.record;
        const finalized_slot = r.finalized.epoch * SPE;
        if (r.block(index).slot >= r.currentSlot() or finalized_slot >= r.currentSlot()) return false;
        const checkpoint_block = r.blockAtSlot(index, finalized_slot) orelse return false;
        return std.mem.eql(u8, &r.block(checkpoint_block).root, &r.finalized.root);
    }

    fn next(self: *const Generator) !?Event {
        const roll = self.random.uintLessThan(u32, 100);
        if (roll < 12) return self.tick(self.random.uintAtMost(u64, slot_ms * 3 / 2));
        if (roll < 15) return self.tick(self.random.intRangeAtMost(u64, 4, 40) * slot_ms);
        if (roll < 36) return self.newBlock(self.oneIn(10));
        if (roll < 54) return self.envelope();
        if (roll < 75) return self.attestation();
        if (roll < 77) return self.slashing();
        if (roll < 83) return self.ptcVotes();
        if (roll < 85) return self.payloadValid();
        if (roll < 92) return self.payloadInvalid();
        return self.prune();
    }

    fn tick(self: *const Generator, advance_ms: u64) Event {
        return .{ .tick = self.record.time_ms + advance_ms };
    }

    fn newBlock(self: *const Generator, refused: bool) !?Event {
        const r = self.record;
        const parent = try self.pick(if (refused) .parent_of_refused else .parent_of_valid) orelse return null;
        const p = r.block(parent);
        const current = r.currentSlot();
        const slot = self.random.intRangeAtMost(u64, @max(p.slot + 1, current - 3, r.finalized.epoch * SPE + 1), current);
        const full: Node = .{ .block = parent, .payload_status = .full };
        const full_allowed = p.delivered and (r.nodeStatus(full) == .invalid) == refused;
        const empty_allowed = (r.nodeStatus(pendingNode(parent)) == .invalid) == refused;
        const on: fc.PayloadStatus = if (full_allowed and (!empty_allowed or !self.oneIn(4))) .full else .empty;
        const node: Node = .{ .block = parent, .payload_status = on };

        var hash = self.randomRoot();
        if (self.oneIn(4)) for (r.blocks.items) |*sibling| {
            const sibling_parent = sibling.parent orelse continue;
            if (sibling_parent.eql(node)) hash = r.payloads.items[sibling.payload].hash;
        };
        const root = self.randomRoot();

        // An epoch transition realizes the parent's pulled-up checkpoints.
        const epoch = slot / SPE;
        const crossed = epoch > p.slot / SPE;
        var unrealized_justified = p.unrealized_justified;
        var unrealized_finalized = p.unrealized_finalized;
        // Justification only advances on a chain that holds the latest unrealized justified
        // checkpoint. A chain that does not may justify another root of the same epoch.
        if (!refused and self.oneIn(3)) {
            const latest = r.unrealized_justified;
            const target = if (slot > epoch * SPE and self.random.boolean()) epoch else epoch - 1;
            if (self.holdsCheckpoint(parent, slot, root, latest)) {
                if (target > latest.epoch) {
                    unrealized_finalized = if (target == latest.epoch + 1) latest else r.unrealized_finalized;
                    unrealized_justified = .{ .epoch = target, .root = self.checkpointRoot(parent, slot, root, target).? };
                }
            } else if (target >= latest.epoch and unrealized_justified.epoch < latest.epoch and self.holdsCheckpoint(parent, slot, root, r.unrealized_finalized)) {
                unrealized_justified = .{ .epoch = latest.epoch, .root = self.checkpointRoot(parent, slot, root, latest.epoch).? };
            }
        }
        return .{ .block = .{
            .parent = parent,
            .on = on,
            .refused = refused,
            .summary = .{
                .root = root,
                .parent_root = p.root,
                .slot = slot,
                .proposer_index = self.random.uintLessThan(u64, 3),
                .state_root = root,
                .fork = config.forkSeq(slot),
                .justified_checkpoint = if (crossed) p.unrealized_justified else p.justified,
                .finalized_checkpoint = if (crossed) p.unrealized_finalized else p.finalized,
                .unrealized_justified_checkpoint = unrealized_justified,
                .unrealized_finalized_checkpoint = unrealized_finalized,
                .payload_block_hash = hash,
                .bid_parent_block_hash = r.payloads.items[r.nodePayload(node)].hash,
                .execution_status = .syncing,
            },
        } };
    }

    /// The checkpoint root at `epoch` in the chain of a new block with `root` at `slot`.
    fn checkpointRoot(self: *const Generator, parent: u32, slot: u64, root: Root, epoch: u64) ?Root {
        if (slot <= epoch * SPE) return root;
        const index = self.record.blockAtSlot(parent, epoch * SPE) orelse return null;
        return self.record.block(index).root;
    }

    fn holdsCheckpoint(self: *const Generator, parent: u32, slot: u64, root: Root, checkpoint: Checkpoint) bool {
        const on_chain = self.checkpointRoot(parent, slot, root, checkpoint.epoch) orelse return false;
        return std.mem.eql(u8, &on_chain, &checkpoint.root);
    }

    fn envelope(self: *const Generator) !?Event {
        const r = self.record;
        const below_invalid = self.oneIn(10);
        const index = try self.pick(if (below_invalid) .any else .undelivered) orelse return null;
        const b = r.block(index);
        if (b.delivered) return null;
        const refused = r.payloadStatus(b.payload) == .invalid;
        return .{ .envelope = .{
            .block = index,
            .root = b.root,
            .status = if (self.oneIn(if (refused) 2 else 10)) .valid else .syncing,
            .refused = refused,
        } };
    }

    fn attestation(self: *const Generator) !?Event {
        const r = self.record;
        const index = try self.pick(.live) orelse return null;
        const b = r.block(index);
        const current = r.currentSlot();
        const latest = if (self.oneIn(4) and (current + 1) % SPE != 0) current + 1 else current;
        const slot = self.random.intRangeAtMost(u64, @max(b.slot, latest - 4), latest);
        const epoch = slot / SPE;
        if (epoch + 1 < current / SPE) return null;
        const target = r.blockAtSlot(index, epoch * SPE) orelse return null;
        if (r.block(target).pruned) return null;
        // Half the attestations come from a few validators, so that votes for one slot repeat.
        const pool: u64 = if (self.random.boolean()) 6 else validator_count;
        var event: Event.Attestation = .{
            .data = .{
                .slot = slot,
                .index = if (slot > b.slot and b.delivered and self.random.boolean()) 1 else 0,
                .beacon_block_root = b.root,
                .source = .{ .epoch = 0, .root = no_root },
                .target = .{ .epoch = epoch, .root = r.block(target).root },
            },
            .block = index,
            .validators = undefined,
            .count = self.random.intRangeAtMost(usize, 1, 3),
        };
        const first = self.random.uintLessThan(u64, pool);
        for (event.validators[0..event.count], 0..) |*v, i| v.* = (first + i * 5) % pool;
        std.mem.sort(u64, event.validators[0..event.count], {}, std.sort.asc(u64));
        return .{ .attestation = event };
    }

    fn slashing(self: *const Generator) Event {
        return .{ .slashing = .{
            .validator = self.random.uintLessThan(u64, validator_count),
            .roots = .{ self.randomRoot(), self.randomRoot(), self.randomRoot() },
            .slot = self.record.currentSlot() - 1,
        } };
    }

    fn ptcVotes(self: *const Generator) !?Event {
        const r = self.record;
        var index = try self.pick(.any) orelse return null;
        // A block carries the payload attestations for its parent.
        if (self.random.boolean()) if (r.block(index).parent) |parent| if (!r.block(parent.block).pruned) {
            index = parent.block;
        };
        const b = r.block(index);
        // Half the events start at the first position, so that majorities are common.
        const first = if (self.random.boolean()) 0 else self.random.uintLessThan(u16, preset.PTC_SIZE);
        return .{ .ptc = .{
            .root = b.root,
            .slot = if (self.oneIn(8)) b.slot + 1 else b.slot,
            .block_slot = b.slot,
            .first = first,
            .count = self.random.intRangeAtMost(u16, 1, preset.PTC_SIZE - first),
            .present = !self.oneIn(4),
            .available = !self.oneIn(4),
        } };
    }

    fn payloadValid(self: *const Generator) !?Event {
        const r = self.record;
        if (self.oneIn(12)) return .{ .valid = .{ .hash = self.randomRoot(), .payload = null, .contradiction = false, .changes = false } };
        const base = r.block(r.find(r.finalized.root).?).parent_payload;
        const payload = if (self.oneIn(8) and !r.isHeld(base)) base else r.block(try self.pick(.delivered) orelse return null).payload;
        return .{ .valid = .{
            .hash = r.payloads.items[payload].hash,
            .payload = payload,
            .contradiction = r.payloadStatus(payload) == .invalid,
            .changes = r.payloadStatus(payload) == .syncing,
        } };
    }

    fn payloadInvalid(self: *const Generator) !?Event {
        const r = self.record;
        const full = !self.oneIn(4);
        const index = try self.pick(if (full) .delivered else .any) orelse return null;
        const start: Node = .{ .block = index, .payload_status = if (full) .full else .empty };
        const first = r.nodePayload(start);
        var latest_valid: u32 = first;
        for (0..self.random.uintLessThan(usize, 6)) |_| latest_valid = r.payloads.items[latest_valid].parent orelse break;
        const latest_valid_hash: ?Root = if (self.oneIn(8)) null else if (self.oneIn(8)) self.randomRoot() else r.payloads.items[latest_valid].hash;
        var event: Event.Invalid = .{
            .start = start,
            .root = r.block(index).root,
            .hash = r.payloads.items[first].hash,
            .latest_valid_hash = latest_valid_hash,
            .judged = if (self.oneIn(3)) .child_payload else .from_block,
        };
        // An invalid unrealized justified chain ends the history at the next epoch, so most seeds
        // must not have one.
        const covered = try r.invalidated(&event, self.candidates);
        for (covered.payloads) |payload| {
            if (r.payloadStatus(payload) == .syncing) event.changes = true;
            if (r.inCheckpointChain(payload, r.unrealized_justified.root) and !self.oneIn(10)) return null;
        }
        return .{ .invalid = event };
    }

    fn prune(self: *const Generator) Event {
        const r = self.record;
        var dropped: usize = 0;
        for (r.blocks.items, 0..) |*b, i| {
            if (!b.pruned and !r.descendsFromRoot(@intCast(i), r.finalized.root)) dropped += 1;
        }
        return .{ .prune = dropped };
    }
};

const History = struct {
    anchor: fc.store.BlockSummary,
    start_slot: u64,
    events: []const Event,
    /// Events before the justified checkpoint became invalid, all of them if it never did.
    live_count: usize,

    /// Once the justified chain is invalid, `getHead` has no answer for good. The history then ends
    /// with a block on an invalid parent.
    fn generate(arena: Allocator, seed: u64) !History {
        var prng: std.Random.DefaultPrng = .init(seed);
        const random = prng.random();
        var roots: [3]Root = undefined;
        for (&roots) |*root| random.bytes(root);
        const checkpoint: Checkpoint = .{ .epoch = anchor_slot / SPE, .root = roots[0] };
        const anchor: fc.store.BlockSummary = .{
            .root = roots[0],
            .parent_root = no_root,
            .slot = anchor_slot,
            .proposer_index = 0,
            .state_root = roots[0],
            .fork = config.forkSeq(anchor_slot),
            .justified_checkpoint = checkpoint,
            .finalized_checkpoint = checkpoint,
            .unrealized_justified_checkpoint = checkpoint,
            .unrealized_finalized_checkpoint = checkpoint,
            .payload_block_hash = roots[1],
            .bid_parent_block_hash = roots[2],
            .execution_status = .syncing,
        };
        const start_slot: u64 = if (random.uintLessThan(u32, 8) == 0) anchor_slot else usual_start_slot;
        var record: Record = try .init(arena, &anchor, start_slot);
        var candidates: std.ArrayList(u32) = .empty;
        const generator: Generator = .{ .record = &record, .random = random, .candidates = &candidates };
        var events: std.ArrayList(Event) = .empty;
        for (0..events_per_seed) |_| {
            const event = try generator.next() orelse continue;
            try events.append(arena, event);
            try record.apply(&event, &candidates);
            if (!record.justifiedInvalid()) continue;
            const live_count = events.items.len - 1;
            if (try generator.newBlock(true)) |refused| try events.append(arena, refused);
            return .{ .anchor = anchor, .start_slot = start_slot, .events = events.items, .live_count = live_count };
        }
        return .{ .anchor = anchor, .start_slot = start_slot, .events = events.items, .live_count = events.items.len };
    }

    fn initStore(self: *const History, allocator: Allocator) !Store {
        var store: Store = try .initFromSummary(allocator, &config, 0, self.anchor, anchor_slot, .{ .ctx = undefined, .vtable = &Provider.vtable });
        errdefer store.deinit();
        try store.onTick(self.start_slot * slot_ms);
        return store;
    }

    fn printUntil(self: *const History, last: usize) void {
        std.debug.print("anchor {x} payload {x} base payload {x}, starts at slot +{d}\n", .{ self.anchor.root[0..2], self.anchor.payload_block_hash[0..2], self.anchor.bid_parent_block_hash[0..2], self.start_slot - anchor_slot });
        for (self.events[0 .. last + 1], 0..) |*event, i| {
            std.debug.print("  [{d}] ", .{i});
            event.print();
        }
    }
};

/// Everything a caller can read from the store.
const Observables = struct {
    time_ms: u64,
    head: Node,
    head_root: Root,
    checkpoints: [4]Checkpoint,
    proposer_boost_root: Root,
    queued_votes: usize,
    latest_messages: [validator_count]?LatestMessage,
    nodes: []const BlockNodes,
    viable_heads: []const fc.ViableHead,

    const LatestMessage = struct { slot: u64, root: Root, payload_present: bool };
    const BlockNodes = struct { root: Root, weights: [3]u64, statuses: [3]ExecutionStatus };

    fn read(store: *Store, arena: Allocator) !Observables {
        const head = try store.getHead();
        const nodes = try arena.alloc(BlockNodes, store.blockCount());
        for (nodes, 0..) |*out, i| {
            const index: u32 = @intCast(i);
            out.root = store.blockRoot(index);
            for (statuses, &out.weights, &out.statuses) |status, *weight, *execution_status| {
                const node: Node = .{ .block = index, .payload_status = status };
                weight.* = try store.getWeight(node);
                execution_status.* = try store.executionStatus(node);
            }
        }
        var latest_messages: [validator_count]?LatestMessage = @splat(null);
        for (&latest_messages, 0..) |*out, v| {
            if (store.latestMessage(v)) |message| out.* = readMessage(store, message);
        }
        return .{
            .time_ms = store.time_ms,
            .head = head,
            .head_root = store.blockRoot(head.block),
            .checkpoints = .{ store.justified_checkpoint, store.finalized_checkpoint, store.unrealized_justified_checkpoint, store.unrealized_finalized_checkpoint },
            .proposer_boost_root = store.proposer_boost_root,
            .queued_votes = store.queuedVoteCount(),
            .latest_messages = latest_messages,
            .nodes = nodes,
            .viable_heads = try store.viableHeads(arena),
        };
    }

    fn readMessage(store: *const Store, message: fc.store.LatestMessage) LatestMessage {
        const root = if (message.block == fc.store.NO_BLOCK) no_root else store.blockRoot(message.block);
        return .{ .slot = message.slot, .root = root, .payload_present = message.payload_present };
    }
};

/// `Observables` and the state that only later events read.
const Snapshot = struct {
    observables: Observables,
    queued_votes: [validator_count]?Observables.LatestMessage,
    equivocating: [validator_count]bool,
    proposer_score: u64,
    root_base_status: ExecutionStatus,
    blocks: []const fc.store.Block,
    payloads: []const PayloadRow,
    ptc_votes: []const fc.store.PtcVotes,

    const PayloadRow = struct { payload: fc.store.Payload, found_at: ?u32 };

    fn read(store: *Store, arena: Allocator) !Snapshot {
        const observables: Observables = try .read(store, arena);
        var queued_votes: [validator_count]?Observables.LatestMessage = @splat(null);
        for (store.queued_votes.items, 0..) |id, v| {
            const message = store.distinct_votes.messages.items[id];
            if (!message.isNone()) queued_votes[v] = Observables.readMessage(store, message);
        }
        var equivocating: [validator_count]bool = undefined;
        for (&equivocating, 0..) |*out, v| out.* = store.isEquivocating(v);
        const blocks = try arena.alloc(fc.store.Block, store.blocks.len);
        for (blocks, 0..) |*out, i| out.* = store.blocks.get(i);
        const payloads = try arena.alloc(PayloadRow, store.payloads.len);
        for (payloads, 0..) |*out, i| {
            const payload = store.payloads.get(i);
            out.* = .{ .payload = payload, .found_at = store.payload_by_hash.get(payload.hash) };
        }
        return .{
            .observables = observables,
            .queued_votes = queued_votes,
            .equivocating = equivocating,
            .proposer_score = store.proposerScore(),
            .root_base_status = store.root_base_status,
            .blocks = blocks,
            .payloads = payloads,
            .ptc_votes = try arena.dupe(fc.store.PtcVotes, store.ptc_votes.items),
        };
    }

    /// Ticks to the next epoch start, which applies queued votes and installs the balances a block
    /// import loaded, and reads the store there. Null when the justified chain is invalid.
    fn readNextEpoch(store: *Store, arena: Allocator) !?Snapshot {
        try store.onTick((store.currentSlot() / SPE + 1) * SPE * slot_ms);
        return read(store, arena) catch |err| if (err == error.InvalidJustifiedPayload) null else err;
    }

    fn expectEqual(expected: *const Snapshot, actual: *const Snapshot) !void {
        try std.testing.expectEqualSlices(u8, std.mem.sliceAsBytes(expected.ptc_votes), std.mem.sliceAsBytes(actual.ptc_votes));
        var rest = actual.*;
        rest.ptc_votes = expected.ptc_votes;
        try std.testing.expectEqualDeep(expected.*, rest);
    }
};

/// How often the seeds reached the cases that need an unlikely history. The test fails if one stays
/// at zero, so a change to `Generator` cannot lose a case unnoticed.
const Reached = struct {
    vote_before_slot_end: usize = 0,
    ptc_vote_for_other_slot: usize = 0,
    syncing_envelope_on_invalid: usize = 0,
    several_payloads_invalidated: usize = 0,
    invalid_again_with_older_hash: usize = 0,
    invalid_down_to_justified: usize = 0,
    invalid_justified_chain: usize = 0,
    boosted_block_invalid: usize = 0,
    boost_refused_other_dependent_root: usize = 0,
    boost_refused_unknown_dependent_root: usize = 0,
    empty_child_boosted: usize = 0,
    empty_child_boosted_after_split_ptc: usize = 0,
    other_checkpoint_of_same_epoch: usize = 0,
    prune_drops_blocks: usize = 0,

    /// `record` holds everything before `event`.
    fn count(self: *Reached, record: *const Record, event: *const Event, buffer: *std.ArrayList(u32)) !void {
        switch (event.*) {
            .attestation => |*a| if (a.data.slot >= record.currentSlot()) {
                self.vote_before_slot_end += 1;
            },
            .ptc => |*p| if (p.slot != p.block_slot) {
                self.ptc_vote_for_other_slot += 1;
            },
            .envelope => |*e| if (e.status == .syncing and record.payloadStatus(record.block(e.block).parent_payload) == .invalid) {
                self.syncing_envelope_on_invalid += 1;
            },
            .invalid => |*v| if (v.changes) {
                const covered = try record.invalidated(v, buffer);
                if (record.nodeStatus(v.start) == .invalid) self.invalid_again_with_older_hash += 1;
                if (covered.payloads.len < 2) return;
                self.several_payloads_invalidated += 1;
                if (covered.meets_justified and v.judged == .from_block) self.invalid_down_to_justified += 1;
            },
            .block => |*b| {
                const offered = b.summary.unrealized_justified_checkpoint;
                const latest = record.unrealized_justified;
                if (offered.epoch == latest.epoch and !std.mem.eql(u8, &offered.root, &latest.root)) self.other_checkpoint_of_same_epoch += 1;
            },
            .prune => |dropped| if (dropped > 0) {
                self.prune_drops_blocks += 1;
            },
            else => {},
        }
    }
};

const Rules = struct {
    store: *Store,
    record: *const Record,
    arena: Allocator,
    reached: *Reached,

    fn check(self: *const Rules, seen: *const Observables) !void {
        try self.checkCheckpoints();
        try self.checkBlocks(seen);
        try self.checkExecutionStatus(seen);
        try self.checkPtcVotes();
        try self.checkPayloadDecisions();
        try self.checkWeights(seen);
        try self.checkHead(seen);
    }

    fn nodeRoot(self: *const Rules, node: Node) []const u8 {
        return self.record.block(node.block).root[0..2];
    }

    /// Spec `update_checkpoints`, `update_unrealized_checkpoints`, `compute_pulled_up_tip` and
    /// `on_tick_per_slot`: each checkpoint is the first of the highest epoch offered so far.
    fn checkCheckpoints(self: *const Rules) !void {
        const pairs = .{
            .{ "justified", self.store.justified_checkpoint, self.record.justified },
            .{ "finalized", self.store.finalized_checkpoint, self.record.finalized },
            .{ "unrealized justified", self.store.unrealized_justified_checkpoint, self.record.unrealized_justified },
            .{ "unrealized finalized", self.store.unrealized_finalized_checkpoint, self.record.unrealized_finalized },
        };
        inline for (pairs) |pair| {
            const name, const actual, const expected = pair;
            if (!fc.store.checkpointEql(actual, expected)) return broken("{s} checkpoint is {d}/{x}, highest offered is {d}/{x}", .{ name, actual.epoch, actual.root[0..2], expected.epoch, expected.root[0..2] });
        }
    }

    /// Spec `on_block`: every accepted block is in the store. Lodestar, no spec text: a prune drops
    /// the blocks that do not descend from the finalized block.
    fn checkBlocks(self: *const Rules, seen: *const Observables) !void {
        var kept: usize = 0;
        for (self.record.blocks.items) |*b| {
            if (self.store.hasBlock(b.root) == b.pruned) return broken("block {x} {s}", .{ b.root[0..2], if (b.pruned) "survived prune" else "is missing" });
            if (!b.pruned) kept += 1;
        }
        if (seen.nodes.len != kept) return broken("{d} blocks in the store, {d} were imported and kept", .{ seen.nodes.len, kept });
    }

    /// Spec optimistic sync, "How to optimistically import payloads": a `VALID` payload makes every
    /// payload below it valid, and an invalid one makes every payload above it invalid.
    fn checkExecutionStatus(self: *const Rules, seen: *const Observables) !void {
        for (self.record.blocks.items, 0..) |*b, i| {
            if (b.pruned) continue;
            const nodes = seen.nodes[self.store.blockIndex(b.root).?];
            for (statuses, nodes.statuses) |status, actual| {
                if (status == .full and !b.delivered) continue;
                const node: Node = .{ .block = @intCast(i), .payload_status = status };
                const expected = self.record.nodeStatus(node);
                if (actual != expected) return broken("status of {x} {t} is {t}, worst verdict in its payload chain is {t}", .{ b.root[0..2], status, actual, expected });
            }
        }
    }

    /// Spec `on_payload_attestation_message` and `on_block`: a new block has no votes, and a vote
    /// changes only the voter's positions of the block of its slot.
    fn checkPtcVotes(self: *const Rules) !void {
        for (self.record.blocks.items) |*b| {
            if (b.pruned) continue;
            const actual = &self.store.ptc_votes.items[self.store.blockIndex(b.root).?];
            if (std.mem.eql(u8, std.mem.asBytes(actual), std.mem.asBytes(&b.ptc_votes))) continue;
            for (actual, b.ptc_votes, 0..) |vote, expected, i| {
                if (vote != expected) return broken("ptc vote {d} of {x} is {any}, expected {any}", .{ i, b.root[0..2], vote, expected });
            }
        }
    }

    /// Spec `payload_timeliness` and `payload_data_availability` for a delivered payload.
    fn ptcMajority(b: *const Record.Block, comptime field: []const u8, value: bool) bool {
        var matching: usize = 0;
        for (b.ptc_votes) |vote| {
            if (vote.voted and @field(vote, field) == value) matching += 1;
        }
        return matching > preset.PTC_SIZE / 2;
    }

    /// Spec `should_extend_payload` and `should_build_on_full`, the latter for a proposal in this
    /// slot and in the next one.
    fn checkPayloadDecisions(self: *const Rules) !void {
        const r = self.record;
        const current = r.currentSlot();
        const boosted: ?u32 = if (std.mem.eql(u8, &self.store.proposer_boost_root, &no_root)) null else r.find(self.store.proposer_boost_root).?;
        for (r.blocks.items, 0..) |*b, i| {
            if (b.pruned) continue;
            const pending = pendingNode(@intCast(i));
            const index = self.storeNode(pending).block;
            if (b.slot + 1 == current) {
                const empty_child_boosted = if (boosted) |child| r.block(child).parent.?.eql(.{ .block = pending.block, .payload_status = .empty }) else false;
                const timely = ptcMajority(b, "payload_present", true);
                const available = ptcMajority(b, "blob_data_available", true);
                if (empty_child_boosted and b.delivered) {
                    self.reached.empty_child_boosted += 1;
                    if (timely != available) self.reached.empty_child_boosted_after_split_ptc += 1;
                }
                const expected = b.delivered and ((timely and available) or !empty_child_boosted);
                if (try self.store.shouldExtendPayload(index) != expected) return broken("shouldExtendPayload({x}) is not {}", .{ b.root[0..2], expected });
            }
            for ([_]u64{ current, current + 1 }) |slot| for ([_]fc.PayloadStatus{ .empty, .full }) |status| {
                if (status == .full and !b.delivered) continue;
                const voted_against = b.slot + 1 == slot and (ptcMajority(b, "payload_present", false) or ptcMajority(b, "blob_data_available", false));
                const expected = status == .full and !voted_against;
                if (self.store.shouldBuildOnFull(.{ .block = index, .payload_status = status }, slot) != expected) return broken("shouldBuildOnFull({x} {t}, +{d}) is not {}", .{ b.root[0..2], status, slot - anchor_slot, expected });
            };
        }
    }

    /// Spec `get_attestation_score`, `get_supported_node` and `get_weight`: a vote counts for the
    /// node it supports and every ancestor of it. The rest must be the proposer score, on every node
    /// the boosted block descends from or on none. Spec optimistic sync, "How to optimistically
    /// import payloads": neither a vote nor the boost counts through an invalid node.
    fn checkWeights(self: *const Rules, seen: *const Observables) !void {
        const r = self.record;
        const votes = try self.arena.alloc([3]u64, r.blocks.items.len);
        @memset(votes, @splat(0));
        var total: u64 = 0;
        for (0..validator_count) |v| {
            const balance = @as(u64, justifiedIncrements(r.justified, v)) * unit;
            total += balance;
            if (r.slashed[v]) continue;
            const vote = r.latest[v] orelse continue;
            const supported: Node = .{
                .block = vote.block,
                .payload_status = if (r.block(vote.block).slot == vote.slot) .pending else if (vote.full) .full else .empty,
            };
            if (r.nodeStatus(supported) == .invalid) continue;
            var node: ?Node = supported;
            while (node) |n| : (node = r.parentNode(n)) votes[n.block][@backingInt(n.payload_status)] += balance;
        }
        const proposer_score = self.store.proposerScore();
        const expected_score = total / SPE * config.chain.PROPOSER_SCORE_BOOST / 100;
        if (proposer_score != expected_score) return broken("proposer score is {d}, expected {d}", .{ proposer_score, expected_score });

        var boosted: ?u32 = if (std.mem.eql(u8, &self.store.proposer_boost_root, &no_root)) null else r.find(self.store.proposer_boost_root).?;
        if (boosted) |index| if (r.nodeStatus(pendingNode(index)) == .invalid) {
            self.reached.boosted_block_invalid += 1;
            boosted = null;
        };
        var boost_applied: ?bool = null;
        for (r.blocks.items, 0..) |*b, i| {
            if (b.pruned) continue;
            const nodes = seen.nodes[self.store.blockIndex(b.root).?];
            for (statuses, nodes.weights, votes[i]) |status, actual, expected| {
                const node: Node = .{ .block = @intCast(i), .payload_status = status };
                if (status == .full and !b.delivered) continue;
                if (r.nodeStatus(node) == .invalid) continue;
                if (status != .pending and b.slot + 1 == r.currentSlot()) {
                    if (actual != 0) return broken("previous slot payload decision {x} {t} has weight {d}", .{ b.root[0..2], status, actual });
                    continue;
                }
                const on_boost_path = if (boosted) |index| r.descends(pendingNode(index), node) else false;
                const applied = actual != expected;
                if (applied and (actual != expected + proposer_score or !on_boost_path)) return broken("weight of {x} {t} is {d}, votes add up to {d}, proposer score is {d}, {s} the boost path", .{ b.root[0..2], status, actual, expected, proposer_score, if (on_boost_path) "on" else "off" });
                if (!on_boost_path) continue;
                if (boost_applied) |first| if (first != applied) return broken("the boost applies to part of the path from {x} to the root, not at {x} {t}", .{ r.block(boosted.?).root[0..2], b.root[0..2], status });
                boost_applied = applied;
            }
        }
    }

    /// Spec `filter_node_tree` for a leaf. The store never holds a genesis checkpoint here, so the
    /// exceptions for one are left out.
    fn leafViable(self: *const Rules, index: u32) bool {
        const r = self.record;
        const b = r.block(index);
        const current_epoch = r.currentSlot() / SPE;
        const voting_source = if (current_epoch > b.slot / SPE) b.unrealized_justified else b.justified;
        if (voting_source.epoch != r.justified.epoch and voting_source.epoch + 2 < current_epoch) return false;
        const checkpoint_block = r.blockAtSlot(index, r.finalized.epoch * SPE) orelse return false;
        return std.mem.eql(u8, &r.block(checkpoint_block).root, &r.finalized.root);
    }

    /// Spec `get_head`: the head is a leaf of the filtered node tree below the justified block, or
    /// the justified block's `empty` node when nothing is viable. Spec Bellatrix optimistic sync,
    /// "Fork Choice": invalid nodes are not in the tree. Which leaf wins is not checked.
    fn checkHead(self: *const Rules, seen: *const Observables) !void {
        const r = self.record;
        const head: Node = .{ .block = r.find(seen.head_root).?, .payload_status = seen.head.payload_status };
        const justified = r.find(r.justified.root).?;

        const has_child = try self.arena.alloc([3]bool, r.blocks.items.len);
        @memset(has_child, @splat(false));
        for (r.blocks.items, 0..) |*b, i| {
            if (b.pruned or r.nodeStatus(pendingNode(@intCast(i))) == .invalid) continue;
            if (b.parent) |parent| has_child[parent.block][@backingInt(parent.payload_status)] = true;
        }
        var leaves: usize = 0;
        var head_is_leaf = false;
        for (r.blocks.items, 0..) |*b, i| {
            if (b.pruned or !r.descends(pendingNode(@intCast(i)), pendingNode(justified))) continue;
            for ([_]fc.PayloadStatus{ .empty, .full }) |status| {
                const node: Node = .{ .block = @intCast(i), .payload_status = status };
                if (status == .full and !b.delivered) continue;
                const is_leaf = r.nodeStatus(node) != .invalid and !has_child[i][@backingInt(status)] and self.leafViable(node.block);
                const listed = for (seen.viable_heads) |*viable| {
                    if (std.mem.eql(u8, &viable.root, &b.root) and viable.payload_status == status) break true;
                } else false;
                if (listed != is_leaf) return broken("{x} {t} is {s} viable leaf, viableHeads {s} it", .{ b.root[0..2], status, if (is_leaf) "a" else "not a", if (listed) "lists" else "omits" });
                if (!is_leaf) continue;
                leaves += 1;
                if (node.eql(head)) head_is_leaf = true;
            }
        }
        if (leaves > 0) {
            if (!head_is_leaf) return broken("head {x} {t} is not a viable leaf", .{ self.nodeRoot(head), head.payload_status });
            if (seen.viable_heads.len != leaves) return broken("{d} viable heads, expected {d}", .{ seen.viable_heads.len, leaves });
            return;
        }
        if (!head.eql(.{ .block = justified, .payload_status = .empty })) return broken("head {x} {t} is not justified {x} empty, but nothing is viable", .{ self.nodeRoot(head), head.payload_status, r.justified.root[0..2] });
        // Lodestar, no spec text: `viableHeads` then lists the justified node.
        const only = seen.viable_heads[0];
        if (seen.viable_heads.len != 1 or only.payload_status != .pending or !std.mem.eql(u8, &only.root, &r.justified.root)) return broken("viableHeads does not fall back to justified {x}", .{r.justified.root[0..2]});
    }

    /// Spec `update_proposer_boost_root`, `record_block_timeliness` and `on_tick_per_slot`: the
    /// boost goes to the first block that arrives in its own slot before the attestation deadline
    /// and has the shuffling dependent root of the head. It ends with the slot.
    ///
    /// Lodestar, no spec text: a dependent block older than the store withholds the boost. The spec
    /// lookup fails there.
    ///
    /// `head_block` is the store's head before the event. `checkHead` checked it.
    fn checkBoostRoot(self: *const Rules, event: *const Event, new_slot: bool, head_block: u32, before: Root) !void {
        const r = self.record;
        const expected = switch (event.*) {
            .tick => if (new_slot) no_root else before,
            .block => |*b| boost: {
                if (b.refused or !std.mem.eql(u8, &before, &no_root)) break :boost before;
                const deadline_ms = config.chain.ATTESTATION_DUE_BPS_GLOAS * slot_ms / 10_000;
                if (b.summary.slot != r.currentSlot() or r.time_ms % slot_ms >= deadline_ms) break :boost before;
                const block_dependent = r.dependentBlock(r.find(b.summary.root).?);
                const head_dependent = r.dependentBlock(head_block);
                if (block_dependent == null and head_dependent == null) {
                    self.reached.boost_refused_unknown_dependent_root += 1;
                    break :boost before;
                }
                if (block_dependent != head_dependent) {
                    self.reached.boost_refused_other_dependent_root += 1;
                    break :boost before;
                }
                break :boost b.summary.root;
            },
            else => before,
        };
        const actual = self.store.proposer_boost_root;
        if (!std.mem.eql(u8, &actual, &expected)) return broken("boost root is {x}, expected {x}", .{ actual[0..2], expected[0..2] });
    }

    /// Spec `is_ancestor` and `get_ancestor` on random nodes. Lodestar, no spec text: `getAncestor`
    /// is null below the oldest block of the store.
    fn checkAncestry(self: *const Rules, random: std.Random) !void {
        const r = self.record;
        for (0..4) |_| {
            var nodes: [2]Node = undefined;
            for (&nodes) |*node| {
                const block = r.find(self.store.blockRoot(random.uintLessThan(u32, @intCast(self.store.blockCount())))).?;
                node.* = .{ .block = block, .payload_status = statuses[random.uintLessThan(usize, statuses.len)] };
            }
            const node, const other = nodes;
            // Half the pairs are related, which two random nodes on different forks rarely are.
            const ancestor = if (random.boolean()) other else self.randomAncestor(node, random);
            const expected = r.descends(node, ancestor);
            if (self.store.isAncestor(self.storeNode(node), self.storeNode(ancestor)) != expected) return broken("isAncestor({x} {t}, {x} {t}) is not {}", .{ self.nodeRoot(node), node.payload_status, self.nodeRoot(ancestor), ancestor.payload_status, expected });

            const slot = r.block(node.block).slot - random.uintAtMost(u64, 8);
            var expected_ancestor: ?Node = node;
            while (expected_ancestor) |n| : (expected_ancestor = r.parentNode(pendingNode(n.block))) {
                if (r.block(n.block).pruned) expected_ancestor = null;
                if (expected_ancestor == null or r.block(n.block).slot <= slot) break;
            }
            const actual = self.store.getAncestor(self.storeNode(node), slot);
            const agrees = if (expected_ancestor) |n| actual != null and actual.?.eql(self.storeNode(n)) else actual == null;
            if (!agrees) return broken("getAncestor({x} {t}, +{d}) is wrong", .{ self.nodeRoot(node), node.payload_status, slot - anchor_slot });
        }
    }

    fn randomAncestor(self: *const Rules, node: Node, random: std.Random) Node {
        var current = node;
        for (0..random.uintLessThan(usize, 8)) |_| {
            const parent = self.record.parentNode(current) orelse break;
            if (self.record.block(parent.block).pruned) break;
            current = parent;
        }
        return current;
    }

    fn storeNode(self: *const Rules, node: Node) Node {
        return .{ .block = self.store.blockIndex(self.record.block(node.block).root).?, .payload_status = node.payload_status };
    }
};

/// Lodestar, no spec text: `prune` changes no head, weight or status of a block it keeps.
fn checkPrune(arena: Allocator, record: *const Record, before: Observables, after: *const Observables) !void {
    var kept: std.ArrayList(Observables.BlockNodes) = .empty;
    for (before.nodes) |nodes| {
        if (!record.block(record.find(nodes.root).?).pruned) try kept.append(arena, nodes);
    }
    std.testing.expectEqualDeep(kept.items, after.nodes) catch return broken("prune changed a weight or status", .{});
    std.testing.expectEqualDeep(before.viable_heads, after.viable_heads) catch return broken("prune changed the viable heads", .{});
    if (!std.mem.eql(u8, &before.head_root, &after.head_root) or before.head.payload_status != after.head.payload_status) return broken("prune changed the head", .{});
}

const Position = struct {
    event: usize = 0,
    fault: ?struct { kind: Fault, in_query: bool, index: usize } = null,
};

fn checkRules(arena: Allocator, scratch: *std.heap.ArenaAllocator, history: *const History, seed: u64, position: *Position, reached: *Reached) !void {
    var store = try history.initStore(std.testing.allocator);
    defer store.deinit();
    var record: Record = try .init(arena, &history.anchor, history.start_slot);
    var buffer: std.ArrayList(u32) = .empty;
    var prng: std.Random.DefaultPrng = .init(~seed);

    for (history.events, 0..) |*event, i| {
        position.event = i;
        _ = scratch.reset(.retain_capacity);
        const rules: Rules = .{ .store = &store, .record = &record, .arena = scratch.allocator(), .reached = reached };
        const boost_before = store.proposer_boost_root;
        const slot_before = record.currentSlot();
        const head_before = if (i < history.live_count) record.find(store.blockRoot((try store.getHead()).block)).? else undefined;
        const seen_before = if (event.* == .prune) try Observables.read(&store, scratch.allocator()) else undefined;

        try reached.count(&record, event, &buffer);
        try event.apply(&store);
        try record.apply(event, &buffer);

        if (i >= history.live_count) {
            reached.invalid_justified_chain += 1;
            try rules.checkCheckpoints();
            // Lodestar, no spec text: `getHead` fails. The spec lets a client alert the user and exit.
            if (store.getHead()) |_| return broken("getHead succeeds on an invalid justified chain", .{}) else |err| {
                if (err != error.InvalidJustifiedPayload) return err;
            }
            continue;
        }
        const seen: Observables = try .read(&store, scratch.allocator());
        try rules.checkBoostRoot(event, record.currentSlot() > slot_before, head_before, boost_before);
        if (event.* == .prune) try checkPrune(scratch.allocator(), &record, seen_before, &seen);
        try rules.check(&seen);
        try rules.checkAncestry(prng.random());
    }
}

const Fault = enum { alloc, resize };

/// A store whose allocator can be told to fail.
const FaultyStore = struct {
    failing: std.testing.FailingAllocator,
    store: Store,

    /// Replays the events before `event`. The head is read after every second event only, so faults
    /// hit both events that find the cached head up to date and events that recompute it.
    fn init(self: *FaultyStore, history: *const History, event: usize) !void {
        self.failing = .init(std.testing.allocator, .{});
        self.store = try history.initStore(self.failing.allocator());
        errdefer self.store.deinit();
        for (history.events[0..event], 0..) |*earlier, i| {
            try earlier.apply(&self.store);
            if (i % 2 == 0) _ = try self.store.getHead();
        }
    }

    fn step(self: *FaultyStore, event: *const Event, in_query: bool) !void {
        if (in_query) _ = try self.store.getHead() else try event.apply(&self.store);
    }

    fn expectSnapshot(self: *FaultyStore, expected: *const Snapshot, arena: Allocator, comptime moment: []const u8) !void {
        const actual: Snapshot = try .read(&self.store, arena);
        expected.expectEqual(&actual) catch return broken("the store differs from one without the failure " ++ moment, .{});
    }
};

/// Lodestar, no spec text: a call that runs out of memory leaves the store unchanged, and repeating
/// it has the effect it would have had.
fn checkAllocationFailures(arena: Allocator, scratch: *std.heap.ArenaAllocator, history: *const History, position: *Position) !void {
    const clean = try arena.alloc(Snapshot, history.live_count + 1);
    {
        var store = try history.initStore(std.testing.allocator);
        defer store.deinit();
        clean[0] = try .read(&store, arena);
        for (history.events[0..history.live_count], clean[1..]) |*event, *after| {
            try event.apply(&store);
            after.* = try .read(&store, arena);
        }
    }
    for (history.events[0..history.live_count], clean[0..history.live_count], clean[1..], 0..) |*event, *before, *after, i| {
        for ([_]bool{ false, true }) |in_query| {
            position.* = .{ .event = i };
            // `FailingAllocator` stops counting resizes once one fails, so a run without a failure
            // counts them. A failed allocation sets `has_induced_failure`.
            const resizes, const next_epoch = count: {
                var subject: FaultyStore = undefined;
                try subject.init(history, i);
                defer subject.store.deinit();
                if (in_query) try event.apply(&subject.store);
                const first = subject.failing.resize_index;
                try subject.step(event, in_query);
                const resizes = subject.failing.resize_index - first;
                _ = try subject.store.getHead();
                break :count .{ resizes, try Snapshot.readNextEpoch(&subject.store, arena) };
            };
            for ([_]Fault{ .alloc, .resize }) |kind| for (0..max_faults) |index| {
                if (kind == .resize and index == resizes) break;
                position.fault = .{ .kind = kind, .in_query = in_query, .index = index };
                _ = scratch.reset(.retain_capacity);
                var subject: FaultyStore = undefined;
                try subject.init(history, i);
                defer subject.store.deinit();
                if (in_query) try event.apply(&subject.store);
                const failing = &subject.failing;
                switch (kind) {
                    .alloc => failing.fail_index = failing.alloc_index + index,
                    .resize => failing.resize_fail_index = failing.resize_index + index,
                }
                const result = subject.step(event, in_query);
                failing.fail_index = std.math.maxInt(usize);
                failing.resize_fail_index = std.math.maxInt(usize);
                if (kind == .alloc and !failing.has_induced_failure) {
                    try result;
                    break;
                }
                if (result) |_| {
                    // A list that cannot grow in place moves to a new allocation instead.
                    if (kind == .alloc) return broken("the call hides the failed allocation", .{});
                } else |err| {
                    if (err != error.OutOfMemory) return broken("the call failed with {t}", .{err});
                    if (!in_query) try subject.expectSnapshot(before, scratch.allocator(), "before the retry");
                    try subject.step(event, in_query);
                }
                try subject.expectSnapshot(after, scratch.allocator(), "after the event");
                const later = try Snapshot.readNextEpoch(&subject.store, scratch.allocator());
                if ((later == null) != (next_epoch == null)) return broken("the failure changes whether the next epoch has a head", .{});
                if (next_epoch) |*expected| expected.expectEqual(&later.?) catch return broken("the store differs from one without the failure at the next epoch start", .{});
            } else return broken("the call allocates more than {d} times", .{max_faults});
        }
    }
}

test "random histories keep the fork choice rules and survive allocation failures" {
    var arena: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena.deinit();
    var scratch: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer scratch.deinit();
    var reached: Reached = .{};
    for (0..rule_seed_count) |seed| {
        _ = arena.reset(.retain_capacity);
        const history: History = try .generate(arena.allocator(), seed);
        var position: Position = .{};
        errdefer {
            std.debug.print("seed {d}, event {d}", .{ seed, position.event });
            if (position.fault) |f| std.debug.print(", failing {t} {d} of {s}", .{ f.kind, f.index, if (f.in_query) "the head query after it" else "the event" });
            std.debug.print("; history:\n", .{});
            history.printUntil(position.event);
        }
        try checkRules(arena.allocator(), &scratch, &history, seed, &position, &reached);
        if (seed < fault_seed_count) try checkAllocationFailures(arena.allocator(), &scratch, &history, &position);
    }
    inline for (@typeInfo(Reached).@"struct".field_names) |name| {
        if (@field(reached, name) == 0) return broken("no seed reaches the case " ++ name, .{});
    }
}
