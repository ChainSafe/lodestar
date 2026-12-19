//! Randomized differential test of `Store` against `spec_head.zig` on Gloas block trees. Each run
//! drives both with the same random handler calls and, after every call, compares the head, the
//! weight and execution status of every node, and the viable leaves.

const std = @import("std");
const fc = @import("fork_choice");
const config = @import("config").mainnet.config;
const preset = @import("preset").preset;
const spec = @import("spec_head.zig");

const Store = fc.Store;
const Root = fc.store.Root;
const Model = spec.SpecStore(preset.PTC_SIZE);
const SPE = preset.SLOTS_PER_EPOCH;
const unit = preset.EFFECTIVE_BALANCE_INCREMENT;
const gloas_start = config.chain.GLOAS_FORK_EPOCH * SPE;

const validator_count = 24;
const seed_count = 400;
/// Seeds whose every operation and head query also runs once per allocation and resize it makes,
/// failing that one, each time on a fresh store replayed from the seed.
const fault_seed_count = 10;
const ops_per_seed = 150;

const Mismatch = error{Mismatch};

/// One injected failure: allocation or resize number `index` of operation `op`, or of the head
/// queries after it.
const Fault = struct {
    op: usize,
    kind: enum { alloc, resize },
    query: bool,
    index: usize,
};

fn inSlotCommittee(slot: u64, validator: u64) bool {
    return validator % SPE == slot % SPE;
}

const Provider = struct {
    /// Balances vary with the checkpoint, so a new justified checkpoint changes vote weights.
    base: [validator_count]u16,

    fn increments(self: *const Provider, epoch: u64, root: Root, validator: usize) u16 {
        return self.base[validator] + @as(u16, @intCast((@as(u64, root[validator % root.len]) + epoch) % 3));
    }

    fn checkpointBalance(ctx: *const anyopaque, checkpoint: spec.Checkpoint, validator: usize) u64 {
        const self: *const Provider = @ptrCast(@alignCast(ctx));
        return @as(u64, self.increments(checkpoint.epoch, checkpoint.root, validator)) * unit;
    }

    fn justifiedBalances(ctx: *anyopaque, allocator: std.mem.Allocator, checkpoint: fc.Checkpoint) anyerror!fc.JustifiedBalances {
        const self: *Provider = @ptrCast(@alignCast(ctx));
        const values = try allocator.alloc(u16, validator_count);
        errdefer allocator.free(values);
        for (values, 0..) |*value, v| value.* = self.increments(checkpoint.epoch, checkpoint.root, v);
        return .{ .effective_balance_increments = values, .active_unslashed = try std.bit_set.Dynamic.initFull(allocator, values.len) };
    }

    fn slotCommitteeMembers(_: *anyopaque, allocator: std.mem.Allocator, _: Root, slot: u64, out: *std.ArrayList(u64)) anyerror!void {
        for (0..validator_count) |v| {
            if (inSlotCommittee(slot, v)) try out.append(allocator, v);
        }
    }

    const vtable: fc.StateProvider.VTable = .{
        .justifiedBalances = justifiedBalances,
        .slotCommitteeMembers = slotCommitteeMembers,
    };
};

const Harness = struct {
    allocator: std.mem.Allocator,
    random: std.Random,
    verbose: bool,
    provider: *Provider,
    anchor_checkpoint: fc.Checkpoint,
    /// Parallel to the model's blocks: whether `prune` dropped the block from the store. The model
    /// keeps every block, as the spec does.
    pruned: std.ArrayList(bool) = .empty,
    pruned_any: bool = false,
    store: Store,
    model: Model,
    /// The store's allocator.
    failing: *std.testing.FailingAllocator,
    op: usize = 0,

    fn arm(self: *Harness, fault: Fault) void {
        switch (fault.kind) {
            .alloc => self.failing.fail_index = self.failing.alloc_index + fault.index,
            .resize => self.failing.resize_fail_index = self.failing.resize_index + fault.index,
        }
    }

    fn disarm(self: *Harness) void {
        self.failing.fail_index = std.math.maxInt(usize);
        self.failing.resize_fail_index = std.math.maxInt(usize);
    }

    fn log(self: *const Harness, comptime fmt: []const u8, args: anytype) void {
        if (self.verbose) std.debug.print("  [{d}] slot +{d} ms {d}: " ++ fmt ++ "\n", .{ self.op, self.model.getCurrentSlot() - gloas_start, self.model.time_ms % config.chain.SLOT_DURATION_MS } ++ args);
    }

    fn randomRoot(self: *Harness) Root {
        var root: Root = undefined;
        self.random.bytes(&root);
        return root;
    }

    fn toStore(checkpoint: spec.Checkpoint) fc.Checkpoint {
        return .{ .epoch = checkpoint.epoch, .root = checkpoint.root };
    }

    fn toModel(checkpoint: fc.Checkpoint) spec.Checkpoint {
        return .{ .epoch = checkpoint.epoch, .root = checkpoint.root };
    }

    /// Whether model block `i` is the finalized block or descends from it.
    fn descendsFromFinalized(self: *const Harness, i: usize) bool {
        const finalized = self.model.blockIndex(self.model.finalized_checkpoint.root).?;
        const ancestor = self.model.getAncestor(.{ .block = i, .payload_status = .pending }, self.model.blocks.items[finalized].slot) orelse return false;
        return ancestor.block == finalized;
    }

    /// Spec `on_block`'s finalized check for a block built on `parent`.
    fn extendsFinalizedCheckpoint(self: *const Harness, parent: usize) bool {
        const finalized = self.model.finalized_checkpoint;
        const block = self.model.getCheckpointBlock(parent, finalized.epoch) orelse return false;
        return std.mem.eql(u8, &self.model.blocks.items[block].root, &finalized.root);
    }

    /// The root of the checkpoint block for `epoch` of a new block with `root` at `slot` on `parent`.
    fn checkpointRoot(self: *const Harness, parent: usize, slot: u64, root: Root, epoch: u64) ?Root {
        const epoch_start = epoch * SPE;
        if (slot <= epoch_start) return root;
        const ancestor = self.model.getAncestor(.{ .block = parent, .payload_status = .pending }, epoch_start) orelse return null;
        return self.model.blocks.items[ancestor.block].root;
    }

    fn pick(self: *Harness, candidates: []const usize) ?usize {
        if (candidates.len == 0) return null;
        return candidates[self.random.uintLessThan(usize, candidates.len)];
    }

    /// Model blocks still in the store whose `pending` node is not removed.
    fn liveBlocks(self: *Harness, out: *std.ArrayList(usize)) !void {
        out.clearRetainingCapacity();
        for (0..self.model.blocks.items.len) |i| {
            if (self.pruned.items[i]) continue;
            if (!self.model.isRemoved(.{ .block = i, .payload_status = .pending })) try out.append(self.allocator, i);
        }
    }

    fn tick(self: *Harness) !void {
        const dt = self.random.uintAtMost(u64, config.chain.SLOT_DURATION_MS * 3 / 2);
        const time = self.model.time_ms + dt;
        self.log("tick +{d}ms", .{dt});
        try self.store.onTick(time);
        self.model.onTick(time);
    }

    fn addBlock(self: *Harness, scratch: *std.ArrayList(usize)) !void {
        const current = self.model.getCurrentSlot();
        try self.liveBlocks(scratch);
        var kept: usize = 0;
        const finalized_slot = self.model.finalized_checkpoint.epoch * SPE;
        for (scratch.items) |i| {
            if (self.model.blocks.items[i].slot < current and self.extendsFinalizedCheckpoint(i)) {
                scratch.items[kept] = i;
                kept += 1;
            }
        }
        const parent = self.pick(scratch.items[0..kept]) orelse return;
        const p = self.model.blocks.items[parent];
        const lowest = @max(p.slot + 1, current -| 3, finalized_slot + 1);
        if (lowest > current) return;
        const slot = self.random.intRangeAtMost(u64, lowest, current);
        const full_live = p.payload_verified and !self.model.isRemoved(.{ .block = parent, .payload_status = .full });
        const full = full_live and self.random.boolean();
        const bid_parent = if (full) p.bid_block_hash else p.bid_parent_block_hash;
        var bid_hash = self.randomRoot();
        var shared = false;
        if (self.random.uintLessThan(u32, 4) == 0) {
            for (self.model.blocks.items, 0..) |s, i| {
                if (s.parent == parent and self.model.getParentPayloadStatus(i) == (if (full) spec.PayloadStatus.full else .empty)) {
                    bid_hash = s.bid_block_hash;
                    shared = true;
                    break;
                }
            }
        }
        const root = self.randomRoot();
        const proposer = self.random.uintLessThan(u64, 3);

        // Post-state checkpoints: an epoch transition realizes the parent's pulled-up ones.
        const epoch = slot / SPE;
        const crossed = epoch > p.slot / SPE;
        const justified = if (crossed) p.unrealized_justified_checkpoint else p.justified_checkpoint;
        const finalized = if (crossed) p.unrealized_finalized_checkpoint else p.finalized_checkpoint;
        var unrealized_justified = p.unrealized_justified_checkpoint;
        var unrealized_finalized = p.unrealized_finalized_checkpoint;
        // Justification only advances on a chain that holds the latest unrealized justified
        // checkpoint, so all checkpoints in the store lie on one chain, as honest majorities make them.
        if (self.random.uintLessThan(u32, 3) == 0) advance: {
            const latest = self.model.unrealized_justified_checkpoint;
            const target = if (slot > epoch * SPE and self.random.boolean()) epoch else epoch - 1;
            if (target <= latest.epoch) break :advance;
            const on_chain = self.checkpointRoot(parent, slot, root, latest.epoch) orelse break :advance;
            if (!std.mem.eql(u8, &on_chain, &latest.root)) break :advance;
            const target_root = self.checkpointRoot(parent, slot, root, target) orelse break :advance;
            unrealized_justified = .{ .epoch = target, .root = target_root };
            unrealized_finalized = if (target == latest.epoch + 1) latest else self.model.unrealized_finalized_checkpoint;
        }
        self.log("block {x} parent {x} slot +{d} {s} proposer {d}{s} j {d}/{x} f {d}/{x} uj {d}/{x} uf {d}/{x}", .{
            root[0..2],                 p.root[0..2],                    slot - gloas_start, if (full) "full" else "empty", proposer,                   if (shared) " shared-payload" else "",
            justified.epoch,            justified.root[0..2],            finalized.epoch,    finalized.root[0..2],          unrealized_justified.epoch, unrealized_justified.root[0..2],
            unrealized_finalized.epoch, unrealized_finalized.root[0..2],
        });
        try self.store.onBlockSummary(.{
            .root = root,
            .parent_root = p.root,
            .slot = slot,
            .proposer_index = proposer,
            .state_root = root,
            .fork = config.forkSeq(slot),
            .justified_checkpoint = toStore(justified),
            .finalized_checkpoint = toStore(finalized),
            .unrealized_justified_checkpoint = toStore(unrealized_justified),
            .unrealized_finalized_checkpoint = toStore(unrealized_finalized),
            .payload_block_hash = bid_hash,
            .bid_parent_block_hash = bid_parent,
            .execution_status = .syncing,
        });
        try self.pruned.append(self.allocator, false);
        try self.model.onBlock(.{
            .root = root,
            .parent = parent,
            .slot = slot,
            .proposer_index = proposer,
            .bid_block_hash = bid_hash,
            .bid_parent_block_hash = bid_parent,
            .justified_checkpoint = justified,
            .finalized_checkpoint = finalized,
            .unrealized_justified_checkpoint = unrealized_justified,
            .unrealized_finalized_checkpoint = unrealized_finalized,
        });
    }

    fn jump(self: *Harness) !void {
        const slots = self.random.intRangeAtMost(u64, 4, 40);
        const time = (self.model.getCurrentSlot() + slots) * config.chain.SLOT_DURATION_MS + self.random.uintLessThan(u64, config.chain.SLOT_DURATION_MS);
        self.log("jump {d} slots", .{slots});
        try self.store.onTick(time);
        self.model.onTick(time);
    }

    fn prune(self: *Harness) !void {
        var expected: usize = 0;
        for (self.pruned.items, 0..) |pruned, i| {
            if (!pruned and !self.descendsFromFinalized(i)) expected += 1;
        }
        self.log("prune at finalized {d}/{x}, expect {d} dropped", .{ self.model.finalized_checkpoint.epoch, self.model.finalized_checkpoint.root[0..2], expected });
        const dropped = try self.store.prune();
        if (dropped != expected) {
            std.debug.print("prune: store dropped {d}, expected {d}\n", .{ dropped, expected });
            return error.Mismatch;
        }
        for (self.pruned.items, 0..) |*pruned, i| {
            if (!self.descendsFromFinalized(i)) pruned.* = true;
        }
        if (dropped > 0) self.pruned_any = true;
    }

    fn deliver(self: *Harness, scratch: *std.ArrayList(usize)) !void {
        try self.liveBlocks(scratch);
        var kept: usize = 0;
        for (scratch.items) |i| {
            if (!self.model.blocks.items[i].payload_verified) {
                scratch.items[kept] = i;
                kept += 1;
            }
        }
        const block = self.pick(scratch.items[0..kept]) orelse return;
        // The engine answers a payload it already judged with that verdict. `prune` forgets
        // verdicts on payloads no surviving block delivers, so after one the caller cannot rely
        // on the store to reject an invalid payload and the engine's INVALID keeps it out.
        const verdict = self.model.payloadVerdict(self.model.blocks.items[block].bid_block_hash);
        const expect_reject = verdict == .invalid;
        if (expect_reject and self.pruned_any) return;
        const valid = verdict == .valid or self.random.uintLessThan(u32, 10) < 3;
        const root = self.model.blocks.items[block].root;
        self.log("envelope {x} {s}", .{ root[0..2], if (valid) "valid" else "syncing" });
        self.store.onExecutionPayloadEnvelope(root, if (valid) .valid else .syncing) catch |err| {
            if (err == error.OutOfMemory) return err;
            if (expect_reject and err == error.PayloadInvalidToValid) return;
            std.debug.print("envelope: store error {s}, model expects {s}\n", .{ @errorName(err), if (expect_reject) "PayloadInvalidToValid" else "success" });
            return error.Mismatch;
        };
        if (expect_reject) {
            std.debug.print("envelope: store accepted a payload the model holds invalid\n", .{});
            return error.Mismatch;
        }
        try self.model.onExecutionPayloadEnvelope(block, valid);
    }

    fn attest(self: *Harness, scratch: *std.ArrayList(usize)) !void {
        try self.liveBlocks(scratch);
        const block = self.pick(scratch.items) orelse return;
        const b = self.model.blocks.items[block];
        const current = self.model.getCurrentSlot();
        const slot = self.random.intRangeAtMost(u64, @max(b.slot, current -| 4), current);
        const epoch = slot / SPE;
        if (epoch + 1 < current / SPE) return;
        const index: u64 = if (slot > b.slot and b.payload_verified and self.random.boolean()) 1 else 0;
        const target = self.model.getCheckpointBlock(block, epoch) orelse return;
        if (self.pruned.items[target]) return;
        var indices: [3]u64 = undefined;
        const count = self.random.intRangeAtMost(usize, 1, 3);
        var n: usize = 0;
        while (n < count) {
            const v = self.random.uintLessThan(u64, validator_count);
            if (std.mem.indexOfScalar(u64, indices[0..n], v) != null) continue;
            indices[n] = v;
            n += 1;
        }
        std.mem.sort(u64, indices[0..n], {}, std.sort.asc(u64));
        self.log("attest {any} -> {x} slot +{d} index {d}", .{ indices[0..n], b.root[0..2], slot - gloas_start, index });
        const data: fc.store.AttestationData = .{
            .slot = slot,
            .index = index,
            .beacon_block_root = b.root,
            .source = self.anchor_checkpoint,
            .target = .{ .epoch = epoch, .root = self.model.blocks.items[target].root },
        };
        self.store.onAttestationData(&data, indices[0..n], false) catch |err| {
            if (err == error.OutOfMemory) return err;
            std.debug.print("attest: store rejected a valid attestation: {s}\n", .{@errorName(err)});
            return error.Mismatch;
        };
        var model_indices: [3]usize = undefined;
        for (indices[0..n], 0..) |v, i| model_indices[i] = @intCast(v);
        try self.model.onAttestation(slot, block, index == 1, model_indices[0..n]);
    }

    fn slash(self: *Harness) !void {
        const v = self.random.uintLessThan(u64, validator_count);
        const slot = self.model.getCurrentSlot() - 1;
        const target: fc.Checkpoint = .{ .epoch = slot / SPE, .root = self.randomRoot() };
        const data_1: fc.store.AttestationData = .{ .slot = slot, .index = 0, .beacon_block_root = self.randomRoot(), .source = self.anchor_checkpoint, .target = target };
        var data_2 = data_1;
        data_2.beacon_block_root = self.randomRoot();
        self.log("slash {d}", .{v});
        try self.store.onAttesterSlashingData(&data_1, &.{v}, &data_2, &.{v});
        self.model.onAttesterSlashing(&.{@intCast(v)});
    }

    fn ptcVotes(self: *Harness) !void {
        const block = self.random.uintLessThan(usize, self.model.blocks.items.len);
        if (self.pruned.items[block]) return;
        const b = self.model.blocks.items[block];
        const slot = if (self.random.uintLessThan(u32, 10) == 0) b.slot + 1 else b.slot;
        var positions: [preset.PTC_SIZE]u16 = undefined;
        const start = self.random.uintLessThan(u16, preset.PTC_SIZE);
        const len = @min(self.random.intRangeAtMost(u16, 1, 400), preset.PTC_SIZE - start);
        for (0..len) |i| positions[i] = @intCast(start + i);
        const present = self.random.uintLessThan(u32, 4) != 0;
        const available = self.random.uintLessThan(u32, 4) != 0;
        self.log("ptc {x} slot +{d} [{d}..{d}) present {} available {}", .{ b.root[0..2], slot - gloas_start, start, start + len, present, available });
        try self.store.onPtcVotes(b.root, slot, positions[0..len], present, available);
        self.model.onPayloadAttestation(block, slot, positions[0..len], present, available);
    }

    fn verified(self: *Harness, scratch: *std.ArrayList(usize)) void {
        scratch.clearRetainingCapacity();
        for (self.model.blocks.items, 0..) |b, i| {
            if (b.payload_verified and !self.pruned.items[i]) scratch.appendAssumeCapacity(i);
        }
    }

    fn payloadValid(self: *Harness, scratch: *std.ArrayList(usize)) !void {
        try scratch.ensureTotalCapacity(self.allocator, self.model.blocks.items.len);
        self.verified(scratch);
        // After a prune the store's base is the payload below the finalized block, which the model
        // knows as an ordinary payload.
        if (self.pruned_any and scratch.items.len == 0) return;
        const use_base = !self.pruned_any and (scratch.items.len == 0 or self.random.uintLessThan(u32, 8) == 0);
        const hash = if (use_base) self.model.base_hash else self.model.blocks.items[self.pick(scratch.items).?].bid_block_hash;
        self.log("engine VALID {x}{s}", .{ hash[0..2], if (use_base) " (base)" else "" });
        const actual = self.store.onPayloadValid(hash);
        const expected = self.model.onPayloadValid(hash);
        const agrees = switch (expected) {
            .applied => actual == .applied,
            .already_applied => actual == .already_applied or (use_base and actual == .unknown_lvh),
            .contradiction => actual == .contradiction,
            .justified_payload => unreachable,
        };
        if (!agrees) {
            std.debug.print("payload valid: store {s}, model {s}\n", .{ @tagName(actual), @tagName(expected) });
            return error.Mismatch;
        }
    }

    fn payloadInvalid(self: *Harness, scratch: *std.ArrayList(usize)) !void {
        try scratch.ensureTotalCapacity(self.allocator, self.model.blocks.items.len);
        self.verified(scratch);
        const block = self.pick(scratch.items) orelse return;
        const b = self.model.blocks.items[block];
        // A payload in the chain of the unrealized justified checkpoint would make the next
        // justified checkpoint invalid, where optimistic sync lets the client exit.
        const model = &self.model;
        if (model.isCheckpointPayload(model.unrealized_justified_checkpoint, b.bid_block_hash) and
            !model.isCheckpointPayload(model.justified_checkpoint, b.bid_block_hash)) return;
        self.log("engine INVALID {x} payload {x} lvh {x}", .{ b.root[0..2], b.bid_block_hash[0..2], b.bid_parent_block_hash[0..2] });
        const actual = try self.store.onPayloadInvalid(b.root, b.bid_block_hash, b.bid_parent_block_hash, .from_block);
        const expected = self.model.onPayloadInvalid(block);
        const agrees = switch (expected) {
            .applied => actual == .applied,
            .already_applied => actual == .already_applied,
            .contradiction => actual == .contradiction,
            .justified_payload => actual == .nothing_to_invalidate,
        };
        if (!agrees) {
            const justified = self.store.justified_checkpoint;
            std.debug.print("payload invalid: store {s}, model {s}; block index {d}, justified {d}/{x} at index {?d}\n", .{ @tagName(actual), @tagName(expected), self.store.blockIndex(b.root).?, justified.epoch, justified.root[0..2], self.store.blockIndex(justified.root) });
            return error.Mismatch;
        }
    }

    fn step(self: *Harness, scratch: *std.ArrayList(usize), roll: u32) !void {
        if (roll < 12) return self.tick();
        if (roll < 16) return self.jump();
        if (roll < 42) return self.addBlock(scratch);
        if (roll < 54) return self.deliver(scratch);
        if (roll < 78) return self.attest(scratch);
        if (roll < 81) return self.slash();
        if (roll < 90) return self.ptcVotes();
        if (roll < 94) return self.payloadValid(scratch);
        if (roll < 98) return self.payloadInvalid(scratch);
        return self.prune();
    }

    fn executionStatus(verdict: spec.Verdict) fc.ExecutionStatus {
        return switch (verdict) {
            .valid => .valid,
            .syncing => .syncing,
            .invalid => .invalid,
        };
    }

    fn compare(self: *Harness) !void {
        const checkpoints = .{
            .{ "justified", self.store.justified_checkpoint, self.model.justified_checkpoint },
            .{ "finalized", self.store.finalized_checkpoint, self.model.finalized_checkpoint },
            .{ "unrealized justified", self.store.unrealized_justified_checkpoint, self.model.unrealized_justified_checkpoint },
            .{ "unrealized finalized", self.store.unrealized_finalized_checkpoint, self.model.unrealized_finalized_checkpoint },
        };
        inline for (checkpoints) |entry| {
            const actual = entry[1];
            const expected = entry[2];
            if (actual.epoch != expected.epoch or !std.mem.eql(u8, &actual.root, &expected.root)) {
                std.debug.print("{s} checkpoint: store {d}/{x}, model {d}/{x}\n", .{ entry[0], actual.epoch, actual.root[0..2], expected.epoch, expected.root[0..2] });
                return error.Mismatch;
            }
        }

        const expected_head = try self.model.getHead();
        const actual_head = try self.store.getHead();
        const expected_root = self.model.blocks.items[expected_head.block].root;
        const actual_root = self.store.blockRoot(actual_head.block);
        if (!std.mem.eql(u8, &expected_root, &actual_root) or @backingInt(expected_head.payload_status) != @backingInt(actual_head.payload_status)) {
            std.debug.print("head: store {x} {s}, model {x} {s}\n", .{ actual_root[0..2], @tagName(actual_head.payload_status), expected_root[0..2], @tagName(expected_head.payload_status) });
            return error.Mismatch;
        }

        for (self.model.blocks.items, 0..) |b, i| {
            const index = self.store.blockIndex(b.root) orelse {
                if (self.pruned.items[i]) continue;
                std.debug.print("block {x} missing from the store\n", .{b.root[0..2]});
                return error.Mismatch;
            };
            if (self.pruned.items[i]) {
                std.debug.print("block {x} survived prune\n", .{b.root[0..2]});
                return error.Mismatch;
            }
            for ([_]spec.PayloadStatus{ .pending, .empty, .full }) |status| {
                if (status != .full or b.payload_verified) {
                    const node: Model.Node = .{ .block = i, .payload_status = status };
                    const actual_node: fc.ForkChoiceNode = .{ .block = index, .payload_status = @fromBackingInt(@intCast(@backingInt(status))) };
                    const expected_status = executionStatus(self.model.executionVerdict(node));
                    const actual_status = try self.store.executionStatus(actual_node);
                    if (expected_status != actual_status) {
                        std.debug.print("execution status of {x} {s}: store {s}, model {s}\n", .{ b.root[0..2], @tagName(status), @tagName(actual_status), @tagName(expected_status) });
                        return error.Mismatch;
                    }
                    if (expected_status != .invalid) {
                        const expected_weight = self.model.getWeight(node);
                        const actual_weight = try self.store.getWeight(actual_node);
                        if (expected_weight != actual_weight) {
                            std.debug.print("weight of {x} {s}: store {d}, model {d} (increments)\n", .{ b.root[0..2], @tagName(status), actual_weight / unit, expected_weight / unit });
                            return error.Mismatch;
                        }
                    }
                }
            }
        }

        const expected_leaves = try self.model.viableLeaves();
        defer self.allocator.free(expected_leaves);
        const actual_leaves = try self.store.viableHeads(self.allocator);
        defer self.allocator.free(actual_leaves);
        var leaves_agree = expected_leaves.len == actual_leaves.len;
        if (leaves_agree) {
            for (expected_leaves) |leaf| {
                const root = self.model.blocks.items[leaf.node.block].root;
                var found = false;
                for (actual_leaves) |actual| {
                    if (std.mem.eql(u8, &actual.root, &root) and @backingInt(actual.payload_status) == @backingInt(leaf.node.payload_status) and actual.weight == leaf.weight) found = true;
                }
                if (!found) leaves_agree = false;
            }
        }
        if (!leaves_agree) {
            std.debug.print("viable leaves differ\n  store:", .{});
            for (actual_leaves) |leaf| std.debug.print(" {x}/{s}/{d}", .{ leaf.root[0..2], @tagName(leaf.payload_status), leaf.weight / unit });
            std.debug.print("\n  model:", .{});
            for (expected_leaves) |leaf| std.debug.print(" {x}/{s}/{d}", .{ self.model.blocks.items[leaf.node.block].root[0..2], @tagName(leaf.node.payload_status), leaf.weight / unit });
            std.debug.print("\n", .{});
            return error.Mismatch;
        }
    }
};

/// Runs `seed`, comparing after every operation. With `fault`, replays the operations before
/// `fault.op` without comparing, injects the fault, compares, and returns whether the fault fired.
fn run(allocator: std.mem.Allocator, seed: u64, fault: ?Fault, verbose: bool) !bool {
    var failing: std.testing.FailingAllocator = .init(allocator, .{});
    var prng: std.Random.DefaultPrng = .init(seed);
    const random = prng.random();

    var provider: Provider = .{ .base = undefined };
    for (&provider.base) |*increment| {
        increment.* = if (random.uintLessThan(u32, 5) == 0) random.intRangeAtMost(u16, 16, 32) else random.intRangeAtMost(u16, 1, 4);
    }

    var anchor_root: Root = undefined;
    random.bytes(&anchor_root);
    var anchor_hash: Root = undefined;
    random.bytes(&anchor_hash);
    var base_hash: Root = undefined;
    random.bytes(&base_hash);
    const anchor_checkpoint: fc.Checkpoint = .{ .epoch = gloas_start / SPE, .root = anchor_root };
    var h: Harness = .{
        .allocator = allocator,
        .random = random,
        .verbose = verbose,
        .provider = &provider,
        .anchor_checkpoint = anchor_checkpoint,
        .store = undefined,
        .model = undefined,
        .failing = &failing,
    };
    h.store = try Store.initFromSummary(failing.allocator(), &config, 0, .{
        .root = anchor_root,
        .parent_root = @splat(0),
        .slot = gloas_start,
        .proposer_index = 0,
        .state_root = anchor_root,
        .fork = config.forkSeq(gloas_start),
        .justified_checkpoint = anchor_checkpoint,
        .finalized_checkpoint = anchor_checkpoint,
        .unrealized_justified_checkpoint = anchor_checkpoint,
        .unrealized_finalized_checkpoint = anchor_checkpoint,
        .payload_block_hash = anchor_hash,
        .bid_parent_block_hash = base_hash,
        .execution_status = .syncing,
    }, gloas_start, .{ .ctx = &provider, .vtable = &Provider.vtable });
    defer h.store.deinit();
    defer h.pruned.deinit(allocator);

    const model_config: spec.Config = .{
        .slots_per_epoch = SPE,
        .slot_duration_ms = config.chain.SLOT_DURATION_MS,
        .attestation_due_bps = config.chain.ATTESTATION_DUE_BPS_GLOAS,
        .payload_attestation_due_bps = config.chain.PAYLOAD_ATTESTATION_DUE_BPS,
        .proposer_score_boost = config.chain.PROPOSER_SCORE_BOOST,
        .reorg_head_weight_threshold = config.chain.REORG_HEAD_WEIGHT_THRESHOLD,
        .min_seed_lookahead = preset.MIN_SEED_LOOKAHEAD,
        .in_slot_committee = inSlotCommittee,
        .validator_count = validator_count,
        .checkpoint_balance = Provider.checkpointBalance,
        .balance_ctx = &provider,
    };
    h.model = try Model.init(allocator, model_config, 0, .{
        .root = anchor_root,
        .parent = 0,
        .slot = gloas_start,
        .proposer_index = 0,
        .bid_block_hash = anchor_hash,
        .bid_parent_block_hash = base_hash,
        .justified_checkpoint = undefined,
        .finalized_checkpoint = undefined,
        .unrealized_justified_checkpoint = undefined,
        .unrealized_finalized_checkpoint = undefined,
    });
    defer h.model.deinit();
    try h.pruned.append(allocator, false);

    // Two epochs after the anchor, every shuffling dependent slot is in the store.
    const start = h.store.slotStartMs(gloas_start + 2 * SPE);
    try h.store.onTick(start);
    h.model.onTick(start);

    var scratch: std.ArrayList(usize) = .empty;
    defer scratch.deinit(allocator);
    while (h.op < ops_per_seed) : (h.op += 1) {
        const roll = random.uintLessThan(u32, 100);
        const injected = if (fault) |f| (if (f.op == h.op) f else null) else null;
        var resizes_at_arm = failing.resize_index;
        if (injected) |f| if (!f.query) h.arm(f);
        const result = h.step(&scratch, roll);
        h.disarm();
        if (result) |_| {} else |err| if (injected == null or err != error.OutOfMemory) return err;
        if (fault != null and injected == null) continue;
        if (injected) |f| if (f.query) {
            resizes_at_arm = failing.resize_index;
            h.arm(f);
            const queried = h.compare();
            h.disarm();
            if (queried) |_| {} else |err| if (err != error.OutOfMemory) return err;
        };
        try h.compare();
        if (injected) |f| return switch (f.kind) {
            .alloc => failing.has_induced_failure,
            .resize => failing.resize_index - resizes_at_arm >= f.index,
        };
    }
    return false;
}

fn check(allocator: std.mem.Allocator, seed: u64, fault: ?Fault) !bool {
    return run(allocator, seed, fault, false) catch |err| {
        std.debug.print("\nseed {d} failed with {s}", .{ seed, @errorName(err) });
        if (fault) |f| std.debug.print(" after failing {s} {d} of {s} {d}", .{ @tagName(f.kind), f.index, if (f.query) "the head queries after op" else "op", f.op });
        std.debug.print("; replay:\n", .{});
        _ = run(allocator, seed, fault, true) catch {};
        return err;
    };
}

test "Store matches the spec model on random Gloas trees" {
    const allocator = std.testing.allocator;
    for (0..seed_count) |seed| _ = try check(allocator, seed, null);
    for (0..fault_seed_count) |seed| {
        for (0..ops_per_seed) |op| {
            for ([_]bool{ false, true }) |query| {
                inline for (.{ .alloc, .resize }) |kind| {
                    var index: usize = 0;
                    while (try check(allocator, seed, .{ .op = op, .kind = kind, .query = query, .index = index })) index += 1;
                }
            }
        }
    }
}
