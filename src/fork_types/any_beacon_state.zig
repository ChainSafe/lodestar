const std = @import("std");
const AnyStateList = @import("any_state_list.zig").AnyStateList;
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const Node = @import("persistent_merkle_tree").Node;
const Gindex = @import("persistent_merkle_tree").Gindex;
const createSingleProof = @import("persistent_merkle_tree").proof.createSingleProof;
const SingleProof = @import("persistent_merkle_tree").proof.SingleProof;
const CloneOpts = @import("ssz").CloneOpts;
const ct = @import("consensus_types");
const constants = @import("constants");
const BeaconState = @import("./beacon_state.zig").BeaconState;
const AnyExecutionPayloadHeader = @import("./any_execution_payload.zig").AnyExecutionPayloadHeader;

pub fn readSlotFromAnyBeaconStateBytes(bytes: []const u8) u64 {
    // slot is at offset 40: 8 (genesisTime) + 32 (genesisValidatorsRoot)
    std.debug.assert(bytes.len >= 48);
    return std.mem.readInt(u64, bytes[40..][0..8], .little);
}

/// wrapper for all AnyBeaconState types across forks so that we don't have to do switch/case for all methods
pub const AnyBeaconState = union(ForkSeq) {
    phase0: *ct.phase0.BeaconState.TreeView,
    altair: *ct.altair.BeaconState.TreeView,
    bellatrix: *ct.bellatrix.BeaconState.TreeView,
    capella: *ct.capella.BeaconState.TreeView,
    deneb: *ct.deneb.BeaconState.TreeView,
    electra: *ct.electra.BeaconState.TreeView,
    fulu: *ct.fulu.BeaconState.TreeView,
    gloas: *ct.gloas.BeaconState.TreeView,
    heze: *ct.heze.BeaconState.TreeView,
    izar: *ct.izar.BeaconState.TreeView,

    pub fn fromValue(allocator: Allocator, pool: *Node.Pool, comptime fork_seq: ForkSeq, value: anytype) !AnyBeaconState {
        return switch (fork_seq) {
            .phase0 => .{
                .phase0 = try ct.phase0.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .altair => .{
                .altair = try ct.altair.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .bellatrix => .{
                .bellatrix = try ct.bellatrix.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .capella => .{
                .capella = try ct.capella.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .deneb => .{
                .deneb = try ct.deneb.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .electra => .{
                .electra = try ct.electra.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .fulu => .{
                .fulu = try ct.fulu.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .gloas => .{
                .gloas = try ct.gloas.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .heze => .{
                .heze = try ct.heze.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
            .izar => .{
                .izar = try ct.izar.BeaconState.TreeView.fromValue(allocator, pool, value),
            },
        };
    }

    pub fn deserialize(allocator: Allocator, pool: *Node.Pool, fork_seq: ForkSeq, bytes: []const u8) !AnyBeaconState {
        return switch (fork_seq) {
            .phase0 => .{
                .phase0 = try ct.phase0.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .altair => .{
                .altair = try ct.altair.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .bellatrix => .{
                .bellatrix = try ct.bellatrix.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .capella => .{
                .capella = try ct.capella.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .deneb => .{
                .deneb = try ct.deneb.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .electra => .{
                .electra = try ct.electra.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .fulu => .{
                .fulu = try ct.fulu.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .gloas => .{
                .gloas = try ct.gloas.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .heze => .{
                .heze = try ct.heze.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
            .izar => .{
                .izar = try ct.izar.BeaconState.TreeView.fromBytes(allocator, pool, bytes),
            },
        };
    }

    pub fn serialize(self: AnyBeaconState, allocator: Allocator) ![]u8 {
        const s = self;
        switch (s) {
            .phase0 => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .altair => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .bellatrix => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .capella => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .deneb => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .electra => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .fulu => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .gloas => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .heze => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
            .izar => |state| {
                const out = try allocator.alloc(u8, try state.serializedSize());
                errdefer allocator.free(out);
                _ = try state.toBytes(out);
                return out;
            },
        }
    }

    pub fn clone(self: *AnyBeaconState, opts: CloneOpts) !AnyBeaconState {
        return switch (self.*) {
            .phase0 => |state| .{ .phase0 = try state.clone(opts) },
            .altair => |state| .{ .altair = try state.clone(opts) },
            .bellatrix => |state| .{ .bellatrix = try state.clone(opts) },
            .capella => |state| .{ .capella = try state.clone(opts) },
            .deneb => |state| .{ .deneb = try state.clone(opts) },
            .electra => |state| .{ .electra = try state.clone(opts) },
            .fulu => |state| .{ .fulu = try state.clone(opts) },
            .gloas => |state| .{ .gloas = try state.clone(opts) },
            .heze => |state| .{ .heze = try state.clone(opts) },
            .izar => |state| .{ .izar = try state.clone(opts) },
        };
    }

    pub fn commit(self: *AnyBeaconState) !void {
        switch (self.*) {
            inline else => |state| try state.commit(),
        }
    }

    /// Get a Merkle proof for a node at the given generalized index.
    pub fn getSingleProof(self: *AnyBeaconState, allocator: Allocator, gindex_value: u64) !SingleProof {
        try self.commit();
        const gindex: Gindex = @fromBackingInt(gindex_value);
        return switch (self.*) {
            inline else => |state| try createSingleProof(
                allocator,
                state.pool,
                state.root,
                gindex,
            ),
        };
    }

    /// Get a Merkle proof for the finalized root in the beacon state.
    pub fn getFinalizedRootProof(self: *AnyBeaconState, allocator: Allocator) !SingleProof {
        const gindex_value: u64 = switch (self.*) {
            .electra, .fulu => constants.FINALIZED_ROOT_GINDEX_ELECTRA,
            .gloas, .heze, .izar => constants.FINALIZED_ROOT_GINDEX_GLOAS,
            else => constants.FINALIZED_ROOT_GINDEX,
        };
        return self.getSingleProof(allocator, gindex_value);
    }

    pub fn hashTreeRoot(self: *AnyBeaconState) !*const [32]u8 {
        return switch (self.*) {
            inline else => |state| try state.hashTreeRoot(),
        };
    }

    /// `hashTreeRoot`, with lazy chunked leaves hashed in parallel on `io`.
    pub fn hashTreeRootParallel(self: *AnyBeaconState, io: std.Io) !*const [32]u8 {
        return switch (self.*) {
            inline else => |state| try state.hashTreeRootParallel(io),
        };
    }

    pub fn deinit(self: *AnyBeaconState) void {
        switch (self.*) {
            inline else => |state| state.deinit(),
        }
    }

    pub fn forkSeq(self: *AnyBeaconState) ForkSeq {
        return std.meta.activeTag(self.*);
    }

    /// Underlying persistent merkle tree pool, regardless of fork variant.
    pub fn nodePool(self: *AnyBeaconState) *Node.Pool {
        return switch (self.*) {
            inline else => |state| state.pool,
        };
    }

    /// Root node of the underlying tree view, regardless of fork variant.
    pub fn root(self: *AnyBeaconState) Node.Id {
        return switch (self.*) {
            inline else => |state| state.root,
        };
    }

    pub fn castToFork(self: *AnyBeaconState, comptime f: ForkSeq) *BeaconState(f) {
        return @ptrCast(&@field(self, @tagName(f)));
    }

    pub fn tryCastToFork(self: *AnyBeaconState, comptime f: ForkSeq) !*BeaconState(f) {
        if (self.forkSeq() != f) {
            return error.InvalidForkCast;
        }
        return self.castToFork(f);
    }

    pub fn genesisTime(self: *AnyBeaconState) !u64 {
        return switch (self.*) {
            inline else => |state| try state.get("genesis_time"),
        };
    }

    pub fn genesisValidatorsRoot(self: *AnyBeaconState) !*const [32]u8 {
        return switch (self.*) {
            inline else => |state| try state.getFieldRoot("genesis_validators_root"),
        };
    }

    pub fn slot(self: *AnyBeaconState) !u64 {
        return switch (self.*) {
            inline else => |state| try state.get("slot"),
        };
    }

    pub fn setSlot(self: *AnyBeaconState, s: u64) !void {
        switch (self.*) {
            inline else => |state| try state.set("slot", s),
        }
    }

    pub fn fork(self: *AnyBeaconState) !*ct.phase0.Fork.TreeView {
        return switch (self.*) {
            inline else => |state| try state.get("fork"),
        };
    }

    pub fn latestBlockHeader(self: *AnyBeaconState) !*ct.phase0.BeaconBlockHeader.TreeView {
        return switch (self.*) {
            inline else => |state| try state.get("latest_block_header"),
        };
    }

    pub fn setLatestBlockHeader(self: *AnyBeaconState, header: *const ct.phase0.BeaconBlockHeader.Type) !void {
        switch (self.*) {
            inline else => |state| try state.setValue("latest_block_header", header),
        }
    }

    pub fn blockRoots(self: *AnyBeaconState) !*ct.phase0.HistoricalBlockRoots.TreeView {
        return switch (self.*) {
            inline else => |state| try state.get("block_roots"),
        };
    }

    pub fn stateRoots(self: *AnyBeaconState) !*ct.phase0.HistoricalStateRoots.TreeView {
        return switch (self.*) {
            inline else => |state| try state.get("state_roots"),
        };
    }

    pub fn historicalRoots(self: *AnyBeaconState) !*ct.phase0.HistoricalRoots.TreeView {
        return switch (self.*) {
            inline else => |state| try state.get("historical_roots"),
        };
    }

    pub fn eth1Data(self: *AnyBeaconState) !*ct.phase0.Eth1Data.TreeView {
        return switch (self.*) {
            .heze => return error.InvalidAtFork,
            .izar => return error.InvalidAtFork,
            inline else => |state| try state.get("eth1_data"),
        };
    }

    pub fn eth1DepositIndex(self: *AnyBeaconState) !u64 {
        return switch (self.*) {
            .heze => return error.InvalidAtFork,
            .izar => return error.InvalidAtFork,
            inline else => |state| try state.get("eth1_deposit_index"),
        };
    }

    pub fn setEth1DepositIndex(self: *AnyBeaconState, index: u64) !void {
        return switch (self.*) {
            .heze => return error.InvalidAtFork,
            .izar => return error.InvalidAtFork,
            inline else => |state| try state.set("eth1_deposit_index", index),
        };
    }

    pub fn buildersLength(self: *AnyBeaconState) !usize {
        return switch (self.*) {
            .phase0, .altair, .bellatrix, .capella, .deneb, .electra, .fulu => error.InvalidAtFork,
            inline else => |state| {
                var builders_view = try state.getReadonly("builders");
                return builders_view.length();
            },
        };
    }

    fn getListField(self: *AnyBeaconState, comptime field: []const u8) !AnyStateList(field) {
        return switch (self.*) {
            inline else => |state, fork_seq| {
                const State = @TypeOf(state.*).SszType;
                if (comptime @hasField(State.Type, field)) {
                    return AnyStateList(field).fromView(fork_seq, try state.get(field));
                }
                return error.InvalidAtFork;
            },
        };
    }

    pub fn validators(self: *AnyBeaconState) !AnyStateList("validators") {
        return self.getListField("validators");
    }

    pub fn validatorsCount(self: *AnyBeaconState) !usize {
        return switch (self.*) {
            inline else => |state| {
                var validators_view = try state.getReadonly("validators");
                return validators_view.length();
            },
        };
    }

    /// Returns a read-only slice of validators, for forks before Izar.
    /// This is read-only in the sense that modifications will not be reflected back to the state.
    /// Caller owns the returned slice and must free it with the same allocator.
    pub fn validatorsSlice(self: *AnyBeaconState, allocator: Allocator) ![]ct.phase0.Validator.Type {
        return switch (self.*) {
            // Izar validators have XMSS keys: read them through the fork-typed state
            .izar => error.InvalidAtFork,
            inline else => |state| {
                var validators_view = try state.getReadonly("validators");
                try validators_view.commit();
                return validators_view.getAllReadonlyValues(allocator);
            },
        };
    }

    /// Pointer-slice version of `validatorsSlice` that hands out
    /// `*const Validator.Type` into the pool's container_struct payloads —
    /// no clone. Pointers are valid only while the validators list is not
    /// mutated; copy out values that must survive a `tree.set`.
    pub fn validatorsPtrSlice(self: *AnyBeaconState, allocator: Allocator) ![]*const ct.phase0.Validator.Type {
        return switch (self.*) {
            // Izar validators have XMSS keys: read them through the fork-typed state
            .izar => error.InvalidAtFork,
            inline else => |state| {
                var validators_view = try state.getReadonly("validators");
                try validators_view.commit();
                const len = try validators_view.length();
                const out = try allocator.alloc(*const ct.phase0.Validator.Type, len);
                errdefer allocator.free(out);
                var it = validators_view.iteratorReadonly(0);
                for (0..len) |i| {
                    out[i] = (try it.nextValuePtr()).?;
                }
                return out;
            },
        };
    }

    pub fn balances(self: *AnyBeaconState) !AnyStateList("balances") {
        return self.getListField("balances");
    }

    /// Returns a read-only slice of balances.
    /// This is read-only in the sense that modifications will not be reflected back to the state.
    /// Caller owns the returned slice and must free it with the same allocator.
    pub fn balancesSlice(self: *AnyBeaconState, allocator: Allocator) ![]u64 {
        return switch (self.*) {
            inline else => |state| {
                var balances_view = try state.get("balances");
                try balances_view.commit();
                return balances_view.getAll(allocator);
            },
        };
    }

    pub fn previousEpochPendingAttestations(self: *AnyBeaconState) !*ct.phase0.EpochAttestations.TreeView {
        return switch (self.*) {
            .phase0 => |state| try state.get("previous_epoch_attestations"),
            else => error.InvalidAtFork,
        };
    }

    pub fn currentEpochPendingAttestations(self: *AnyBeaconState) !*ct.phase0.EpochAttestations.TreeView {
        return switch (self.*) {
            .phase0 => |state| try state.get("current_epoch_attestations"),
            else => error.InvalidAtFork,
        };
    }

    pub fn previousEpochParticipation(self: *AnyBeaconState) !AnyStateList("previous_epoch_participation") {
        return self.getListField("previous_epoch_participation");
    }

    pub fn currentEpochParticipation(self: *AnyBeaconState) !AnyStateList("current_epoch_participation") {
        return self.getListField("current_epoch_participation");
    }

    pub fn previousJustifiedCheckpoint(self: *AnyBeaconState, out: *ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.getValue("previous_justified_checkpoint", out),
        };
    }

    pub fn setPreviousJustifiedCheckpoint(self: *AnyBeaconState, checkpoint: *const ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.setValue("previous_justified_checkpoint", checkpoint),
        };
    }

    pub fn currentJustifiedCheckpoint(self: *AnyBeaconState, out: *ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.getValue("current_justified_checkpoint", out),
        };
    }

    pub fn setCurrentJustifiedCheckpoint(self: *AnyBeaconState, checkpoint: *const ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.setValue("current_justified_checkpoint", checkpoint),
        };
    }

    pub fn finalizedCheckpoint(self: *AnyBeaconState, out: *ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.getValue("finalized_checkpoint", out),
        };
    }

    pub fn setFinalizedCheckpoint(self: *AnyBeaconState, checkpoint: *const ct.phase0.Checkpoint.Type) !void {
        return switch (self.*) {
            inline else => |state| try state.setValue("finalized_checkpoint", checkpoint),
        };
    }

    pub fn finalizedEpoch(self: *AnyBeaconState) !u64 {
        return switch (self.*) {
            inline else => |state| {
                var checkpoint_view = try state.getReadonly("finalized_checkpoint");
                return try checkpoint_view.get("epoch");
            },
        };
    }

    pub fn inactivityScores(self: *AnyBeaconState) !AnyStateList("inactivity_scores") {
        return self.getListField("inactivity_scores");
    }

    pub fn currentSyncCommittee(self: *AnyBeaconState) !*ct.altair.SyncCommittee.TreeView {
        return switch (self.*) {
            .phase0, .izar => error.InvalidAtFork,
            inline else => |state| try state.get("current_sync_committee"),
        };
    }

    pub fn setCurrentSyncCommittee(self: *AnyBeaconState, sync_committee: *const ct.altair.SyncCommittee.Type) !void {
        return switch (self.*) {
            .phase0, .izar => error.InvalidAtFork,
            inline else => |state| try state.setValue("current_sync_committee", sync_committee),
        };
    }

    pub fn nextSyncCommittee(self: *AnyBeaconState) !*ct.altair.SyncCommittee.TreeView {
        return switch (self.*) {
            .phase0, .izar => error.InvalidAtFork,
            inline else => |state| try state.get("next_sync_committee"),
        };
    }

    pub fn setNextSyncCommittee(self: *AnyBeaconState, sync_committee: *const ct.altair.SyncCommittee.Type) !void {
        return switch (self.*) {
            .phase0, .izar => error.InvalidAtFork,
            inline else => |state| try state.setValue("next_sync_committee", sync_committee),
        };
    }

    pub fn latestExecutionPayloadHeader(self: *AnyBeaconState, allocator: Allocator, out: *AnyExecutionPayloadHeader) !void {
        return switch (self.*) {
            .phase0, .altair, .gloas, .heze, .izar => error.InvalidAtFork,
            .bellatrix => |state| {
                out.* = .{ .bellatrix = ct.bellatrix.ExecutionPayloadHeader.default_value };
                try state.getValueAlloc(allocator, "latest_execution_payload_header", &out.bellatrix);
            },
            .capella => |state| {
                out.* = .{ .capella = ct.capella.ExecutionPayloadHeader.default_value };
                try state.getValueAlloc(allocator, "latest_execution_payload_header", &out.capella);
            },
            .deneb => |state| {
                out.* = .{ .deneb = ct.deneb.ExecutionPayloadHeader.default_value };
                try state.getValueAlloc(allocator, "latest_execution_payload_header", &out.deneb);
            },
            .electra => |state| {
                out.* = .{ .deneb = ct.deneb.ExecutionPayloadHeader.default_value };
                try state.getValueAlloc(allocator, "latest_execution_payload_header", &out.deneb);
            },
            .fulu => |state| {
                out.* = .{ .deneb = ct.deneb.ExecutionPayloadHeader.default_value };
                try state.getValueAlloc(allocator, "latest_execution_payload_header", &out.deneb);
            },
        };
    }

    pub fn historicalSummaries(self: *AnyBeaconState) !*ct.capella.HistoricalSummaries.TreeView {
        return switch (self.*) {
            .phase0, .altair, .bellatrix => error.InvalidAtFork,
            inline else => |state| try state.get("historical_summaries"),
        };
    }

    pub fn pendingDeposits(self: *AnyBeaconState) !AnyStateList("pending_deposits") {
        return self.getListField("pending_deposits");
    }

    pub fn pendingPartialWithdrawals(self: *AnyBeaconState) !AnyStateList("pending_partial_withdrawals") {
        return self.getListField("pending_partial_withdrawals");
    }

    pub fn pendingConsolidations(self: *AnyBeaconState) !AnyStateList("pending_consolidations") {
        return self.getListField("pending_consolidations");
    }

    pub fn validatorPqRegistrations(self: *AnyBeaconState) !AnyStateList("validator_pq_registrations") {
        return self.getListField("validator_pq_registrations");
    }

    pub fn builderPqRegistrations(self: *AnyBeaconState) !AnyStateList("builder_pq_registrations") {
        return self.getListField("builder_pq_registrations");
    }

    /// Get proposer_lookahead
    pub fn proposerLookahead(self: *AnyBeaconState) !*ct.fulu.ProposerLookahead.TreeView {
        return switch (self.*) {
            .phase0, .altair, .bellatrix, .capella, .deneb, .electra => error.InvalidAtFork,
            inline else => |state| try state.get("proposer_lookahead"),
        };
    }
};

test {
    _ = @import("any_beacon_state_test.zig");
}
