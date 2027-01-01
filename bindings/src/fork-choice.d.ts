import type {BeaconConfig} from "./index.js";

/** Spec `PayloadStatus`; a node id is `blockIndex * NODES_PER_BLOCK + payloadStatus`. */
export declare enum PayloadStatus {
  Empty = 0,
  Full = 1,
  Pending = 2,
}

/** The engine's verdict on a payload. A worse status has a higher value. */
export declare enum ExecutionStatus {
  PreMerge = 0,
  Valid = 1,
  Syncing = 2,
  Invalid = 3,
}

export declare const NODES_PER_BLOCK: number;
export declare const NO_NODE: number;
/** Block index of a block dropped by `prune`. */
export declare const NO_BLOCK: number;

export interface Checkpoint {
  epoch: number;
  root: Uint8Array;
}

/** What spec `on_block` reads from a block and its post-state. */
export interface BlockSummary {
  root: Uint8Array;
  parentRoot: Uint8Array;
  slot: number;
  proposerIndex: number;
  stateRoot: Uint8Array;
  /** Post-state `current_justified_checkpoint` */
  justifiedCheckpoint: Checkpoint;
  /** Post-state `finalized_checkpoint` */
  finalizedCheckpoint: Checkpoint;
  /** Spec `compute_pulled_up_tip`: the post-state's checkpoints after `process_justification_and_finalization` */
  unrealizedJustifiedCheckpoint: Checkpoint;
  unrealizedFinalizedCheckpoint: Checkpoint;
  /** Hash of the block's own payload: the execution payload's before Gloas, the bid's from Gloas. Omitted before the merge */
  payloadBlockHash?: Uint8Array;
  /** Gloas bid `parent_block_hash` */
  bidParentBlockHash?: Uint8Array;
  /** `PreMerge` exactly when the block has no payload, `Syncing` for a Gloas block with a bid */
  executionStatus: ExecutionStatus;
  /** Defaults to the store's time */
  arrivalMsIntoSlot?: number;
  /** Post-state registry length. Attesting indices must stay below the largest length seen plus the deposits that epoch transitions since finality can add */
  validatorCount: number;
}

/** An ancestor of an unfinalized anchor, known only by its root. `slot` may be later than the block's real slot, never earlier */
export interface AnchorAncestor {
  root: Uint8Array;
  slot: number;
}

export interface AnchorSummary extends BlockSummary {
  /**
   * The anchor state's slot, later than `slot` when the state was advanced through empty slots.
   * Defaults to `slot`. It sets the store's time.
   */
  stateSlot?: number;
}

export interface SlashingCheckpoint {
  epoch: bigint;
  root: Uint8Array;
}

/** Attestation data of a slashing. Its slot, index and epochs are unbounded `uint64` values */
export interface SlashingAttestationData {
  slot: bigint;
  index: bigint;
  beaconBlockRoot: Uint8Array;
  source: SlashingCheckpoint;
  target: SlashingCheckpoint;
}

/** A state's validators as the fast confirmation rule reads them */
export interface BalanceSource {
  /** At least one entry per validator */
  effectiveBalanceIncrements: Uint16Array;
  /** One entry per validator, with inactive and slashed validators zeroed */
  zeroInactiveIncrements: Uint16Array;
  /** Validators active in the state's current epoch */
  activeIndices: Uint32Array;
}

/**
 * Callbacks that read beacon states, which the store does not hold. Each runs synchronously inside
 * the call that needs it and must not throw for a checkpoint or block the store was just given.
 */
export interface StateProvider {
  /** Effective balance increments of the checkpoint state, with inactive and slashed validators zeroed */
  justifiedBalances(epoch: number, root: Uint8Array): Uint16Array;
  /** Members of every beacon committee of `slot` in the state of block `root` */
  slotCommitteeMembers(root: Uint8Array, slot: number): Uint32Array;
  /** Effective balance increments of the state of block `root`. `is_head_weak` reads it for equivocators zeroed in `justifiedBalances` */
  stateBalanceIncrements?(root: Uint8Array): Uint16Array;
  /** Fast confirmation: the checkpoint state. Providing it turns the rule on */
  checkpointBalanceSource?(epoch: number, root: Uint8Array): BalanceSource;
  /** Fast confirmation: the state of block `root`, advanced to the start of `epoch` when older */
  pulledUpBalanceSource?(root: Uint8Array, epoch: number): BalanceSource;
}

/** Spec `FastConfirmationStore` without its `store` */
export interface FastConfirmationStore {
  confirmedRoot: Uint8Array;
  previousEpochObservedJustifiedCheckpoint: Checkpoint;
  currentEpochObservedJustifiedCheckpoint: Checkpoint;
  previousEpochGreatestUnrealizedCheckpoint: Checkpoint;
  previousSlotHead: Uint8Array;
  currentSlotHead: Uint8Array;
}

/** `Store.InvalidJudged`: which payload the engine returned INVALID for */
export type InvalidJudged = "from_block" | "child_payload";

/** `Store.VerdictResult`: whether a payload verdict was applied and, if not, why */
export type VerdictResult =
  | "applied"
  | "unknown_lvh"
  | "already_applied"
  | "contradiction"
  | "unusable_lvh"
  | "nothing_to_invalidate";

export type KeepHeadReason =
  | "head_timely"
  | "shuffling_not_stable"
  | "not_ffg_competitive"
  | "finalization_not_ok"
  | "parent_not_previous_slot"
  | "not_proposing_on_time"
  | "not_proposing_next_slot"
  | "proposer_boost_not_worn_off"
  | "head_not_weak"
  | "parent_not_strong";

/**
 * The Zig fork choice store. Blocks are addressed by block index and nodes by node id
 * (`blockIndex * 3 + payloadStatus`); both stay stable until `prune`. Failed calls throw an `Error`
 * whose `code` is the Zig error name.
 */
export declare class ForkChoice {
  /**
   * Creates the store from an anchor block.
   * - Without `unfinalizedAncestors`, the anchor is both the justified and the finalized checkpoint
   *   (spec `get_forkchoice_store`), at the first epoch starting at or after `anchor.stateSlot`.
   * - With them, the anchor is not finalized and the store starts from the anchor's checkpoints.
   *   Its unrealized checkpoints must then equal its realized ones.
   * - Ancestors run oldest first from the finalized block to the anchor: at most
   *   `6 * SLOTS_PER_EPOCH + 2`, with distinct non-zero roots and ascending slots.
   * - They must include the justified and finalized checkpoint blocks, unless the anchor is that block.
   * - They should also include the checkpoint blocks of the anchor's epoch and the previous epoch;
   *   otherwise the head cannot be computed once the chain justifies a block the store lacks.
   */
  constructor(
    config: BeaconConfig,
    genesisTime: number,
    anchor: AnchorSummary,
    provider: StateProvider,
    unfinalizedAncestors?: AnchorAncestor[]
  );

  readonly timeMs: number;
  readonly currentSlot: number;
  readonly blockCount: number;
  /** Length of the per-validator latest message array: one past the highest attesting index seen */
  readonly voteCount: number;
  readonly queuedVoteCount: number;
  readonly equivocatingCount: number;
  /** Validators whose vote or weight the head computation re-checked or first counted, summed over every run */
  readonly voteChangesTotal: number;
  readonly proposerBoostRoot: Uint8Array;
  /** Total active unslashed balance of the justified state in Gwei */
  readonly justifiedTotalBalance: bigint;
  /** Spec `fcr_store.confirmed_root`. Throws when the provider did not turn on fast confirmation */
  readonly confirmedRoot: Uint8Array;

  /** Spec `compute_time_at_slot_ms` */
  timeAtSlotMs(slot: number): number;
  /** Spec `on_tick`. Time does not run backwards: an earlier time is ignored */
  onTick(timeMs: number): void;

  /** Spec `on_block` from a block summary. Returns the block's index */
  onBlock(block: BlockSummary): number;
  /** Spec `on_attestation` for an attestation verified against its target state */
  onAttestation(
    slot: number,
    index: number,
    beaconBlockRoot: Uint8Array,
    targetEpoch: number,
    targetRoot: Uint8Array,
    attestingIndices: Uint32Array,
    isFromBlock: boolean
  ): void;
  /** Spec `on_attester_slashing` for attestations the caller verified; both index lists sorted ascending */
  onAttesterSlashing(
    data1: SlashingAttestationData,
    indices1: Uint32Array,
    data2: SlashingAttestationData,
    indices2: Uint32Array
  ): void;
  /** Spec `notify_ptc_messages` for one resolved payload attestation. `positions` are the PTC positions that voted */
  onPtcVotes(
    beaconBlockRoot: Uint8Array,
    slot: number,
    positions: Uint16Array,
    payloadPresent: boolean,
    blobDataAvailable: boolean
  ): void;
  /** Spec `on_execution_payload_envelope` for a verified envelope */
  onExecutionPayload(beaconBlockRoot: Uint8Array, executionStatus: ExecutionStatus): void;
  /** Optimistic sync: marks the payload with `blockHash`, and every payload below it, valid */
  onPayloadValid(blockHash: Uint8Array): VerdictResult;
  /** Optimistic sync: the engine returned INVALID for a payload. The walk starts at the node of block `fromRoot` whose payload chain starts at `fromBlockHash` */
  onPayloadInvalid(
    fromRoot: Uint8Array,
    fromBlockHash: Uint8Array,
    latestValidHash: Uint8Array | undefined,
    judged: InvalidJudged
  ): VerdictResult;
  /**
   * Drops every block other than `finalizedRoot` and its descendants. `finalizedRoot` is the current finalized block
   * or an ancestor of it. Throws `UnknownBlock` when the store does not hold it and `NotFinalized` for any other block.
   * Returns the new index of each old block index (`NO_BLOCK` when dropped), `undefined` when nothing was dropped.
   */
  prune(finalizedRoot: Uint8Array): Uint32Array | undefined;

  /** Spec `get_head` as a node id */
  getHead(): number;
  /**
   * Spec `get_proposer_head`, proposing `msIntoSlot` into the current slot. Returns the node id to
   * build on when the head is reorged out, otherwise the reason it is kept
   */
  getProposerHead(headNode: number, slot: number, msIntoSlot: number): number | KeepHeadReason;
  /**
   * Read-only prediction of `get_proposer_head` before the slot ends, projecting queued votes with
   * `slot < head.slot + 1` onto `is_head_weak` and `is_parent_strong` without mutating the store
   */
  predictProposerHead(headNode: number, currentSlot: number, msIntoSlot: number): number | KeepHeadReason;
  isHeadWeak(blockIndex: number): boolean;
  /** Spec `is_parent_strong` for the parent of the block */
  isParentStrong(blockIndex: number): boolean;
  isProposerEquivocation(blockIndex: number): boolean;
  /** Spec `get_weight` per node id, in Gwei */
  weights(): BigUint64Array;
  /** Spec `get_attestation_score` per node id, in Gwei */
  attestationScores(): BigUint64Array;
  /** Best child of each node id, `NO_NODE` for a node without a viable child */
  bestChildren(): Uint32Array;
  /** Worst engine verdict in each node id's payload chain. Still returned when the justified block's chain has an invalidated payload and there is no head */
  executionStatuses(): Uint8Array;
  viableHeads(): {root: Uint8Array; payloadStatus: PayloadStatus; weight: bigint}[];

  /** Spec `on_fast_confirmation`. Call once per slot, after the tick that applies the past slots' votes */
  onFastConfirmation(): void;
  /** Sets the confirmed root to the finalized root, keeping the observed checkpoints */
  resetConfirmedRoot(): void;
  fastConfirmationStore(): FastConfirmationStore;

  checkpoints(): {
    justified: Checkpoint;
    finalized: Checkpoint;
    unrealizedJustified: Checkpoint;
    unrealizedFinalized: Checkpoint;
  };
  blockIndex(root: Uint8Array): number | undefined;
  /** Parent node id that the block extends, `undefined` for the root block */
  parentNode(blockIndex: number): number | undefined;
  /** Spec `get_ancestor` on node ids, `undefined` when the ancestor is older than the store */
  getAncestor(node: number, slot: number): number | undefined;
  isFinalizedDescendant(blockIndex: number): boolean;
  /** Spec `store.block_timeliness[root]` */
  blockTimeliness(blockIndex: number): [proposerTimely: boolean, ptcTimely: boolean];
  /** One byte per PTC position: bit 0 voted, bit 1 payload present, bit 2 blob data available */
  ptcVotes(blockIndex: number): Uint8Array;
  /** Spec `should_extend_payload`. Throws unless the block is from the slot before the store's */
  shouldExtendPayload(blockIndex: number): boolean;
  /** Spec `should_build_on_full` for an `Empty` or `Full` head node */
  shouldBuildOnFull(headNode: number, slot: number): boolean;
  /** Each validator's latest message: its slot (`NaN` for none) and the node id it supports (`NO_NODE` for none or a pruned block) */
  latestMessages(): {slots: Float64Array; nodes: Uint32Array};
}
