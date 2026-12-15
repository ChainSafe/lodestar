//! Fork choice store: the spec `Store` and its handlers, with the Gloas (ePBS) changes.
//! https://github.com/ethereum/consensus-specs/blob/v1.7.0-beta.5/specs/phase0/fork-choice.md
//!
//! The store keeps the block tree down to the finalized block, each validator's latest vote and
//! the execution engine's verdict on each payload. It holds no beacon states. Handlers take what
//! they need from a state as arguments, and `StateProvider` loads balances and committees on
//! demand.
//!
//! Rationale
//!
//! The spec keeps blocks in maps keyed by root and walks the tree recursively. Here blocks sit in
//! one array where a parent always comes before its children, so `head.zig` computes every
//! weight in passes over the array, without recursion or child lists, and `prune` drops
//! finalized history by compacting it.
//!
//! Proto-array keeps an execution status per node. Here the engine's verdict belongs to the
//! payload: from Gloas a block may never get its envelope, and equivocating blocks can deliver
//! the same payload. Verdicts therefore live in their own payload table, and a verdict on one
//! payload reaches every block that delivers it.
//!
//! Layout
//!
//! Blocks sit in `blocks` in insertion order. `onBlock` needs a known parent, so a parent always
//! has a smaller index than its children. Indexes stay the same until `prune`. Each block has
//! three fork choice nodes with ids `block * 3 + payload_status` (`empty = 0`, `full = 1`,
//! `pending = 2`). A pre-Gloas block only uses `pending`. A Gloas block extends the parent node
//! that `get_parent_payload_status` picks. Each validator's latest vote is an id into
//! `distinct_votes`.
//!
//! Example: pre-Gloas anchor A, Gloas block B on A, then C on B's full node and D on B's
//! empty node.
//!
//! ```text
//! Block index:   0 (A)      1 (B)       2 (C)      3 (D)
//! Fork:          electra    gloas       gloas      gloas
//! Parent node:   -          A pending   B full     B empty
//! Node ids:      2          3 4 5       6 7 8      9 10 11
//! ```
//!
//! Delivered payloads sit in `payloads`, one row per payload, holding the parent payload's row
//! and the engine's verdict. Each block's `own_payload` points at its row. A node's payload
//! chain is the payloads it builds on: its block's own payload (before Gloas, or for a `full`
//! node) and every payload below it, down to the store's root. A node's status is never stored:
//! `head.zig` derives it as the worst verdict in the node's payload chain.
//!
//! Example: pre-Gloas blocks B and B' equivocate and deliver the same payload p1, and C on B
//! delivers p2.
//!
//! ```text
//! Payload row:   0 (p0)     1 (p1)     2 (p2)
//! Parent row:    -          0          1
//! Verdict:       valid      syncing    syncing
//! Delivered by:  A          B, B'      C
//! ```
//!
//! Operations
//!
//! Handlers run their checks and fallible loads before changing any fork choice state, so a
//! failed call can be retried. Starting with anchor A at slot 0 and the clock at slot 1, apply
//! these operations in order:
//!
//! ```text
//! Operation                       Result
//! onBlock(B on A, slot 1)         B gets index 1
//! onAttestation(slot 1, for B)    slot 1 has not ended, so the vote is queued
//! onTick(start of slot 2)         the tick applies the queued vote
//! onBlock(C on B, slot 2)         C gets index 2
//! prune (B finalized)             A is dropped, B and C move to 0 and 1, the vote follows B
//! ```
//!
//! Engine verdicts change payload rows. Starting from the payload example:
//!
//! ```text
//! Operation                               p0       p1       p2
//! onPayloadValid(p1)                      valid    valid    syncing
//! onPayloadInvalid(from C, p2, lvh p1)    valid    valid    invalid
//! ```
//!
//! B and B' share p1, so both become valid together. `onPayloadValid` also validates every
//! syncing payload below, and `onPayloadInvalid` marks payloads down to the latest valid hash.
//! Neither overrides a verdict the engine already gave, and invalidation never reaches the
//! justified block's payloads. `getHead` then treats C and its descendants as invalid.
//!
//! Differences from the spec
//!
//! - The store holds no beacon states, as described above.
//! - Attestations for a slot that has not ended are queued until the tick that ends it. The
//!   spec rejects them and expects the caller to retry, but gossip delivers attestations during
//!   their own slot.
//! - `prune` drops everything except the finalized block and its descendants, keeping the store
//!   bounded by finality. The spec never prunes.
//! - `initFromUnfinalizedSummary` can anchor at a block that is not finalized, starting from the
//!   anchor state's own checkpoints.
//! - `validate_merge_block` is not rerun when a merge block becomes valid, and `on_merge_block`
//!   is not implemented.
//! - `should_override_forkchoice_update` is not implemented. consensus-specs removed it in
//!   https://github.com/ethereum/consensus-specs/pull/5174.
//! - `getAncestor` returns null below the store's first block, where the spec's lookup would
//!   fail.

const std = @import("std");
const Allocator = std.mem.Allocator;
const ct = @import("consensus_types");
const BeaconConfig = @import("config").BeaconConfig;
const ForkSeq = @import("config").ForkSeq;
const preset = @import("preset").preset;
const GENESIS_EPOCH = @import("preset").GENESIS_EPOCH;
const constants = @import("constants");
const state_transition = @import("state_transition");
const CachedBeaconState = state_transition.CachedBeaconState;
const fork_types = @import("fork_types");
const clock = @import("clock");
const ClockConfig = clock.ClockConfig;
const slot_math = clock.slot_math;
const AnyBeaconBlock = fork_types.AnyBeaconBlock;
const AnyIndexedAttestation = fork_types.AnyIndexedAttestation;
const AnyAttesterSlashing = fork_types.AnyAttesterSlashing;
const ForkTypes = fork_types.ForkTypes;
const head_mod = @import("head.zig");
const distinct_votes_mod = @import("distinct_votes.zig");
const DistinctVotes = distinct_votes_mod.DistinctVotes;
const VoteId = distinct_votes_mod.VoteId;
const NO_VOTE = distinct_votes_mod.NO_VOTE;

pub const Slot = ct.primitive.Slot.Type;
pub const Epoch = ct.primitive.Epoch.Type;
pub const Root = ct.primitive.Root.Type;
pub const ValidatorIndex = ct.primitive.ValidatorIndex.Type;
pub const Checkpoint = ct.phase0.Checkpoint.Type;
pub const AttestationData = ct.phase0.AttestationData.Type;
pub const PayloadAttestationData = ct.gloas.PayloadAttestationData.Type;

pub const BlockIndex = u32;
pub const NO_BLOCK: BlockIndex = std.math.maxInt(BlockIndex);
/// Index of a delivered payload in `Store.payloads`.
pub const PayloadIndex = u32;
/// No payload: a Gloas block before its envelope, an anchor ancestor, or a payload chain
/// that leaves the store.
pub const NO_PAYLOAD: PayloadIndex = std.math.maxInt(PayloadIndex);
/// A pre-Gloas block before the merge: the payload chain ends at the merge.
pub const PRE_MERGE_PAYLOAD: PayloadIndex = NO_PAYLOAD - 1;
pub const PAYLOAD_TIMELY_THRESHOLD: u64 = preset.PTC_SIZE / 2;
pub const DATA_AVAILABILITY_TIMELY_THRESHOLD: u64 = preset.PTC_SIZE / 2;
pub const ATTESTATION_TIMELINESS_INDEX = 0;
pub const PTC_TIMELINESS_INDEX = 1;

pub const Error = error{
    AnchorStateRootMismatch,
    AnchorStateBeforeBlock,
    TooManyAnchorAncestors,
    InvalidAnchorAncestor,
    AnchorCheckpointNotAncestor,
    CheckpointEpochTooLarge,
    PreGenesisTime,
    TooManyBlocks,
    UnknownParent,
    ParentPayloadNotVerified,
    FutureBlock,
    BlockBeforeFinalizedSlot,
    NotFinalizedDescendant,
    AttestationTargetEpochNotCurrentOrPrevious,
    AttestationTargetEpochSlotMismatch,
    UnknownAttestationTarget,
    UnknownAttestationBlock,
    AttestationForFutureBlock,
    InvalidAttestationIndex,
    SameSlotFullVote,
    AttestationPayloadNotVerified,
    AttestationTargetNotInChain,
    NotSlashableAttestationData,
    UnknownBlock,
    ValidatorNotInPtc,
    InvalidPtcPosition,
    PtcMessageNotCurrentSlot,
    ProposerBoostNotWornOff,
    PayloadNotFromPreviousSlot,
    ExecutionStatusMismatch,
    ParentPayloadInvalid,
    InvalidJustifiedPayload,
    PayloadInvalidToValid,
    PayloadParentMismatch,
    PreGloasBlock,
} || Allocator.Error;

/// Which payload the engine returned `INVALID` for, relative to the node where the walk starts.
pub const InvalidJudged = enum {
    /// The start node's own payload, for example the head sent in `forkchoiceUpdated`.
    from_block,
    /// A payload built on the start node that the store does not hold, for example one `newPayload` rejected.
    child_payload,
};

/// Whether an engine verdict changed the store, and if not, why. Mirrors proto-array's
/// `LVHNotAppliedReason`.
pub const VerdictResult = enum {
    applied,
    /// A `VALID` verdict whose latest valid hash is not in the store.
    unknown_lvh,
    /// The store already holds the verdict.
    already_applied,
    /// The verdict contradicts a status the engine already resolved.
    contradiction,
    /// An `INVALID` verdict on a payload not in the store, with a null or unknown latest valid hash.
    unusable_lvh,
    /// An `INVALID` verdict that covers no payload above the latest valid hash or the justified block.
    nothing_to_invalidate,
};

/// Spec `PayloadStatus` values; the numeric values are what the spec test vectors report.
pub const PayloadStatus = enum(u8) {
    empty = 0,
    full = 1,
    pending = 2,
};

/// The engine's verdict on one payload. Optimistic sync's `NOT_VALIDATED` is `.syncing`.
/// A worse status has a higher value.
pub const ExecutionStatus = enum(u8) {
    pre_merge = 0,
    valid = 1,
    syncing = 2,
    invalid = 3,

    pub fn worst(a: ExecutionStatus, b: ExecutionStatus) ExecutionStatus {
        return @fromBackingInt(@max(@backingInt(a), @backingInt(b)));
    }
};

/// Spec `ForkChoiceNode`. Pre-Gloas nodes always carry `.pending`.
pub const ForkChoiceNode = struct {
    block: BlockIndex,
    payload_status: PayloadStatus,

    pub fn eql(a: ForkChoiceNode, b: ForkChoiceNode) bool {
        return a.block == b.block and a.payload_status == b.payload_status;
    }
};

/// Index of a `ForkChoiceNode` into the per-node arrays: `block * NODES_PER_BLOCK + status`.
pub const NodeId = u32;
pub const NO_NODE: NodeId = std.math.maxInt(NodeId);
/// One node per `PayloadStatus`.
pub const NODES_PER_BLOCK: comptime_int = @typeInfo(PayloadStatus).@"enum".field_names.len;

pub fn nodeId(node: ForkChoiceNode) NodeId {
    return node.block * NODES_PER_BLOCK + @backingInt(node.payload_status);
}

pub fn nodeAt(id: NodeId) ForkChoiceNode {
    return .{ .block = id / NODES_PER_BLOCK, .payload_status = @fromBackingInt(@intCast(id % NODES_PER_BLOCK)) };
}

/// Spec `LatestMessage`.
/// - `slot` is kept for every fork. Before Gloas only its epoch is compared, and
///   `validateOnAttestation` checks that it matches the target epoch.
/// - After `prune` drops the voted block, `block` is `NO_BLOCK`, but `slot` still decides
///   whether a new message replaces this one, as in the spec.
pub const LatestMessage = struct {
    slot: Slot,
    block: BlockIndex,
    payload_present: bool,

    pub const NO_SLOT: Slot = std.math.maxInt(Slot);
    pub const none: LatestMessage = .{ .slot = NO_SLOT, .block = NO_BLOCK, .payload_present = false };

    pub fn isNone(self: LatestMessage) bool {
        return self.slot == NO_SLOT;
    }
};

/// One PTC member's vote on a block (spec `payload_timeliness_vote[root][i]` and
/// `payload_data_availability_vote[root][i]`). `voted` is false where the spec holds `null`.
pub const PtcVote = packed struct(u8) {
    voted: bool = false,
    payload_present: bool = false,
    blob_data_available: bool = false,
    _: u5 = 0,
};

pub const PtcVotes = [preset.PTC_SIZE]PtcVote;

/// PTC positions held by one validator (spec `ptc_indices`).
pub const PtcPositions = struct {
    buffer: [preset.PTC_SIZE]u16 = undefined,
    len: usize = 0,

    pub fn slice(self: *const PtcPositions) []const u16 {
        return self.buffer[0..self.len];
    }
};

/// One payload attestation from a block, resolved to PTC positions but not yet in `ptc_votes`.
const PtcMessage = struct {
    block: BlockIndex,
    positions: std.bit_set.Static(preset.PTC_SIZE),
    payload_present: bool,
    blob_data_available: bool,
};

const PtcMessages = struct {
    items: [preset.MAX_PAYLOAD_ATTESTATIONS]PtcMessage = undefined,
    len: usize = 0,

    fn slice(self: *const PtcMessages) []const PtcMessage {
        return self.items[0..self.len];
    }
};

/// Columns of the block table. Head computation reads `parent`, `slot`, `fork`,
/// `parent_payload_status` and `own_payload` for every block; the rest is read one block at a time.
pub const Block = struct {
    root: Root,
    parent: BlockIndex,
    slot: Slot,
    proposer_index: ValidatorIndex,
    state_root: Root,
    fork: ForkSeq,
    /// Post-state `current_justified_checkpoint`.
    justified_checkpoint: Checkpoint,
    /// Post-state `finalized_checkpoint`.
    finalized_checkpoint: Checkpoint,
    /// Spec `store.unrealized_justifications[root]`.
    unrealized_justified_checkpoint: Checkpoint,
    /// Spec `store.block_timeliness[root]`, indexed by `*_TIMELINESS_INDEX`.
    timely: [2]bool,
    /// Spec `get_parent_payload_status(store, block)`, `.pending` for pre-Gloas blocks.
    parent_payload_status: PayloadStatus,
    /// Gloas `signed_execution_payload_bid.message.block_hash`, zero before Gloas.
    bid_block_hash: Root,
    bid_parent_block_hash: Root,
    /// The block's own payload in `Store.payloads`.
    /// - Before Gloas it is set at import.
    /// - From Gloas it is set when the envelope arrives (spec `root in store.payloads`).
    own_payload: PayloadIndex,
};

/// One delivered payload, shared by every block that delivers it. The engine's verdict
/// belongs to the payload (Gloas `optimistic_payloads` is a set of payload hashes).
pub const Payload = struct {
    hash: Root,
    /// The payload named by `parent_hash`: `NO_PAYLOAD` below the store's root,
    /// `PRE_MERGE_PAYLOAD` for the first payload after the merge.
    parent: PayloadIndex,
    /// Never `.pre_merge`.
    status: ExecutionStatus,
};

/// What `on_block` reads from a block and its post-state. Callers that already have these
/// values (block import, restart from the database) can skip the state.
pub const BlockSummary = struct {
    root: Root,
    parent_root: Root,
    slot: Slot,
    proposer_index: ValidatorIndex,
    state_root: Root,
    fork: ForkSeq,
    /// Post-state `current_justified_checkpoint`.
    justified_checkpoint: Checkpoint,
    /// Post-state `finalized_checkpoint`.
    finalized_checkpoint: Checkpoint,
    /// Spec `compute_pulled_up_tip`: the post-state's checkpoints after `process_justification_and_finalization`.
    unrealized_justified_checkpoint: Checkpoint,
    unrealized_finalized_checkpoint: Checkpoint,
    /// The block's own payload: `body.execution_payload.block_hash` before Gloas, the bid's
    /// `block_hash` from Gloas on, zero before the merge.
    payload_block_hash: Root = constants.ZERO_HASH,
    /// Gloas `signed_execution_payload_bid.message.parent_block_hash`, zero before Gloas.
    bid_parent_block_hash: Root = constants.ZERO_HASH,
    /// The engine's verdict on the block's own payload: `.pre_merge` exactly when
    /// `payload_block_hash` is zero, `.syncing` for Gloas blocks (their payload arrives with
    /// the envelope).
    execution_status: ExecutionStatus,
    /// When the block arrived, in milliseconds into its slot; `record_block_timeliness` checks it.
    /// Null means the store's current time, as in the spec. Pass the arrival time when importing
    /// a block some time after receiving it.
    arrival_ms_into_slot: ?u64 = null,

    /// `root` is the block's hash tree root. `execution_status` is the engine's `newPayload`
    /// verdict, replaced by `.pre_merge` for blocks without a payload and `.syncing` for Gloas blocks.
    pub fn fromBlock(allocator: Allocator, io: std.Io, block: AnyBeaconBlock, root: Root, post_state: *CachedBeaconState, execution_status: ExecutionStatus) !BlockSummary {
        const state = post_state.state;
        var justified: Checkpoint = undefined;
        try state.currentJustifiedCheckpoint(&justified);
        var finalized: Checkpoint = undefined;
        try state.finalizedCheckpoint(&finalized);
        const unrealized = try state_transition.computeUnrealizedCheckpoints(allocator, io, post_state);
        var summary: BlockSummary = .{
            .root = root,
            .parent_root = block.parentRoot().*,
            .slot = block.slot(),
            .proposer_index = block.proposerIndex(),
            .state_root = block.stateRoot().*,
            .fork = block.forkSeq(),
            .justified_checkpoint = justified,
            .finalized_checkpoint = finalized,
            .unrealized_justified_checkpoint = unrealized.justified_checkpoint,
            .unrealized_finalized_checkpoint = unrealized.finalized_checkpoint,
            .execution_status = execution_status,
        };
        if (block.forkSeq().gte(.gloas)) {
            const body = block.beaconBlockBody();
            summary.payload_block_hash = (try body.signedExecutionPayloadBidBlockHash()).*;
            summary.bid_parent_block_hash = (try body.signedExecutionPayloadBidParentBlockHash()).*;
            summary.execution_status = .syncing;
        } else if (block.forkSeq().gte(.bellatrix)) {
            summary.payload_block_hash = (try block.beaconBlockBody().executionPayload()).blockHash().*;
        }
        if (std.mem.eql(u8, &summary.payload_block_hash, &constants.ZERO_HASH)) summary.execution_status = .pre_merge;
        return summary;
    }
};

/// An ancestor of an unfinalized anchor, known only by its root.
/// - Keeps the block tree connected down to the finalized checkpoint.
/// - `slot` may be later than the block's real slot, never earlier.
/// - Its payload is unknown, so payload chains stop at the anchor.
/// - The store accepts a block built on it, but a caller without its state cannot make one.
pub const AnchorAncestor = struct {
    root: Root,
    slot: Slot,
};

/// The finalized block, the justified block and the anchor's parent, plus the checkpoint
/// block and the block before it for the anchor's epoch and the previous epoch.
pub const MAX_ANCHOR_ANCESTORS = 7;

/// Balances of the justified checkpoint state (spec `store.checkpoint_states[store.justified_checkpoint]`).
/// Owned by the store once returned from `StateProvider`.
pub const JustifiedBalances = struct {
    /// `state.validators[i].effective_balance / EFFECTIVE_BALANCE_INCREMENT` for every validator.
    effective_balance_increments: []u16,
    /// Set for validators active in the state's current epoch and not slashed.
    active_unslashed: std.bit_set.Dynamic,

    pub const empty: JustifiedBalances = .{ .effective_balance_increments = &.{}, .active_unslashed = .{} };

    pub fn deinit(self: *JustifiedBalances, allocator: Allocator) void {
        allocator.free(self.effective_balance_increments);
        self.active_unslashed.deinit(allocator);
        self.* = .empty;
    }
};

/// A justified checkpoint with its balances, loaded but not yet installed.
const LoadedBalances = struct {
    checkpoint: Checkpoint,
    balances: JustifiedBalances,
    /// `balances.effective_balance_increments` with inactive and slashed validators set to zero.
    vote_increments: []u16,
    total_increments: u64,

    fn deinit(self: *LoadedBalances, allocator: Allocator) void {
        allocator.free(self.vote_increments);
        self.balances.deinit(allocator);
        self.* = undefined;
    }
};

/// The checkpoints `update_checkpoints` and `update_unrealized_checkpoints` will set, plus
/// any balances the store does not hold yet. Built before the handler's first write.
const CheckpointUpdate = struct {
    justified: Checkpoint,
    finalized: Checkpoint,
    unrealized_justified: Checkpoint,
    unrealized_finalized: Checkpoint,
    justified_balances: ?LoadedBalances = null,
    unrealized_justified_balances: ?LoadedBalances = null,

    fn deinit(self: *CheckpointUpdate, allocator: Allocator) void {
        if (self.justified_balances) |*loaded| loaded.deinit(allocator);
        if (self.unrealized_justified_balances) |*loaded| loaded.deinit(allocator);
        self.* = undefined;
    }
};

/// What the fast confirmation rule reads from one beacon state (spec `balance_source`).
pub const BalanceSource = struct {
    /// `state.validators[i].effective_balance / EFFECTIVE_BALANCE_INCREMENT` for every validator.
    effective_balance_increments: []u16,
    /// Set for validators active in the state's current epoch.
    active: std.bit_set.Dynamic,
    slashed: std.bit_set.Dynamic,

    pub fn deinit(self: *BalanceSource, allocator: Allocator) void {
        allocator.free(self.effective_balance_increments);
        self.active.deinit(allocator);
        self.slashed.deinit(allocator);
        self.* = undefined;
    }
};

/// Everything the fork choice needs from beacon states it does not hold itself.
pub const StateProvider = struct {
    ctx: *anyopaque,
    vtable: *const VTable,

    pub const VTable = struct {
        /// Balances of the state at `checkpoint`, allocated with `allocator`.
        /// - If that state is gone, return the closest state still held instead of failing. A later
        ///   state of the same epoch on the same chain differs only in validators slashed or added
        ///   since the epoch started.
        /// - An error fails the calling operation (`init`, a block import, `updateCheckpoints`) and
        ///   leaves the store unchanged.
        justifiedBalances: *const fn (ctx: *anyopaque, allocator: Allocator, checkpoint: Checkpoint) anyerror!JustifiedBalances,
        /// Members of every beacon committee of `slot` in the state of block `root`, appended to
        /// `out` (spec `is_head_weak`).
        slotCommitteeMembers: *const fn (ctx: *anyopaque, allocator: Allocator, root: Root, slot: Slot, out: *std.ArrayList(ValidatorIndex)) anyerror!void,
        /// Effective balance increments of `validators` in the state of block `root`, written to `out`.
        /// - Only needed when the justified balances zero out slashed and inactive validators.
        /// - `is_head_weak` then calls it for equivocators that read as zero there.
        /// - Leave it null when the justified balances are the spec's raw balances.
        stateBalanceIncrements: ?*const fn (ctx: *anyopaque, allocator: Allocator, root: Root, validators: []const ValidatorIndex, out: []u16) anyerror!void = null,
        /// Fast confirmation only: the state at `checkpoint` (spec `store.checkpoint_states`).
        checkpointBalanceSource: ?*const fn (ctx: *anyopaque, allocator: Allocator, checkpoint: Checkpoint) anyerror!BalanceSource = null,
        /// Fast confirmation only: the state of block `root`, advanced to the start of `epoch`
        /// when it is older (spec `get_pulled_up_head_state`).
        pulledUpBalanceSource: ?*const fn (ctx: *anyopaque, allocator: Allocator, root: Root, epoch: Epoch) anyerror!BalanceSource = null,
    };

    pub fn justifiedBalances(self: StateProvider, allocator: Allocator, checkpoint: Checkpoint) !JustifiedBalances {
        return self.vtable.justifiedBalances(self.ctx, allocator, checkpoint);
    }

    pub fn slotCommitteeMembers(self: StateProvider, allocator: Allocator, root: Root, slot: Slot, out: *std.ArrayList(ValidatorIndex)) !void {
        return self.vtable.slotCommitteeMembers(self.ctx, allocator, root, slot, out);
    }

    /// False when the provider has no `stateBalanceIncrements`.
    pub fn stateBalanceIncrements(self: StateProvider, allocator: Allocator, root: Root, validators: []const ValidatorIndex, out: []u16) !bool {
        const get = self.vtable.stateBalanceIncrements orelse return false;
        try get(self.ctx, allocator, root, validators, out);
        return true;
    }

    pub fn checkpointBalanceSource(self: StateProvider, allocator: Allocator, checkpoint: Checkpoint) !BalanceSource {
        const get = self.vtable.checkpointBalanceSource orelse return error.FastConfirmationUnsupported;
        return get(self.ctx, allocator, checkpoint);
    }

    pub fn pulledUpBalanceSource(self: StateProvider, allocator: Allocator, root: Root, epoch: Epoch) !BalanceSource {
        const get = self.vtable.pulledUpBalanceSource orelse return error.FastConfirmationUnsupported;
        return get(self.ctx, allocator, root, epoch);
    }
};

pub const RootContext = struct {
    pub fn hash(_: RootContext, key: Root) u64 {
        return std.mem.readInt(u64, key[0..8], .little);
    }

    pub fn eql(_: RootContext, a: Root, b: Root) bool {
        return std.mem.eql(u8, &a, &b);
    }
};

pub const RootIndexMap = std.HashMapUnmanaged(Root, BlockIndex, RootContext, 80);
pub const PayloadIndexMap = std.HashMapUnmanaged(Root, PayloadIndex, RootContext, 80);

pub const Store = struct {
    allocator: Allocator,
    config: *const BeaconConfig,
    clock_config: ClockConfig,
    time_ms: u64,
    genesis_time_ms: u64,
    justified_checkpoint: Checkpoint,
    finalized_checkpoint: Checkpoint,
    unrealized_justified_checkpoint: Checkpoint,
    unrealized_finalized_checkpoint: Checkpoint,
    proposer_boost_root: Root,
    equivocating_indices: std.bit_set.Dynamic,
    blocks: std.MultiArrayList(Block),
    index_by_root: RootIndexMap,
    /// Delivered payloads in delivery order, so a payload's parent has a smaller index.
    payloads: std.MultiArrayList(Payload),
    /// Lookup for every payload with a non-zero hash. A zero hash identifies no payload, so a
    /// payload delivered under it belongs to its block alone.
    payload_by_hash: PayloadIndexMap,
    /// Parallel to `blocks`; only meaningful for Gloas blocks.
    ptc_votes: std.ArrayList(PtcVotes),
    /// Dense by validator index: each validator's latest message as an id into `distinct_votes`.
    latest_votes: std.ArrayList(VoteId),
    /// Votes whose slot has not ended yet, one per validator like `latest_votes`. The tick
    /// that ends their slot applies them.
    queued_votes: std.ArrayList(VoteId),
    /// The validators with a queued vote. Few validators attest per slot, so the tick
    /// visits these instead of every entry of `queued_votes`.
    queued_validators: std.bit_set.Dynamic,
    /// Number of set bits in `queued_validators`, so a tick with nothing queued skips the scan.
    queued_count: usize,
    distinct_votes: DistinctVotes,
    justified_balances: JustifiedBalances,
    /// `effective_balance_increments` with inactive and slashed validators zeroed:
    /// the per-validator weight `get_attestation_score` sums.
    justified_vote_increments: []u16,
    /// Sum of `justified_vote_increments` in Gwei (`get_total_balance` of the active unslashed set).
    justified_total_balance: u64,
    /// Balances of `unrealized_justified_checkpoint`, held while it is ahead of
    /// `justified_checkpoint`. Block import loads them, so the epoch start pull-up has nothing to load.
    unrealized_justified_balances: ?LoadedBalances,
    provider: StateProvider,
    head_cache: head_mod.Cache,
    /// Execution status of the parent node the root block extends.
    /// - A post-merge Gloas anchor builds on its bid's parent payload, `.syncing` until the
    ///   engine gives a verdict.
    /// - For any other anchor, the ancestors count as validated.
    /// - `prune` saves the dropped ancestors' derived status here, so a Gloas root's `pending`
    ///   and `empty` nodes keep it.
    root_base_status: ExecutionStatus,
    /// The first blocks of the table are this many `AnchorAncestor`s.
    anchor_ancestor_count: BlockIndex,

    /// Spec `get_forkchoice_store`. `execution_status` is the verdict on the anchor's own
    /// payload: `.valid` at genesis, `.syncing` for a checkpoint the engine has not seen.
    pub fn init(
        allocator: Allocator,
        io: std.Io,
        config: *const BeaconConfig,
        anchor_state: *CachedBeaconState,
        anchor_block: AnyBeaconBlock,
        execution_status: ExecutionStatus,
        provider: StateProvider,
    ) !Store {
        const state = anchor_state.state;
        const state_root = try state.hashTreeRoot();
        if (!std.mem.eql(u8, state_root, anchor_block.stateRoot())) return error.AnchorStateRootMismatch;
        var anchor_root: Root = undefined;
        try anchor_block.hashTreeRoot(&anchor_root);
        var summary = try BlockSummary.fromBlock(allocator, io, anchor_block, anchor_root, anchor_state, execution_status);
        summary.unrealized_justified_checkpoint = summary.justified_checkpoint;
        summary.unrealized_finalized_checkpoint = summary.finalized_checkpoint;
        return initFromSummary(allocator, config, try state.genesisTime(), summary, try state.slot(), provider);
    }

    /// `get_forkchoice_store` from a `BlockSummary` instead of the anchor block and state.
    /// - `anchor.slot` is the anchor block's slot; its checkpoints are the state's realized ones.
    /// - `anchor_state_slot` is the state's slot, later than the block's when the state was
    ///   advanced through empty slots. The store's time starts there.
    /// - The anchor checkpoint uses the first epoch starting at or after the state's slot, since
    ///   `process_slots` to that epoch's start makes the state that epoch's checkpoint state.
    pub fn initFromSummary(
        allocator: Allocator,
        config: *const BeaconConfig,
        genesis_time: u64,
        anchor: BlockSummary,
        anchor_state_slot: Slot,
        provider: StateProvider,
    ) !Store {
        const state_epoch = computeEpochAtSlot(anchor_state_slot);
        const epoch = if (anchor_state_slot == computeStartSlotAtEpoch(state_epoch)) state_epoch else state_epoch + 1;
        const checkpoint: Checkpoint = .{ .epoch = epoch, .root = anchor.root };
        return initAnchored(allocator, config, genesis_time, anchor, anchor_state_slot, &.{}, .{
            .justified = checkpoint,
            .finalized = checkpoint,
            .unrealized_justified = checkpoint,
            .unrealized_finalized = checkpoint,
        }, provider);
    }

    /// A store anchored at a block that is not finalized.
    /// - Unlike `get_forkchoice_store`, it starts from the anchor state's own checkpoints, so the
    ///   anchor can still be reorged and finality moves only with the chain.
    /// - `ancestors` run oldest first, from the finalized block up to the anchor.
    /// - They must include the justified and finalized checkpoint blocks (unless the anchor is
    ///   that block) and any checkpoint the chain can still justify: `get_head` fails once the
    ///   justified block is missing from the store.
    /// - `provider.justifiedBalances` is asked for the justified checkpoint. The caller usually
    ///   lacks that state; the anchor state's balances are the closest substitute.
    /// - `anchor_state_slot` is as in `initFromSummary`.
    /// - The anchor's unrealized checkpoints must equal its realized ones, as in
    ///   `get_forkchoice_store`.
    pub fn initFromUnfinalizedSummary(
        allocator: Allocator,
        config: *const BeaconConfig,
        genesis_time: u64,
        anchor: BlockSummary,
        anchor_state_slot: Slot,
        ancestors: []const AnchorAncestor,
        provider: StateProvider,
    ) !Store {
        // Init loads no unrealized justified balances, but `pullUpCheckpoints` expects them at the epoch start.
        if (!checkpointEql(anchor.unrealized_justified_checkpoint, anchor.justified_checkpoint) or
            !checkpointEql(anchor.unrealized_finalized_checkpoint, anchor.finalized_checkpoint))
        {
            return error.AnchorUnrealizedCheckpointMismatch;
        }
        return initAnchored(allocator, config, genesis_time, anchor, anchor_state_slot, ancestors, .{
            .justified = anchor.justified_checkpoint,
            .finalized = anchor.finalized_checkpoint,
            .unrealized_justified = anchor.unrealized_justified_checkpoint,
            .unrealized_finalized = anchor.unrealized_finalized_checkpoint,
        }, provider);
    }

    const AnchorCheckpoints = struct {
        justified: Checkpoint,
        finalized: Checkpoint,
        unrealized_justified: Checkpoint,
        unrealized_finalized: Checkpoint,
    };

    /// Shared setup of both anchored inits.
    /// - Appends `ancestors` as stand-in blocks, oldest first, after checking roots and slots.
    /// - Appends the anchor block, with a payload row for a post-merge pre-Gloas anchor.
    /// - Checks that the justified and finalized checkpoint blocks are ancestors of the anchor.
    /// - Loads the justified balances.
    fn initAnchored(
        allocator: Allocator,
        config: *const BeaconConfig,
        genesis_time: u64,
        anchor: BlockSummary,
        anchor_state_slot: Slot,
        ancestors: []const AnchorAncestor,
        checkpoints: AnchorCheckpoints,
        provider: StateProvider,
    ) !Store {
        if (anchor_state_slot < anchor.slot) return error.AnchorStateBeforeBlock;
        if (ancestors.len > MAX_ANCHOR_ANCESTORS) return error.TooManyAnchorAncestors;
        try checkCheckpointEpochs(&.{ checkpoints.justified, checkpoints.finalized, checkpoints.unrealized_justified, checkpoints.unrealized_finalized });
        const clock_config = ClockConfig.fromChainConfig(&config.chain, genesis_time);
        try clock_config.validate();
        // Owned by `self` from here on: `self.deinit` is the only cleanup.
        const distinct_votes = try DistinctVotes.init(allocator);
        var self: Store = .{
            .allocator = allocator,
            .config = config,
            .clock_config = clock_config,
            .time_ms = 0,
            .genesis_time_ms = secondsToMilliseconds(genesis_time),
            .justified_checkpoint = checkpoints.justified,
            .finalized_checkpoint = checkpoints.finalized,
            .unrealized_justified_checkpoint = checkpoints.unrealized_justified,
            .unrealized_finalized_checkpoint = checkpoints.unrealized_finalized,
            .proposer_boost_root = constants.ZERO_HASH,
            .equivocating_indices = .{},
            .blocks = .empty,
            .index_by_root = .empty,
            .payloads = .empty,
            .payload_by_hash = .empty,
            .ptc_votes = .empty,
            .latest_votes = .empty,
            .queued_votes = .empty,
            .queued_validators = .{},
            .queued_count = 0,
            .distinct_votes = distinct_votes,
            .justified_balances = .empty,
            .justified_vote_increments = &.{},
            .justified_total_balance = 0,
            .unrealized_justified_balances = null,
            .provider = provider,
            .head_cache = .empty,
            .root_base_status = .pre_merge,
            .anchor_ancestor_count = @intCast(ancestors.len),
        };
        errdefer self.deinit();
        self.time_ms = self.slotStartMs(anchor_state_slot);
        try checkExecutionStatus(&anchor);

        var parent: BlockIndex = NO_BLOCK;
        var parent_fork: ForkSeq = anchor.fork;
        for (ancestors) |ancestor| {
            // The store uses the zero root for "no block", so no ancestor may have it.
            if (std.mem.eql(u8, &ancestor.root, &constants.ZERO_HASH)) return error.InvalidAnchorAncestor;
            if (std.mem.eql(u8, &ancestor.root, &anchor.root) or self.hasBlock(ancestor.root)) return error.InvalidAnchorAncestor;
            if (ancestor.slot >= anchor.slot) return error.InvalidAnchorAncestor;
            if (parent != NO_BLOCK and ancestor.slot <= self.blockSlot(parent)) return error.InvalidAnchorAncestor;
            const fork = config.forkSeq(ancestor.slot);
            const index: BlockIndex = @intCast(self.blocks.len);
            try self.appendBlock(.{
                .root = ancestor.root,
                .parent = parent,
                .slot = ancestor.slot,
                .proposer_index = 0,
                .state_root = constants.ZERO_HASH,
                .fork = fork,
                .justified_checkpoint = checkpoints.justified,
                .finalized_checkpoint = checkpoints.finalized,
                .unrealized_justified_checkpoint = checkpoints.unrealized_justified,
                .timely = .{ false, false },
                .parent_payload_status = anchorLinkStatus(fork, parent_fork, parent),
                .bid_block_hash = constants.ZERO_HASH,
                .bid_parent_block_hash = constants.ZERO_HASH,
                .own_payload = NO_PAYLOAD,
            });
            parent = index;
            parent_fork = fork;
        }

        const gloas_anchor = anchor.fork.gte(.gloas);
        const has_parent_payload = !std.mem.eql(u8, &anchor.bid_parent_block_hash, &constants.ZERO_HASH);
        if (gloas_anchor and anchor.execution_status == .syncing and has_parent_payload) self.root_base_status = .syncing;
        var anchor_payload: PayloadIndex = if (gloas_anchor) NO_PAYLOAD else PRE_MERGE_PAYLOAD;
        if (!gloas_anchor and anchor.execution_status != .pre_merge) {
            try self.reservePayload();
            anchor_payload = self.appendPayloadAssumeCapacity(.{ .hash = anchor.payload_block_hash, .parent = NO_PAYLOAD, .status = anchor.execution_status });
        }
        const anchor_index: BlockIndex = @intCast(self.blocks.len);
        try self.appendBlock(.{
            .root = anchor.root,
            .parent = parent,
            .slot = anchor.slot,
            .proposer_index = anchor.proposer_index,
            .state_root = anchor.state_root,
            .fork = anchor.fork,
            .justified_checkpoint = anchor.justified_checkpoint,
            .finalized_checkpoint = anchor.finalized_checkpoint,
            .unrealized_justified_checkpoint = checkpoints.unrealized_justified,
            .timely = .{ true, true },
            .parent_payload_status = anchorLinkStatus(anchor.fork, parent_fork, parent),
            .bid_block_hash = if (gloas_anchor) anchor.payload_block_hash else constants.ZERO_HASH,
            .bid_parent_block_hash = anchor.bid_parent_block_hash,
            .own_payload = anchor_payload,
        });
        // `get_head` starts from the justified block and `on_block` checks the finalized one.
        for ([_]Checkpoint{ checkpoints.justified, checkpoints.finalized }) |checkpoint| {
            const block = self.getCheckpointBlock(anchor_index, checkpoint.epoch) orelse return error.AnchorCheckpointNotAncestor;
            if (!std.mem.eql(u8, &self.blockRoot(block), &checkpoint.root)) return error.AnchorCheckpointNotAncestor;
        }
        self.installJustifiedBalances(try self.loadJustifiedBalances(self.justified_checkpoint));
        return self;
    }

    /// The node of `parent` that an anchor block or one of its ancestors extends. An ancestor's
    /// payload is unknown, so a Gloas block extends the parent's `.empty` node, which always exists.
    fn anchorLinkStatus(fork: ForkSeq, parent_fork: ForkSeq, parent: BlockIndex) PayloadStatus {
        if (parent == NO_BLOCK) return .pending;
        return if (fork.gte(.gloas) and parent_fork.gte(.gloas)) .empty else .pending;
    }

    pub fn deinit(self: *Store) void {
        self.head_cache.deinit(self.allocator);
        if (self.unrealized_justified_balances) |*loaded| loaded.deinit(self.allocator);
        self.allocator.free(self.justified_vote_increments);
        self.justified_balances.deinit(self.allocator);
        self.latest_votes.deinit(self.allocator);
        self.queued_votes.deinit(self.allocator);
        self.queued_validators.deinit(self.allocator);
        self.distinct_votes.deinit(self.allocator);
        self.ptc_votes.deinit(self.allocator);
        self.payload_by_hash.deinit(self.allocator);
        self.payloads.deinit(self.allocator);
        self.index_by_root.deinit(self.allocator);
        self.blocks.deinit(self.allocator);
        self.equivocating_indices.deinit(self.allocator);
        self.* = undefined;
    }

    // --- time -------------------------------------------------------------------------

    /// Spec `get_current_slot`.
    pub fn currentSlot(self: *const Store) Slot {
        return slot_math.slotAtMs(self.clock_config, self.time_ms).?;
    }

    /// Spec `compute_time_at_slot_ms`.
    pub fn slotStartMs(self: *const Store, slot: Slot) u64 {
        return slot_math.slotStartMs(self.clock_config, slot);
    }

    /// Spec `get_current_store_epoch`.
    pub fn currentEpoch(self: *const Store) Epoch {
        return computeEpochAtSlot(self.currentSlot());
    }

    /// Spec `get_time_into_slot_ms`.
    pub fn timeIntoSlotMs(self: *const Store) u64 {
        return self.time_ms - self.slotStartMs(self.currentSlot());
    }

    /// Spec `get_slot_component_duration_ms` for the fork of the current slot.
    pub fn slotComponentDurationMs(self: *const Store, basis_points: u64) u64 {
        const fork = self.config.forkSeq(self.currentSlot());
        return self.config.getSlotComponentDurationMs(fork, basis_points);
    }

    /// Spec `get_attestation_due_ms`.
    pub fn attestationDueMs(self: *const Store) u64 {
        const fork = self.config.forkSeq(self.currentSlot());
        const bps = if (fork.gte(.gloas)) self.config.chain.ATTESTATION_DUE_BPS_GLOAS else self.config.chain.ATTESTATION_DUE_BPS;
        return self.slotComponentDurationMs(bps);
    }

    /// Spec `get_payload_attestation_due_ms`.
    pub fn payloadAttestationDueMs(self: *const Store) u64 {
        return self.slotComponentDurationMs(self.config.chain.PAYLOAD_ATTESTATION_DUE_BPS);
    }

    /// Spec `get_proposer_reorg_cutoff_ms`.
    pub fn proposerReorgCutoffMs(self: *const Store) u64 {
        return self.slotComponentDurationMs(self.config.chain.PROPOSER_REORG_CUTOFF_BPS);
    }

    /// Whether the Gloas fork choice rules apply to the store right now.
    pub fn isGloas(self: *const Store) bool {
        return self.config.forkSeq(self.currentSlot()).gte(.gloas);
    }

    // --- block table ------------------------------------------------------------------

    pub fn blockIndex(self: *const Store, root: Root) ?BlockIndex {
        return self.index_by_root.get(root);
    }

    /// Spec `root in store.blocks`.
    pub fn hasBlock(self: *const Store, root: Root) bool {
        return self.index_by_root.contains(root);
    }

    pub fn blockCount(self: *const Store) usize {
        return self.blocks.len;
    }

    pub fn blockRoot(self: *const Store, index: BlockIndex) Root {
        return self.blocks.items(.root)[index];
    }

    pub fn blockSlot(self: *const Store, index: BlockIndex) Slot {
        return self.blocks.items(.slot)[index];
    }

    fn appendBlock(self: *Store, block: Block) !void {
        try self.reserveBlock();
        self.appendBlockAssumeCapacity(block);
    }

    fn reserveBlock(self: *Store) !void {
        if (self.blocks.len >= NO_BLOCK) return error.TooManyBlocks;
        try self.blocks.ensureUnusedCapacity(self.allocator, 1);
        try self.ptc_votes.ensureUnusedCapacity(self.allocator, 1);
        try self.index_by_root.ensureUnusedCapacity(self.allocator, 1);
    }

    fn reservePayload(self: *Store) !void {
        try self.payloads.ensureUnusedCapacity(self.allocator, 1);
        try self.payload_by_hash.ensureUnusedCapacity(self.allocator, 1);
    }

    fn appendPayloadAssumeCapacity(self: *Store, payload: Payload) PayloadIndex {
        const index: PayloadIndex = @intCast(self.payloads.len);
        // Every payload is delivered by its own block, so payloads never outnumber blocks.
        std.debug.assert(index <= self.blocks.len);
        std.debug.assert(index < PRE_MERGE_PAYLOAD);
        std.debug.assert(payload.parent >= PRE_MERGE_PAYLOAD or payload.parent < index);
        std.debug.assert(payload.status != .pre_merge);
        self.payloads.appendAssumeCapacity(payload);
        if (!std.mem.eql(u8, &payload.hash, &constants.ZERO_HASH)) {
            self.payload_by_hash.putAssumeCapacityNoClobber(payload.hash, index);
        }
        return index;
    }

    fn appendBlockAssumeCapacity(self: *Store, block: Block) void {
        const index: BlockIndex = @intCast(self.blocks.len);
        self.index_by_root.putAssumeCapacityNoClobber(block.root, index);
        self.blocks.appendAssumeCapacity(block);
        self.ptc_votes.appendAssumeCapacity(@splat(.{}));
        self.head_cache.dirty = true;
    }

    /// The node a pre-Gloas caller means by "the block": `.pending` for every block.
    pub fn pendingNode(index: BlockIndex) ForkChoiceNode {
        return .{ .block = index, .payload_status = .pending };
    }

    /// Spec `get_ancestor`. Follows parent links to the first block at or below `slot`. Null when
    /// that block is older than the store's first block.
    pub fn getAncestor(self: *const Store, node: ForkChoiceNode, slot: Slot) ?ForkChoiceNode {
        const slots = self.blocks.items(.slot);
        const parents = self.blocks.items(.parent);
        const parent_statuses = self.blocks.items(.parent_payload_status);
        var current = node;
        while (slots[current.block] > slot) {
            const parent = parents[current.block];
            if (parent == NO_BLOCK) return null;
            const parent_status = parent_statuses[current.block];
            current = .{ .block = parent, .payload_status = parent_status };
        }
        return current;
    }

    /// Spec `is_ancestor`.
    pub fn isAncestor(self: *const Store, node: ForkChoiceNode, ancestor: ForkChoiceNode) bool {
        const node_ancestor = self.getAncestor(node, self.blockSlot(ancestor.block)) orelse return false;
        if (node_ancestor.block != ancestor.block) return false;
        return node_ancestor.payload_status == ancestor.payload_status or ancestor.payload_status == .pending;
    }

    /// Spec `get_checkpoint_block`, null when the checkpoint block is older than the store.
    pub fn getCheckpointBlock(self: *const Store, index: BlockIndex, epoch: Epoch) ?BlockIndex {
        const node = self.getAncestor(pendingNode(index), computeStartSlotAtEpoch(epoch)) orelse return null;
        return node.block;
    }

    /// Spec `get_shuffling_dependent_root`, null when the dependent block is older than the store.
    pub fn getShufflingDependentRoot(self: *const Store, index: BlockIndex, epoch: Epoch) ?Root {
        const node = self.getAncestor(pendingNode(index), computeShufflingDependentSlot(epoch)) orelse return null;
        return self.blockRoot(node.block);
    }

    // --- checkpoints ------------------------------------------------------------------

    /// Spec `update_checkpoints`.
    pub fn updateCheckpoints(self: *Store, justified: Checkpoint, finalized: Checkpoint) !void {
        var update = try self.prepareCheckpoints(justified, finalized, self.unrealized_justified_checkpoint, self.unrealized_finalized_checkpoint);
        defer update.deinit(self.allocator);
        self.commitCheckpoints(&update);
    }

    /// The fallible half of `update_checkpoints` followed by `update_unrealized_checkpoints`.
    /// - Loads balances for a newer justified checkpoint, and for a newer unrealized one that
    ///   stays ahead of it, unless the store already holds them.
    /// - Writes nothing, so handlers call it before their first write.
    fn prepareCheckpoints(
        self: *const Store,
        justified: Checkpoint,
        finalized: Checkpoint,
        unrealized_justified: Checkpoint,
        unrealized_finalized: Checkpoint,
    ) !CheckpointUpdate {
        try checkCheckpointEpochs(&.{ justified, finalized, unrealized_justified, unrealized_finalized });
        var update: CheckpointUpdate = .{
            .justified = newerCheckpoint(self.justified_checkpoint, justified),
            .finalized = newerCheckpoint(self.finalized_checkpoint, finalized),
            .unrealized_justified = newerCheckpoint(self.unrealized_justified_checkpoint, unrealized_justified),
            .unrealized_finalized = newerCheckpoint(self.unrealized_finalized_checkpoint, unrealized_finalized),
        };
        errdefer update.deinit(self.allocator);
        if (update.justified.epoch > self.justified_checkpoint.epoch and !self.holdsUnrealizedBalances(update.justified)) {
            update.justified_balances = try self.loadJustifiedBalances(update.justified);
        }
        if (update.unrealized_justified.epoch > update.justified.epoch and !self.holdsUnrealizedBalances(update.unrealized_justified)) {
            update.unrealized_justified_balances = try self.loadJustifiedBalances(update.unrealized_justified);
        }
        return update;
    }

    fn holdsUnrealizedBalances(self: *const Store, checkpoint: Checkpoint) bool {
        const held = self.unrealized_justified_balances orelse return false;
        return checkpointEql(held.checkpoint, checkpoint);
    }

    /// Moves the balances out of `update`, which stays safe to `deinit`. Balances missing from
    /// `update` come from `unrealized_justified_balances`.
    fn commitCheckpoints(self: *Store, update: *CheckpointUpdate) void {
        var held = self.unrealized_justified_balances;
        self.unrealized_justified_balances = null;
        if (update.justified.epoch > self.justified_checkpoint.epoch) {
            if (update.justified_balances) |loaded| {
                self.installJustifiedBalances(loaded);
                update.justified_balances = null;
            } else {
                std.debug.assert(checkpointEql(held.?.checkpoint, update.justified));
                self.installJustifiedBalances(held.?);
                held = null;
            }
        }
        if (update.finalized.epoch > self.finalized_checkpoint.epoch) {
            self.finalized_checkpoint = update.finalized;
            self.head_cache.dirty = true;
        }
        self.unrealized_justified_checkpoint = update.unrealized_justified;
        self.unrealized_finalized_checkpoint = update.unrealized_finalized;
        if (update.unrealized_justified.epoch > self.justified_checkpoint.epoch) {
            if (update.unrealized_justified_balances) |loaded| {
                self.unrealized_justified_balances = loaded;
                update.unrealized_justified_balances = null;
            } else {
                std.debug.assert(checkpointEql(held.?.checkpoint, update.unrealized_justified));
                self.unrealized_justified_balances = held;
                held = null;
            }
        }
        if (held) |*stale| stale.deinit(self.allocator);
        if (self.unrealized_justified_balances) |kept| {
            std.debug.assert(checkpointEql(kept.checkpoint, self.unrealized_justified_checkpoint));
        }
    }

    /// Spec `update_checkpoints` with the unrealized checkpoints, run at an epoch start. Their
    /// balances are already held, so this cannot fail.
    fn pullUpCheckpoints(self: *Store) void {
        if (self.unrealized_justified_checkpoint.epoch > self.justified_checkpoint.epoch) {
            const held = self.unrealized_justified_balances.?;
            std.debug.assert(checkpointEql(held.checkpoint, self.unrealized_justified_checkpoint));
            self.unrealized_justified_balances = null;
            self.installJustifiedBalances(held);
        }
        if (self.unrealized_finalized_checkpoint.epoch > self.finalized_checkpoint.epoch) {
            self.finalized_checkpoint = self.unrealized_finalized_checkpoint;
            self.head_cache.dirty = true;
        }
    }

    fn loadJustifiedBalances(self: *const Store, checkpoint: Checkpoint) !LoadedBalances {
        var balances = try self.provider.justifiedBalances(self.allocator, checkpoint);
        errdefer balances.deinit(self.allocator);
        const increments = balances.effective_balance_increments;
        const vote_increments = try self.allocator.alloc(u16, increments.len);
        var total: u64 = 0;
        for (increments, vote_increments, 0..) |increment, *out, i| {
            const active = i < balances.active_unslashed.bit_length and balances.active_unslashed.isSet(i);
            out.* = if (active) increment else 0;
            total += out.*;
        }
        return .{ .checkpoint = checkpoint, .balances = balances, .vote_increments = vote_increments, .total_increments = total };
    }

    /// Takes ownership of `loaded`.
    fn installJustifiedBalances(self: *Store, loaded: LoadedBalances) void {
        self.head_cache.applyBalanceChange(self.distinct_votes.nodes.items, self.justified_vote_increments, loaded.vote_increments);
        self.justified_balances.deinit(self.allocator);
        self.allocator.free(self.justified_vote_increments);
        self.justified_balances = loaded.balances;
        self.justified_vote_increments = loaded.vote_increments;
        self.justified_total_balance = loaded.total_increments * preset.EFFECTIVE_BALANCE_INCREMENT;
        self.justified_checkpoint = loaded.checkpoint;
        self.head_cache.dirty = true;
    }

    /// Spec `calculate_committee_fraction` over the justified checkpoint state.
    pub fn committeeFraction(self: *const Store, committee_percent: u64) u64 {
        const committee_weight = self.justified_total_balance / preset.SLOTS_PER_EPOCH;
        return (committee_weight * committee_percent) / 100;
    }

    /// Spec `get_proposer_score`.
    pub fn proposerScore(self: *const Store) u64 {
        return self.committeeFraction(self.config.chain.PROPOSER_SCORE_BOOST);
    }

    // --- on_tick ----------------------------------------------------------------------

    /// Spec `on_tick`. Fails only before genesis: the epoch start pulls up balances that block
    /// import already loaded.
    pub fn onTick(self: *Store, time_ms: u64) error{PreGenesisTime}!void {
        if (time_ms < self.genesis_time_ms) return error.PreGenesisTime;
        const tick_slot = slot_math.slotAtMs(self.clock_config, time_ms).?;
        while (self.currentSlot() < tick_slot) {
            const next_slot = self.currentSlot() + 1;
            self.onTickPerSlot(self.slotStartMs(next_slot));
        }
        self.onTickPerSlot(time_ms);
    }

    /// Spec `on_tick_per_slot`.
    fn onTickPerSlot(self: *Store, time_ms: u64) void {
        const previous_slot = self.currentSlot();
        self.time_ms = time_ms;
        self.head_cache.dirty = true;
        const current_slot = self.currentSlot();
        if (current_slot > previous_slot) {
            self.proposer_boost_root = constants.ZERO_HASH;
        }
        if (current_slot > previous_slot and computeSlotsSinceEpochStart(current_slot) == 0) {
            self.pullUpCheckpoints();
        }
        if (current_slot > previous_slot) self.drainQueuedMessages(current_slot);
    }

    // --- on_block ---------------------------------------------------------------------

    /// The `on_block` checks that come before `state_transition`. Callers run this before paying
    /// for the transition; `onBlock` runs it again.
    pub fn validateBlock(self: *const Store, block: AnyBeaconBlock, block_root: Root) Error!void {
        var summary: BlockSummary = .{
            .root = block_root,
            .parent_root = block.parentRoot().*,
            .slot = block.slot(),
            .proposer_index = block.proposerIndex(),
            .state_root = block.stateRoot().*,
            .fork = block.forkSeq(),
            .justified_checkpoint = undefined,
            .finalized_checkpoint = undefined,
            .unrealized_justified_checkpoint = undefined,
            .unrealized_finalized_checkpoint = undefined,
            .execution_status = undefined,
        };
        if (block.forkSeq().gte(.gloas)) {
            const body = block.beaconBlockBody();
            summary.bid_parent_block_hash = (body.signedExecutionPayloadBidParentBlockHash() catch return error.UnknownParent).*;
        }
        try self.validateSummary(&summary);
    }

    /// A zero payload hash means no payload: before the merge, or a Gloas anchor with an empty
    /// bid. A Gloas block with a bid is `.syncing` until its envelope arrives.
    fn checkExecutionStatus(summary: *const BlockSummary) Error!void {
        const no_payload = std.mem.eql(u8, &summary.payload_block_hash, &constants.ZERO_HASH);
        if (no_payload != (summary.execution_status == .pre_merge)) return error.ExecutionStatusMismatch;
        if (summary.fork.gte(.gloas) and !no_payload and summary.execution_status != .syncing) return error.ExecutionStatusMismatch;
        if (summary.execution_status == .invalid) return error.ExecutionStatusMismatch;
    }

    fn validateSummary(self: *const Store, summary: *const BlockSummary) Error!void {
        if (self.hasBlock(summary.root)) return;
        const parent = self.blockIndex(summary.parent_root) orelse return error.UnknownParent;
        if (self.parentPayloadStatus(summary, parent) == .full and !self.isPayloadVerified(parent)) {
            return error.ParentPayloadNotVerified;
        }
        if (self.currentSlot() < summary.slot) return error.FutureBlock;
        const finalized_slot = computeStartSlotAtEpoch(self.finalized_checkpoint.epoch);
        if (summary.slot <= finalized_slot) return error.BlockBeforeFinalizedSlot;
        const finalized_block = self.getCheckpointBlock(parent, self.finalized_checkpoint.epoch) orelse return error.NotFinalizedDescendant;
        if (!std.mem.eql(u8, &self.blockRoot(finalized_block), &self.finalized_checkpoint.root)) {
            return error.NotFinalizedDescendant;
        }
    }

    /// Spec `on_block` after `state_transition`.
    /// - `post_state` is the block's post-state, already validated by the caller. The store reads
    ///   it and does not keep it.
    /// - `execution_status` is the engine's verdict on the block's payload (see
    ///   `BlockSummary.fromBlock`).
    /// - A block with an `.invalid` payload never enters the store; report it with
    ///   `onPayloadInvalid` from its parent instead.
    pub fn onBlock(self: *Store, io: std.Io, block: AnyBeaconBlock, block_root: Root, post_state: *CachedBeaconState, execution_status: ExecutionStatus) !void {
        if (self.hasBlock(block_root)) return;
        try self.validateBlock(block, block_root);
        const summary = try BlockSummary.fromBlock(self.allocator, io, block, block_root, post_state, execution_status);
        var ptc_messages: PtcMessages = .{};
        if (block.forkSeq().gte(.gloas)) try self.indexPtcMessages(block, post_state, &ptc_messages);
        try self.importBlock(&summary, ptc_messages.slice());
    }

    /// Spec `on_block` from a `BlockSummary`.
    /// - Payload attestations are not included; pass them to `onPayloadAttestationMessage`.
    /// - A block whose parent node has an invalidated payload in its chain is rejected.
    /// - A `.valid` payload also validates every not yet validated payload below it.
    pub fn onBlockSummary(self: *Store, summary: BlockSummary) !void {
        if (self.hasBlock(summary.root)) return;
        try self.validateSummary(&summary);
        try self.importBlock(&summary, &.{});
    }

    /// Writes a block that passed `validateSummary` into the store.
    /// - Rejects the block when its parent node's payload chain is invalid.
    /// - Finds the payload row the block delivers again, or reserves a new one (pre-Gloas blocks
    ///   deliver their payload at import).
    /// - Loads checkpoint balances and reserves memory before the first write.
    /// - A `.valid` payload validates every not yet validated payload below it.
    /// - Appends the block and its PTC votes, records timeliness and proposer boost, then
    ///   commits the checkpoints.
    /// - A failed import leaves the store unchanged, so a retry is not skipped as a known block.
    fn importBlock(self: *Store, summary: *const BlockSummary, ptc_messages: []const PtcMessage) !void {
        try checkExecutionStatus(summary);
        const parent = self.blockIndex(summary.parent_root).?;

        const parent_node: ForkChoiceNode = .{ .block = parent, .payload_status = self.parentPayloadStatus(summary, parent) };
        const head = self.getHead() catch |err| {
            // `getHead` derives every execution status before it fails on an invalid justified payload.
            if (err == error.InvalidJustifiedPayload and head_mod.execution(self, parent_node) == .invalid) return error.ParentPayloadInvalid;
            return err;
        };
        if (head_mod.execution(self, parent_node) == .invalid) return error.ParentPayloadInvalid;

        const parent_payload = self.nearestPayload(parent_node);
        const delivers = summary.fork.lt(.gloas) and summary.execution_status != .pre_merge;
        const delivered = if (delivers) self.payloadIndex(&summary.payload_block_hash) else null;
        if (delivered) |payload| try self.checkRedelivery(payload, parent_payload);

        // Spec `update_checkpoints` for the block, then `compute_pulled_up_tip`, which runs
        // `update_unrealized_checkpoints` and, for a block from a past epoch, `update_checkpoints`
        // again. Only the combined result needs balances.
        var justified = summary.justified_checkpoint;
        var finalized = summary.finalized_checkpoint;
        if (computeEpochAtSlot(summary.slot) < self.currentEpoch()) {
            justified = newerCheckpoint(justified, summary.unrealized_justified_checkpoint);
            finalized = newerCheckpoint(finalized, summary.unrealized_finalized_checkpoint);
        }
        var checkpoints = try self.prepareCheckpoints(justified, finalized, summary.unrealized_justified_checkpoint, summary.unrealized_finalized_checkpoint);
        defer checkpoints.deinit(self.allocator);

        try self.reserveBlock();
        if (delivers and delivered == null) try self.reservePayload();
        if (summary.execution_status == .valid) try self.markChainValid(parent_payload);

        var own_payload: PayloadIndex = if (summary.fork.lt(.gloas)) PRE_MERGE_PAYLOAD else NO_PAYLOAD;
        if (delivers) {
            own_payload = delivered orelse self.appendPayloadAssumeCapacity(.{
                .hash = summary.payload_block_hash,
                .parent = parent_payload,
                .status = summary.execution_status,
            });
            if (summary.execution_status == .valid) self.payloads.items(.status)[own_payload] = .valid;
        }

        const index: BlockIndex = @intCast(self.blocks.len);
        self.appendBlockAssumeCapacity(.{
            .root = summary.root,
            .parent = parent,
            .slot = summary.slot,
            .proposer_index = summary.proposer_index,
            .state_root = summary.state_root,
            .fork = summary.fork,
            .justified_checkpoint = summary.justified_checkpoint,
            .finalized_checkpoint = summary.finalized_checkpoint,
            .unrealized_justified_checkpoint = summary.unrealized_justified_checkpoint,
            .timely = .{ false, false },
            .parent_payload_status = parent_node.payload_status,
            .bid_block_hash = if (summary.fork.gte(.gloas)) summary.payload_block_hash else constants.ZERO_HASH,
            .bid_parent_block_hash = summary.bid_parent_block_hash,
            .own_payload = own_payload,
        });
        for (ptc_messages) |*message| {
            const votes = &self.ptc_votes.items[message.block];
            var positions = message.positions.iterator(.{});
            while (positions.next()) |position| {
                votes[position] = .{ .voted = true, .payload_present = message.payload_present, .blob_data_available = message.blob_data_available };
            }
        }
        self.recordBlockTimeliness(index, summary.arrival_ms_into_slot orelse self.timeIntoSlotMs());
        self.updateProposerBoostRoot(head.block, index);
        self.commitCheckpoints(&checkpoints);
    }

    /// Spec `get_parent_payload_status`; `.pending` when either side predates Gloas.
    fn parentPayloadStatus(self: *const Store, summary: *const BlockSummary, parent: BlockIndex) PayloadStatus {
        if (summary.fork.lt(.gloas) or self.blocks.items(.fork)[parent].lt(.gloas)) return .pending;
        const parent_bid_block_hash = self.blocks.items(.bid_block_hash)[parent];
        return if (std.mem.eql(u8, &summary.bid_parent_block_hash, &parent_bid_block_hash)) .full else .empty;
    }

    /// Spec `record_block_timeliness`.
    fn recordBlockTimeliness(self: *Store, index: BlockIndex, time_into_slot_ms: u64) void {
        const is_current_slot = self.currentSlot() == self.blockSlot(index);
        self.blocks.items(.timely)[index] = .{
            is_current_slot and time_into_slot_ms < self.attestationDueMs(),
            is_current_slot and time_into_slot_ms < self.payloadAttestationDueMs(),
        };
    }

    /// Spec `update_proposer_boost_root`.
    fn updateProposerBoostRoot(self: *Store, head: BlockIndex, index: BlockIndex) void {
        const is_first_block = std.mem.eql(u8, &self.proposer_boost_root, &constants.ZERO_HASH);
        const is_timely = self.blocks.items(.timely)[index][ATTESTATION_TIMELINESS_INDEX];
        const epoch = self.currentEpoch();
        const head_dependent_root = self.getShufflingDependentRoot(head, epoch);
        const block_dependent_root = self.getShufflingDependentRoot(index, epoch);
        // Both are null when the dependent slot is older than the store's first block,
        // and then both chains share the dependent block.
        const is_same_dependent_root = if (head_dependent_root) |head_root|
            if (block_dependent_root) |block_root| std.mem.eql(u8, &head_root, &block_root) else false
        else
            block_dependent_root == null;
        if (is_timely and is_first_block and is_same_dependent_root) {
            self.proposer_boost_root = self.blockRoot(index);
            self.head_cache.dirty = true;
        }
    }

    /// Spec `notify_ptc_messages` without the writes: resolves the block's payload attestations
    /// to PTC positions with its post-state. `importBlock` writes the votes.
    fn indexPtcMessages(self: *const Store, block: AnyBeaconBlock, post_state: *CachedBeaconState, out: *PtcMessages) !void {
        if (try post_state.state.slot() == 0) return;
        switch (block.forkSeq()) {
            inline .gloas, .heze => |fork| {
                const typed = block.castToFork(.full, fork);
                const state = post_state.state.castToFork(fork);
                const payload_attestations = typed.body().inner.payload_attestations.items;
                std.debug.assert(out.len == 0);
                std.debug.assert(payload_attestations.len <= out.items.len);
                for (payload_attestations) |*payload_attestation| {
                    const data = &payload_attestation.data;
                    var ptc: ForkTypes(fork).PayloadTimelinessCommittee.Type = undefined;
                    try state_transition.getPayloadTimelinessCommittee(fork, self.config, state, data.slot, &ptc, null);
                    var message: PtcMessage = .{
                        .block = undefined,
                        .positions = .empty,
                        .payload_present = data.payload_present,
                        .blob_data_available = data.blob_data_available,
                    };
                    for (ptc, 0..) |validator_index, i| {
                        if (!try payload_attestation.aggregation_bits.get(i)) continue;
                        // Spec `on_payload_attestation_message` votes at every position the
                        // validator holds, not only the attested bit.
                        var positions: PtcPositions = .{};
                        try self.validatePayloadAttestationMessage(data, validator_index, &ptc, true, &positions);
                        for (positions.slice()) |position| message.positions.set(position);
                    }
                    if (message.positions.count() == 0) continue;
                    message.block = self.blockIndex(data.beacon_block_root).?;
                    out.items[out.len] = message;
                    out.len += 1;
                }
            },
            else => unreachable,
        }
    }

    // --- on_attestation ---------------------------------------------------------------

    /// Spec `validate_on_attestation` without its last check; `onAttestation` handles that case by queueing the vote.
    pub fn validateOnAttestation(self: *const Store, data: *const AttestationData, is_from_block: bool) Error!void {
        const target = data.target;
        if (!is_from_block) {
            const current_epoch = self.currentEpoch();
            const previous_epoch = current_epoch -| 1;
            if (target.epoch != current_epoch and target.epoch != previous_epoch) {
                return error.AttestationTargetEpochNotCurrentOrPrevious;
            }
        }
        if (target.epoch != computeEpochAtSlot(data.slot)) return error.AttestationTargetEpochSlotMismatch;
        if (!self.hasBlock(target.root)) return error.UnknownAttestationTarget;
        const block = self.blockIndex(data.beacon_block_root) orelse return error.UnknownAttestationBlock;
        const block_slot = self.blockSlot(block);
        if (block_slot > data.slot) return error.AttestationForFutureBlock;
        if (self.config.forkSeq(data.slot).gte(.gloas)) {
            if (data.index != 0 and data.index != 1) return error.InvalidAttestationIndex;
            if (block_slot == data.slot and data.index != 0) return error.SameSlotFullVote;
            // A pre-Gloas block carries its own payload
            const payload_known = self.blocks.items(.fork)[block].lt(.gloas) or self.isPayloadVerified(block);
            if (data.index == 1 and !payload_known) return error.AttestationPayloadNotVerified;
        }
        const checkpoint_block = self.getCheckpointBlock(block, target.epoch) orelse return error.AttestationTargetNotInChain;
        if (!std.mem.eql(u8, &self.blockRoot(checkpoint_block), &target.root)) return error.AttestationTargetNotInChain;
    }

    /// Spec `on_attestation` for an attestation the caller already indexed and verified against
    /// the target checkpoint state. A vote whose slot has not ended is queued until the tick that
    /// ends it.
    pub fn onAttestation(self: *Store, attestation: AnyIndexedAttestation, is_from_block: bool) !void {
        const data = attestation.attestationData();
        return self.onAttestationData(&data, attestation.attestingIndices(), is_from_block);
    }

    /// `onAttestation` from the attestation's data and its attesting indices.
    pub fn onAttestationData(self: *Store, data: *const AttestationData, indices: []const ValidatorIndex, is_from_block: bool) !void {
        try self.validateOnAttestation(data, is_from_block);
        const block = self.blockIndex(data.beacon_block_root).?;
        const message: LatestMessage = .{
            .slot = data.slot,
            .block = block,
            .payload_present = self.config.forkSeq(data.slot).gte(.gloas) and data.index == 1,
        };
        const queue = self.currentSlot() < data.slot + 1;
        try self.ensureValidatorSlots(&self.latest_votes, indices);
        if (queue) {
            try self.ensureValidatorSlots(&self.queued_votes, indices);
            try self.queued_validators.resize(self.allocator, self.queued_votes.items.len, false);
        }
        const id = try self.internVote(message);
        if (queue) return self.queueVotes(indices, id, message);
        for (indices) |index| self.applyVote(index, id, message);
    }

    fn ensureValidatorSlots(self: *Store, list: *std.ArrayList(VoteId), attesting_indices: []const ValidatorIndex) !void {
        var max_index: usize = 0;
        for (attesting_indices) |index| max_index = @max(max_index, index);
        if (max_index >= list.items.len) {
            try list.appendNTimes(self.allocator, NO_VOTE, max_index + 1 - list.items.len);
        }
    }

    /// The id of `message` in `distinct_votes`, compacting the table first when it has grown.
    fn internVote(self: *Store, message: LatestMessage) !VoteId {
        if (self.distinct_votes.needsCompaction()) {
            try self.distinct_votes.compact(self.allocator, &.{ self.latest_votes.items, self.queued_votes.items, self.head_cache.applied_votes.items });
        }
        return self.distinct_votes.getOrInsert(self.allocator, message, nodeId(head_mod.supportedNode(self, message)));
    }

    /// The replacement rule of spec `update_latest_messages` for one validator.
    /// - Before Gloas a later target epoch wins; from Gloas a later slot wins.
    /// - `validateOnAttestation` already checked that `message.slot` is in the target epoch.
    fn applyVote(self: *Store, index: ValidatorIndex, id: VoteId, message: LatestMessage) void {
        if (self.isEquivocating(index)) return;
        const current_id = &self.latest_votes.items[index];
        const current = self.distinct_votes.messages.items[current_id.*];
        const newer = current_id.* == NO_VOTE or
            (if (self.config.forkSeq(message.slot).gte(.gloas)) message.slot > current.slot else computeEpochAtSlot(message.slot) > computeEpochAtSlot(current.slot));
        if (newer) {
            current_id.* = id;
            self.head_cache.markVoteChanged(index);
        }
    }

    /// Holds a vote until its slot ends. Within a slot the first vote wins, as applying them in
    /// order would; a vote for a later slot replaces an earlier one.
    fn queueVotes(self: *Store, attesting_indices: []const ValidatorIndex, id: VoteId, message: LatestMessage) void {
        const messages = self.distinct_votes.messages.items;
        for (attesting_indices) |index| {
            if (self.isEquivocating(index)) continue;
            const queued = &self.queued_votes.items[index];
            if (queued.* == NO_VOTE) {
                self.queued_validators.set(index);
                self.queued_count += 1;
                queued.* = id;
            } else if (message.slot > messages[queued.*].slot) {
                queued.* = id;
            }
        }
    }

    /// Applies the queued votes whose slot has ended.
    fn drainQueuedMessages(self: *Store, current_slot: Slot) void {
        const queued = self.queued_votes.items;
        std.debug.assert(queued.len <= self.latest_votes.items.len);
        var validators = self.queued_validators.iterator(.{});
        // Stops at the last queued validator instead of scanning the empty words after it.
        for (0..self.queued_count) |_| {
            const index = validators.next().?;
            const id = &queued[index];
            std.debug.assert(id.* != NO_VOTE);
            const message = self.distinct_votes.messages.items[id.*];
            if (message.slot >= current_slot) continue;
            self.applyVote(index, id.*, message);
            id.* = NO_VOTE;
            self.queued_validators.unset(index);
            self.queued_count -= 1;
        }
    }

    /// Validators with a vote waiting for its slot to end.
    pub fn queuedVoteCount(self: *const Store) usize {
        return self.queued_count;
    }

    pub fn latestMessage(self: *const Store, validator_index: ValidatorIndex) ?LatestMessage {
        if (validator_index >= self.latest_votes.items.len) return null;
        const id = self.latest_votes.items[validator_index];
        return if (id == NO_VOTE) null else self.distinct_votes.messages.items[id];
    }

    // --- on_attester_slashing ---------------------------------------------------------

    /// Spec `on_attester_slashing` for a slashing whose indexed attestations the caller
    /// verified against the justified checkpoint state.
    pub fn onAttesterSlashing(self: *Store, slashing: AnyAttesterSlashing) !void {
        const data_1, const data_2 = switch (slashing) {
            inline else => |s| .{ &s.attestation_1.data, &s.attestation_2.data },
        };
        return self.onAttesterSlashingData(data_1, slashing.attestingIndices1(), data_2, slashing.attestingIndices2());
    }

    /// `onAttesterSlashing` from the two attestations' data and their attesting indices,
    /// each sorted ascending as `is_valid_indexed_attestation` requires.
    pub fn onAttesterSlashingData(
        self: *Store,
        data_1: *const AttestationData,
        indices_1: []const ValidatorIndex,
        data_2: *const AttestationData,
        indices_2: []const ValidatorIndex,
    ) !void {
        if (!isSlashableAttestationData(data_1, data_2)) return error.NotSlashableAttestationData;
        var max_index: usize = 0;
        for (indices_1) |index| max_index = @max(max_index, index);
        if (max_index >= self.equivocating_indices.bit_length) {
            try self.equivocating_indices.resize(self.allocator, max_index + 1, false);
        }
        var i: usize = 0;
        var j: usize = 0;
        while (i < indices_1.len and j < indices_2.len) {
            if (indices_1[i] == indices_2[j]) {
                self.equivocating_indices.set(indices_1[i]);
                self.head_cache.markVoteChanged(indices_1[i]);
                i += 1;
                j += 1;
            } else if (indices_1[i] < indices_2[j]) {
                i += 1;
            } else {
                j += 1;
            }
        }
        self.head_cache.dirty = true;
    }

    pub fn isEquivocating(self: *const Store, validator_index: ValidatorIndex) bool {
        return validator_index < self.equivocating_indices.bit_length and self.equivocating_indices.isSet(validator_index);
    }

    // --- Gloas payload handlers -------------------------------------------------------

    /// Spec `on_payload_attestation_message` up to the vote update.
    /// - `ptc` is the committee for `data.slot` from the attested block's state.
    /// - Writes the validator's PTC positions to `positions`, left empty when the message is
    ///   for a different slot than the block's.
    pub fn validatePayloadAttestationMessage(
        self: *const Store,
        data: *const PayloadAttestationData,
        validator_index: ValidatorIndex,
        ptc: []const ValidatorIndex,
        is_from_block: bool,
        positions: *PtcPositions,
    ) Error!void {
        positions.len = 0;
        const block = self.blockIndex(data.beacon_block_root) orelse return error.UnknownBlock;
        if (data.slot != self.blockSlot(block)) return;
        for (ptc, 0..) |member, i| {
            if (member == validator_index) {
                positions.buffer[positions.len] = @intCast(i);
                positions.len += 1;
            }
        }
        if (positions.len == 0) return error.ValidatorNotInPtc;
        if (!is_from_block and data.slot != self.currentSlot()) return error.PtcMessageNotCurrentSlot;
    }

    /// Spec `on_payload_attestation_message`. The caller verifies the signature of a message from the wire.
    pub fn onPayloadAttestationMessage(
        self: *Store,
        data: *const PayloadAttestationData,
        validator_index: ValidatorIndex,
        ptc: []const ValidatorIndex,
        is_from_block: bool,
    ) Error!void {
        var positions: PtcPositions = .{};
        try self.validatePayloadAttestationMessage(data, validator_index, ptc, is_from_block, &positions);
        if (positions.len == 0) return;
        const block = self.blockIndex(data.beacon_block_root).?;
        self.setPtcVotes(block, positions.slice(), data.payload_present, data.blob_data_available);
    }

    /// Spec `notify_ptc_messages` for one payload attestation the caller already resolved:
    /// `positions` are the PTC positions of its set aggregation bits. Does nothing when it is
    /// for a different slot than the block's.
    pub fn onPtcVotes(
        self: *Store,
        beacon_block_root: Root,
        slot: Slot,
        positions: []const u16,
        payload_present: bool,
        blob_data_available: bool,
    ) Error!void {
        const block = self.blockIndex(beacon_block_root) orelse return error.UnknownBlock;
        if (slot != self.blockSlot(block)) return;
        for (positions) |position| {
            if (position >= preset.PTC_SIZE) return error.InvalidPtcPosition;
        }
        self.setPtcVotes(block, positions, payload_present, blob_data_available);
    }

    fn setPtcVotes(self: *Store, block: BlockIndex, positions: []const u16, payload_present: bool, blob_data_available: bool) void {
        const votes = &self.ptc_votes.items[block];
        for (positions) |position| {
            votes[position] = .{ .voted = true, .payload_present = payload_present, .blob_data_available = blob_data_available };
        }
        self.head_cache.dirty = true;
    }

    /// Spec `on_execution_payload_envelope`, after the caller verified the envelope and data availability.
    /// - `execution_status` is the engine's verdict on the payload: `.valid` or `.syncing`.
    /// - `error.PayloadInvalidToValid` means the engine contradicted an earlier verdict.
    pub fn onExecutionPayloadEnvelope(self: *Store, beacon_block_root: Root, execution_status: ExecutionStatus) Error!void {
        const block = self.blockIndex(beacon_block_root) orelse return error.UnknownBlock;
        if (execution_status != .valid and execution_status != .syncing) return error.ExecutionStatusMismatch;
        if (self.blocks.items(.fork)[block].lt(.gloas)) return error.PreGloasBlock;
        const own_payload = self.blocks.items(.own_payload)[block];
        const hash = self.blocks.items(.bid_block_hash)[block];
        const parent_node = self.parentNode(block);
        const parent_payload = self.nearestPayload(parent_node);
        const delivered = if (own_payload != NO_PAYLOAD) own_payload else self.payloadIndex(&hash);
        if (delivered) |payload| try self.checkRedelivery(payload, parent_payload);
        if (delivered == null) try self.reservePayload();
        if (execution_status == .valid) {
            if (parent_node != null) {
                try self.markChainValid(parent_payload);
            } else if (self.root_base_status == .invalid) {
                return error.PayloadInvalidToValid;
            }
        }

        const payload = delivered orelse self.appendPayloadAssumeCapacity(.{ .hash = hash, .parent = parent_payload, .status = execution_status });
        if (execution_status == .valid) {
            self.payloads.items(.status)[payload] = .valid;
            // A valid payload also validates its parent payload, here the store's base below the root.
            if (parent_node == null and self.root_base_status == .syncing) self.root_base_status = .valid;
        }
        self.blocks.items(.own_payload)[block] = payload;
        self.head_cache.dirty = true;
    }

    // --- optimistic sync --------------------------------------------------------------

    /// Iterates, nearest first, the blocks whose own payload is in a node's payload chain.
    /// - A block's own payload is in the chain before Gloas and for its `.full` node.
    /// - Gloas `.pending` and `.empty` nodes build on the parent payload named by the bid,
    ///   reached through `parent_payload_status`.
    /// - Stops above the anchor's ancestors, whose payloads are unknown.
    const PayloadChain = struct {
        store: *const Store,
        node: ?ForkChoiceNode,

        fn next(self: *PayloadChain) ?BlockIndex {
            while (self.node) |node| {
                if (node.block < self.store.anchor_ancestor_count) break;
                const own_on_chain = self.store.blocks.items(.fork)[node.block].lt(.gloas) or node.payload_status == .full;
                self.node = self.store.parentNode(node.block);
                if (own_on_chain) return node.block;
            }
            self.node = null;
            return null;
        }
    };

    fn payloadChain(self: *const Store, node: ForkChoiceNode) PayloadChain {
        return .{ .store = self, .node = node };
    }

    /// The parent node `block` extends, null for the root.
    fn parentNode(self: *const Store, block: BlockIndex) ?ForkChoiceNode {
        const parent = self.blocks.items(.parent)[block];
        if (parent == NO_BLOCK) return null;
        return .{ .block = parent, .payload_status = self.blocks.items(.parent_payload_status)[block] };
    }

    /// The nearest payload in `node`'s payload chain, `NO_PAYLOAD` when the chain leaves the store.
    fn nearestPayload(self: *const Store, node: ?ForkChoiceNode) PayloadIndex {
        var chain: PayloadChain = .{ .store = self, .node = node };
        const block = chain.next() orelse return NO_PAYLOAD;
        return self.blocks.items(.own_payload)[block];
    }

    /// The payload delivered under `hash`, null for a zero hash, which names no payload.
    fn payloadIndex(self: *const Store, hash: *const Root) ?PayloadIndex {
        if (std.mem.eql(u8, hash, &constants.ZERO_HASH)) return null;
        return self.payload_by_hash.get(hash.*);
    }

    /// Checks before a block on `parent` delivers the already known `payload` again.
    fn checkRedelivery(self: *const Store, payload: PayloadIndex, parent: PayloadIndex) error{ PayloadInvalidToValid, PayloadParentMismatch }!void {
        if (self.payloads.items(.status)[payload] == .invalid) return error.PayloadInvalidToValid;
        // A block hash commits to its parent hash and, from Deneb, the parent beacon block root, so
        // every block delivering it has the same parent payload.
        if (self.payloads.items(.parent)[payload] != parent) return error.PayloadParentMismatch;
    }

    /// The hash of `payload`, zero for `NO_PAYLOAD` and `PRE_MERGE_PAYLOAD`.
    pub fn payloadHash(self: *const Store, payload: PayloadIndex) Root {
        if (payload >= PRE_MERGE_PAYLOAD) return constants.ZERO_HASH;
        return self.payloads.items(.hash)[payload];
    }

    fn payloadStatus(self: *const Store, payload: PayloadIndex) ExecutionStatus {
        std.debug.assert(payload != NO_PAYLOAD);
        if (payload == PRE_MERGE_PAYLOAD) return .pre_merge;
        return self.payloads.items(.status)[payload];
    }

    /// The engine's verdict on `block`'s own payload. A Gloas block before its envelope reads
    /// `.syncing`, or `.pre_merge` for an empty bid.
    pub fn ownPayloadStatus(self: *const Store, block: BlockIndex) ExecutionStatus {
        const payload = self.blocks.items(.own_payload)[block];
        if (payload != NO_PAYLOAD) return self.payloadStatus(payload);
        const empty_bid = std.mem.eql(u8, &self.blocks.items(.bid_block_hash)[block], &constants.ZERO_HASH);
        return if (empty_bid) .pre_merge else .syncing;
    }

    /// Optimistic sync `NOT_VALIDATED -> VALID` for the payload with `block_hash`.
    /// - As the spec requires, every not yet validated payload below it becomes valid too.
    /// - The walk is checked before anything is written.
    pub fn onPayloadValid(self: *Store, block_hash: Root) VerdictResult {
        const payload = self.payloadIndex(&block_hash) orelse return self.onRootBaseValid(&block_hash);
        const walk = self.validWalk(payload) catch return .contradiction;
        if (walk.count == 0 and !walk.validates_root_base) return .already_applied;
        self.markChainValid(payload) catch unreachable;
        return .applied;
    }

    /// A `VALID` verdict on the payload a Gloas root builds on, which has no row of its own.
    fn onRootBaseValid(self: *Store, block_hash: *const Root) VerdictResult {
        const root_parent_hash = &self.blocks.items(.bid_parent_block_hash)[0];
        if (std.mem.eql(u8, block_hash, &constants.ZERO_HASH) or !std.mem.eql(u8, block_hash, root_parent_hash)) return .unknown_lvh;
        switch (self.root_base_status) {
            .invalid => return .contradiction,
            .syncing => {},
            .valid, .pre_merge => return .unknown_lvh,
        }
        self.root_base_status = .valid;
        self.head_cache.dirty = true;
        return .applied;
    }

    const ValidWalk = struct { count: usize, validates_root_base: bool };

    /// Counts the `.syncing` payloads from `payload` down to the first `.valid` or `.pre_merge`
    /// one, and whether the walk reaches the root's base while it is still `.syncing`.
    fn validWalk(self: *const Store, payload: PayloadIndex) error{PayloadInvalidToValid}!ValidWalk {
        const parents = self.payloads.items(.parent);
        var count: usize = 0;
        var current = payload;
        while (current != NO_PAYLOAD) : (current = parents[current]) {
            switch (self.payloadStatus(current)) {
                .invalid => return error.PayloadInvalidToValid,
                .valid, .pre_merge => return .{ .count = count, .validates_root_base = false },
                .syncing => count += 1,
            }
        }
        if (self.root_base_status == .invalid) return error.PayloadInvalidToValid;
        return .{ .count = count, .validates_root_base = self.root_base_status == .syncing };
    }

    /// Marks the `.syncing` payloads from `payload` downward as `.valid`, stopping at the first
    /// `.valid` or `.pre_merge` one. Writes nothing when it meets an `.invalid` payload first.
    fn markChainValid(self: *Store, payload: PayloadIndex) error{PayloadInvalidToValid}!void {
        const walk = try self.validWalk(payload);
        if (walk.count == 0 and !walk.validates_root_base) return;
        const statuses = self.payloads.items(.status);
        const parents = self.payloads.items(.parent);
        var current = payload;
        for (0..walk.count) |_| {
            statuses[current] = .valid;
            current = parents[current];
        }
        if (walk.validates_root_base) self.root_base_status = .valid;
        self.head_cache.dirty = true;
    }

    /// Optimistic sync `NOT_VALIDATED -> INVALIDATED` from an engine `INVALID` verdict, like
    /// proto-array's `validateLatestHash`.
    /// - The walk starts at the node that `from_root` and `from_block_hash` identify, or fails
    ///   with `error.UnknownBlock`, for example for a Gloas `.full` node whose payload has not
    ///   arrived.
    /// - It marks payloads `invalid` from there down to `latest_valid_hash`, exclusive. A zero
    ///   hash goes down through the merge block.
    /// - With a null or unknown `latest_valid_hash`: `.from_block` invalidates only the start
    ///   node's own payload; `.child_payload` means the rejected payload is not in the store, so
    ///   nothing changes.
    pub fn onPayloadInvalid(self: *Store, from_root: Root, from_block_hash: Root, latest_valid_hash: ?Root, judged: InvalidJudged) Error!VerdictResult {
        const from = self.blockIndex(from_root) orelse return error.UnknownBlock;
        const start = self.nodeByPayloadHash(from, &from_block_hash) orelse return error.UnknownBlock;
        const own_payloads = self.blocks.items(.own_payload);
        switch (self.payloadChainStatus(start)) {
            .syncing => {},
            .invalid => return .already_applied,
            .valid, .pre_merge => return .contradiction,
        }

        var count: usize = 0;
        var chain = self.payloadChain(start);
        const lvh_found = if (latest_valid_hash) |lvh| while (chain.next()) |block| {
            if (std.mem.eql(u8, &self.payloadHash(own_payloads[block]), &lvh)) break true;
            count += 1;
        } else false else false;
        if (!lvh_found) {
            if (judged == .child_payload) return .unusable_lvh;
            count = 1;
        }

        // Indices are topological. The walk from the justified `pending` node skips a Gloas block's
        // own payload, which is not part of the checkpoint. A zero-hash payload belongs to one block
        // only, so `block < j` already covers it.
        const justified = self.blockIndex(self.justified_checkpoint.root);
        var justified_payloads: std.bit_set.Dynamic = try .initEmpty(self.allocator, self.payloads.len);
        defer justified_payloads.deinit(self.allocator);
        if (justified) |j| {
            var justified_chain = self.payloadChain(pendingNode(j));
            while (justified_chain.next()) |block| {
                const payload = own_payloads[block];
                if (std.mem.eql(u8, &self.payloadHash(payload), &constants.ZERO_HASH)) continue;
                justified_payloads.set(payload);
            }
        }
        chain = self.payloadChain(start);
        for (0..count) |i| {
            const block = chain.next() orelse {
                count = i;
                break;
            };
            const payload = own_payloads[block];
            const conflict = self.payloadStatus(payload) != .syncing;
            const shares_justified_payload = payload < PRE_MERGE_PAYLOAD and justified_payloads.isSet(payload);
            // A justified anchor ancestor has no known payloads, so protect the anchor and its ancestors directly.
            const protected = (self.anchor_ancestor_count > 0 and block <= self.anchor_ancestor_count) or
                if (justified) |j| block < j or shares_justified_payload else false;
            if (!conflict and !protected) continue;
            if (judged == .child_payload and conflict) return .contradiction;
            count = if (judged == .from_block) @min(i, 1) else i;
            break;
        }
        if (count == 0) return .nothing_to_invalidate;

        const statuses = self.payloads.items(.status);
        const parents = self.payloads.items(.parent);
        var previous: PayloadIndex = NO_PAYLOAD;
        chain = self.payloadChain(start);
        for (0..count) |_| {
            const payload = own_payloads[chain.next().?];
            std.debug.assert(previous == NO_PAYLOAD or parents[previous] == payload);
            statuses[payload] = .invalid;
            previous = payload;
        }
        self.head_cache.dirty = true;
        return .applied;
    }

    /// The node of `block` whose payload is `hash`, like proto-array's
    /// `getNodeIndexByRootAndBlockHash`. A Gloas `.full` node exists only once its payload arrived.
    fn nodeByPayloadHash(self: *const Store, block: BlockIndex, hash: *const Root) ?ForkChoiceNode {
        if (self.blocks.items(.fork)[block].lt(.gloas)) {
            const own = std.mem.eql(u8, &self.payloadHash(self.blocks.items(.own_payload)[block]), hash);
            return if (own) pendingNode(block) else null;
        }
        const own = std.mem.eql(u8, &self.blocks.items(.bid_block_hash)[block], hash);
        if (own and self.isPayloadVerified(block)) return .{ .block = block, .payload_status = .full };
        if (std.mem.eql(u8, &self.blocks.items(.bid_parent_block_hash)[block], hash)) return .{ .block = block, .payload_status = .empty };
        return null;
    }

    /// The worst engine verdict in `node`'s payload chain, read from the payloads directly, so it
    /// needs no head computation.
    fn payloadChainStatus(self: *const Store, node: ForkChoiceNode) ExecutionStatus {
        const own_payloads = self.blocks.items(.own_payload);
        var status = self.root_base_status;
        var chain = self.payloadChain(node);
        while (chain.next()) |block| {
            const own = self.payloadStatus(own_payloads[block]);
            if (own == .invalid) return .invalid;
            status = status.worst(own);
        }
        return status;
    }

    /// The worst engine verdict in `node`'s payload chain, valid after `getHead`.
    pub fn executionStatus(self: *Store, node: ForkChoiceNode) !ExecutionStatus {
        try head_mod.ensureComputed(self);
        return head_mod.execution(self, node);
    }

    /// Spec `is_optimistic`: some payload in `node`'s chain is still `NOT_VALIDATED`.
    pub fn isOptimistic(self: *Store, node: ForkChoiceNode) !bool {
        return try self.executionStatus(node) == .syncing;
    }

    /// Spec `is_payload_verified`.
    pub fn isPayloadVerified(self: *const Store, block: BlockIndex) bool {
        return self.blocks.items(.fork)[block].gte(.gloas) and self.blocks.items(.own_payload)[block] != NO_PAYLOAD;
    }

    /// Spec `payload_timeliness`.
    pub fn payloadTimeliness(self: *const Store, block: BlockIndex, timely: bool) bool {
        if (!self.isPayloadVerified(block)) return !timely;
        var matching: u64 = 0;
        for (self.ptc_votes.items[block]) |vote| {
            if (vote.voted and vote.payload_present == timely) matching += 1;
        }
        return matching > PAYLOAD_TIMELY_THRESHOLD;
    }

    /// Spec `payload_data_availability`.
    pub fn payloadDataAvailability(self: *const Store, block: BlockIndex, available: bool) bool {
        if (!self.isPayloadVerified(block)) return !available;
        var matching: u64 = 0;
        for (self.ptc_votes.items[block]) |vote| {
            if (vote.voted and vote.blob_data_available == available) matching += 1;
        }
        return matching > DATA_AVAILABILITY_TIMELY_THRESHOLD;
    }

    /// Spec `is_previous_slot_payload_decision`.
    pub fn isPreviousSlotPayloadDecision(self: *const Store, node: ForkChoiceNode) bool {
        const is_previous_slot = self.blockSlot(node.block) + 1 == self.currentSlot();
        return is_previous_slot and node.payload_status != .pending;
    }

    /// Spec `should_extend_payload`.
    pub fn shouldExtendPayload(self: *const Store, block: BlockIndex) Error!bool {
        if (self.blockSlot(block) + 1 != self.currentSlot()) return error.PayloadNotFromPreviousSlot;
        if (!self.isPayloadVerified(block)) return false;
        const payload_is_timely = self.payloadTimeliness(block, true);
        const payload_data_is_available = self.payloadDataAvailability(block, true);
        if (payload_is_timely and payload_data_is_available) return true;
        const proposer_block = self.blockIndex(self.proposer_boost_root) orelse return true;
        if (self.blocks.items(.parent)[proposer_block] != block) return true;
        return self.blocks.items(.parent_payload_status)[proposer_block] == .full;
    }

    /// Spec `should_build_on_full`; a pre-Gloas head carries its own payload.
    pub fn shouldBuildOnFull(self: *const Store, head: ForkChoiceNode, slot: Slot) bool {
        if (self.blocks.items(.fork)[head.block].lt(.gloas)) return true;
        std.debug.assert(head.payload_status != .pending);
        if (self.blockSlot(head.block) + 1 != slot) return head.payload_status == .full;
        if (head.payload_status == .empty) return false;
        if (self.payloadTimeliness(head.block, false)) return false;
        if (self.payloadDataAvailability(head.block, false)) return false;
        return true;
    }

    // --- prune ------------------------------------------------------------------------

    /// Drops every block other than the finalized block and its descendants, then compacts the
    /// table.
    /// - Block indices held by callers are invalid afterwards.
    /// - Latest messages for dropped blocks keep their slot but lose their block.
    /// - Numbers the kept blocks and payloads, then carries votes and per-node weights over.
    /// - Saves the dropped ancestors' execution status in `root_base_status`.
    /// - Moves kept rows down and rebuilds the root and hash lookups.
    /// - Payloads whose parent was dropped now build on the store's base.
    pub fn prune(self: *Store) !usize {
        const finalized = self.blockIndex(self.finalized_checkpoint.root) orelse return error.UnknownBlock;
        if (finalized == 0) return 0;
        try head_mod.ensureComputed(self);
        const n = self.blocks.len;
        const remap = try self.allocator.alloc(BlockIndex, n);
        defer self.allocator.free(remap);
        // Per payload: its new index and the first kept block that delivers it.
        const payload_remap = try self.allocator.alloc(PayloadIndex, self.payloads.len);
        defer self.allocator.free(payload_remap);
        const delivered_by = try self.allocator.alloc(BlockIndex, self.payloads.len);
        defer self.allocator.free(delivered_by);
        const parents = self.blocks.items(.parent);
        const own_payloads = self.blocks.items(.own_payload);
        @memset(delivered_by, NO_BLOCK);
        var kept: BlockIndex = 0;
        for (0..n) |i| {
            const parent = parents[i];
            const keep = i == finalized or (parent != NO_BLOCK and i > finalized and remap[parent] != NO_BLOCK);
            remap[i] = if (keep) kept else NO_BLOCK;
            if (!keep) continue;
            const payload = own_payloads[i];
            if (payload < PRE_MERGE_PAYLOAD and delivered_by[payload] == NO_BLOCK) delivered_by[payload] = kept;
            kept += 1;
        }
        var kept_payloads: PayloadIndex = 0;
        for (delivered_by, payload_remap) |block, *target| {
            target.* = if (block == NO_BLOCK) NO_PAYLOAD else kept_payloads;
            if (block != NO_BLOCK) kept_payloads += 1;
        }
        // Votes are ids into `distinct_votes`, so remapping its entries carries every vote over.
        self.distinct_votes.remap(remap);
        self.head_cache.remapVoteWeight(remap, kept);
        if (self.parentNode(finalized)) |parent_node| {
            self.root_base_status = head_mod.execution(self, parent_node);
        }
        for (0..n) |i| {
            const target = remap[i];
            if (target == NO_BLOCK) continue;
            var block = self.blocks.get(i);
            block.parent = if (block.parent == NO_BLOCK or remap[block.parent] == NO_BLOCK) NO_BLOCK else remap[block.parent];
            if (block.own_payload < PRE_MERGE_PAYLOAD) block.own_payload = payload_remap[block.own_payload];
            self.blocks.set(target, block);
            self.ptc_votes.items[target] = self.ptc_votes.items[i];
        }
        self.anchor_ancestor_count -|= finalized;
        self.blocks.shrinkRetainingCapacity(kept);
        self.ptc_votes.shrinkRetainingCapacity(kept);
        self.index_by_root.clearRetainingCapacity();
        for (self.blocks.items(.root), 0..) |root, i| {
            self.index_by_root.putAssumeCapacityNoClobber(root, @intCast(i));
        }

        for (0..self.payloads.len) |i| {
            const target = payload_remap[i];
            if (target == NO_PAYLOAD) continue;
            self.payloads.set(target, self.payloads.get(i));
            delivered_by[target] = delivered_by[i];
        }
        self.payloads.shrinkRetainingCapacity(kept_payloads);
        // A payload whose parent was dropped now builds on the store's base, as walks through the
        // compacted blocks do.
        for (self.payloads.items(.parent), delivered_by[0..kept_payloads], 0..) |*parent, block, i| {
            parent.* = self.nearestPayload(self.parentNode(block));
            std.debug.assert(parent.* >= PRE_MERGE_PAYLOAD or parent.* < i);
        }
        self.payload_by_hash.clearRetainingCapacity();
        for (self.payloads.items(.hash), 0..) |*hash, i| {
            if (std.mem.eql(u8, hash, &constants.ZERO_HASH)) continue;
            self.payload_by_hash.putAssumeCapacityNoClobber(hash.*, @intCast(i));
        }
        self.head_cache.dirty = true;
        return n - kept;
    }

    // --- head -------------------------------------------------------------------------

    /// Spec `get_head`. Results are cached until the next store mutation.
    pub fn getHead(self: *Store) !ForkChoiceNode {
        try head_mod.ensureComputed(self);
        return self.head_cache.head;
    }

    /// Spec `get_weight` for a node, valid after `getHead`.
    pub fn getWeight(self: *Store, node: ForkChoiceNode) !u64 {
        try head_mod.ensureComputed(self);
        return head_mod.weight(self, node);
    }

    /// Leaves of the filtered node tree with their weights (spec test `viable_for_head_roots_and_weights`).
    pub fn viableHeads(self: *Store, allocator: Allocator) ![]head_mod.ViableHead {
        try head_mod.ensureComputed(self);
        return head_mod.viableHeads(self, allocator);
    }
};

pub fn secondsToMilliseconds(seconds: u64) u64 {
    if (seconds > std.math.maxInt(u64) / 1000) return std.math.maxInt(u64);
    return seconds * 1000;
}

pub fn computeEpochAtSlot(slot: Slot) Epoch {
    return slot / preset.SLOTS_PER_EPOCH;
}

/// Spec `compute_start_slot_at_epoch` for an epoch that has a start slot: a store checkpoint's
/// epoch (`checkCheckpointEpochs` guards every way in) or an epoch computed from a slot.
pub fn computeStartSlotAtEpoch(epoch: Epoch) Slot {
    return state_transition.computeStartSlotAtEpoch(epoch) catch unreachable;
}

pub fn computeSlotsSinceEpochStart(slot: Slot) Slot {
    return slot % preset.SLOTS_PER_EPOCH;
}

fn checkCheckpointEpochs(checkpoints: []const Checkpoint) Error!void {
    for (checkpoints) |checkpoint| {
        _ = state_transition.computeStartSlotAtEpoch(checkpoint.epoch) catch return error.CheckpointEpochTooLarge;
    }
}

/// Spec `compute_shuffling_dependent_slot`.
pub fn computeShufflingDependentSlot(epoch: Epoch) Slot {
    const lookahead_epoch = epoch -| preset.MIN_SEED_LOOKAHEAD;
    return computeStartSlotAtEpoch(lookahead_epoch) -| 1;
}

/// The checkpoint `update_checkpoints` keeps when `candidate` is offered over `current`.
fn newerCheckpoint(current: Checkpoint, candidate: Checkpoint) Checkpoint {
    return if (candidate.epoch > current.epoch) candidate else current;
}

pub fn checkpointEql(a: Checkpoint, b: Checkpoint) bool {
    return a.epoch == b.epoch and std.mem.eql(u8, &a.root, &b.root);
}

fn isSlashableAttestationData(data_1: *const AttestationData, data_2: *const AttestationData) bool {
    const same = data_1.slot == data_2.slot and data_1.index == data_2.index and
        std.mem.eql(u8, &data_1.beacon_block_root, &data_2.beacon_block_root) and
        checkpointEql(data_1.source, data_2.source) and checkpointEql(data_1.target, data_2.target);
    const double_vote = !same and data_1.target.epoch == data_2.target.epoch;
    const surround_vote = data_1.source.epoch < data_2.source.epoch and data_2.target.epoch < data_1.target.epoch;
    return double_vote or surround_vote;
}

test {
    _ = @import("store_test.zig");
}
