import type {BeaconConfig} from "./index.js";

/** Spec `PayloadStatus`; a node id is `blockIndex * NODES_PER_BLOCK + payloadStatus`. */
export declare enum PayloadStatus {
  Empty = 0,
  Full = 1,
  Pending = 2,
}

/** The engine's verdict on a payload, ordered so the worse status has the higher value. */
export declare enum ExecutionStatus {
  PreMerge = 0,
  Valid = 1,
  Syncing = 2,
  Invalid = 3,
}

/** Fork choice nodes per block, one per `PayloadStatus`. */
export declare const NODES_PER_BLOCK: number;
/** Node id of no node, as reported by `bestChildren` and `latestMessages`. */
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
  /** Spec `compute_pulled_up_tip`: the post-state after `process_justification_and_finalization` */
  unrealizedJustifiedCheckpoint: Checkpoint;
  unrealizedFinalizedCheckpoint: Checkpoint;
  /** The block's own payload: the execution payload's hash before Gloas, the bid's from Gloas on. Omitted before the merge */
  payloadBlockHash?: Uint8Array;
  /** Gloas bid `parent_block_hash` */
  bidParentBlockHash?: Uint8Array;
  /** `PreMerge` iff the block has no payload, `Syncing` for a Gloas block with a bid */
  executionStatus: ExecutionStatus;
  /** Milliseconds into the block's slot at which it arrived. Defaults to the store's time */
  arrivalMsIntoSlot?: number;
  /** Post-state registry length. Attesting indices are bounded by the largest seen, plus the validators epoch transitions since finality may add */
  validatorCount: number;
}

/**
 * An ancestor of an unfinalized anchor, known only by root. `slot` is at or after the block's
 * real slot. Its payload is unknown. The store accepts a block on top of it, but a caller without
 * the ancestor's state cannot produce one.
 */
export interface AnchorAncestor {
  root: Uint8Array;
  slot: number;
}

/** The block a store starts from, and its state's slot */
export interface AnchorSummary extends BlockSummary {
  /**
   * The anchor state's slot, at or after `slot` when the state was advanced through empty slots.
   * Defaults to `slot`. It sets the store's time.
   */
  stateSlot?: number;
}

export interface AttestationData {
  slot: number;
  index: number;
  beaconBlockRoot: Uint8Array;
  source: Checkpoint;
  target: Checkpoint;
}

/** A state's validators as the fast confirmation rule reads them */
export interface BalanceSource {
  /** At least one entry per validator */
  effectiveBalanceIncrements: Uint16Array;
  /** One entry per validator, inactive and slashed validators zeroed */
  zeroInactiveIncrements: Uint16Array;
  /** Validators active in the state's current epoch */
  activeIndices: Uint32Array;
}

/**
 * Answers from beacon states, which the store does not hold. Each runs synchronously inside the
 * call that needs it and must not throw for a checkpoint or block the store was just given.
 */
export interface StateProvider {
  /** Effective balance increments of the checkpoint state, inactive and slashed validators zeroed */
  justifiedBalances(epoch: number, root: Uint8Array): Uint16Array;
  /** Members of every beacon committee of `slot` in the state of block `root` */
  slotCommitteeMembers(root: Uint8Array, slot: number): Uint32Array;
  /** Effective balance increments of the state of block `root`, for an equivocator zeroed in `justifiedBalances` */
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

/** `Store.InvalidJudged`: which payload the engine judged INVALID */
export type InvalidJudged = "from_block" | "child_payload";

/** `Store.VerdictResult`: whether a payload verdict was applied, and if not, why */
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
 * The Zig fork choice store. It owns the block tree and every decision; blocks are addressed by
 * block index and fork choice nodes by node id (`blockIndex * 3 + payloadStatus`), both stable
 * until `prune`. Failed calls throw an `Error` whose `code` is the Zig error name.
 */
export declare class ForkChoice {
  /**
   * `anchor.slot` is the anchor block's slot and its checkpoints are its state's.
   *
   * Without `unfinalizedAncestors` the anchor is the justified and the finalized checkpoint, as in
   * spec `get_forkchoice_store`, at the first epoch starting at or after `anchor.stateSlot`. With
   * them the anchor is not finalized and the store starts at the anchor's checkpoints instead. The
   * anchor's unrealized checkpoints must equal its realized ones. The ancestors run oldest first
   * from the finalized block to the anchor, at most seven, with distinct non-zero roots and
   * ascending slots, and must contain the justified and the finalized checkpoint blocks unless the
   * anchor is that block itself. They should also hold the checkpoint blocks of the anchor's epoch
   * and the one before: the head cannot be computed once the chain justifies a block the store
   * does not hold.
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
  /** Validators the store has a latest message slot for */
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

  /** Spec `on_block`. Returns the block's index */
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
  /** Spec `on_attester_slashing`; both index lists sorted ascending */
  onAttesterSlashing(
    data1: AttestationData,
    indices1: Uint32Array,
    data2: AttestationData,
    indices2: Uint32Array
  ): void;
  /** Spec `notify_ptc_messages` for one indexed payload attestation; `positions` are the PTC positions that voted */
  onPtcVotes(
    beaconBlockRoot: Uint8Array,
    slot: number,
    positions: Uint16Array,
    payloadPresent: boolean,
    blobDataAvailable: boolean
  ): void;
  /** Spec `on_execution_payload_envelope` for a verified envelope */
  onExecutionPayload(
    beaconBlockRoot: Uint8Array,
    executionStatus: ExecutionStatus,
    inclusionListSatisfied?: boolean
  ): void;
  /** Returns whether the verdict changed */
  recordInclusionListSatisfaction(blockIndex: number, satisfied: boolean): boolean;
  /** The recorded engine verdict, `undefined` when there is none */
  inclusionListSatisfaction(blockIndex: number): boolean | undefined;
  isPayloadInclusionListSatisfied(blockIndex: number): boolean;
  /** Optimistic sync: the payload with `blockHash` and those below it are valid */
  onPayloadValid(blockHash: Uint8Array): VerdictResult;
  /** Optimistic sync: the engine judged a payload INVALID, from block `fromRoot` whose payload chain holds `fromBlockHash` */
  onPayloadInvalid(
    fromRoot: Uint8Array,
    fromBlockHash: Uint8Array,
    latestValidHash: Uint8Array | undefined,
    judged: InvalidJudged
  ): VerdictResult;
  /** New index of each old block index (`NO_BLOCK` when dropped), `undefined` when nothing was dropped */
  prune(): Uint32Array | undefined;

  /** Spec `get_head` as a node id */
  getHead(): number;
  /**
   * Spec `get_proposer_head`, proposing `msIntoSlot` into the current slot: the node id to build on
   * when the head is reorged out, else why it is kept
   */
  getProposerHead(headNode: number, slot: number, msIntoSlot: number): number | KeepHeadReason;
  isHeadWeak(blockIndex: number): boolean;
  /** Spec `is_parent_strong` for the parent of the block */
  isParentStrong(blockIndex: number): boolean;
  isProposerEquivocation(blockIndex: number): boolean;
  /** Spec `get_weight` per node id, in Gwei */
  weights(): BigUint64Array;
  /** Spec `get_attestation_score` per node id, in Gwei */
  attestationScores(): BigUint64Array;
  /** Best child of each node id, `NO_NODE` without a viable child */
  bestChildren(): Uint32Array;
  /** Worst engine verdict on the payloads each node id stands on, also when the justified block has no head */
  executionStatuses(): Uint8Array;
  viableHeads(): {root: Uint8Array; payloadStatus: PayloadStatus; weight: bigint}[];

  /** Spec `on_fast_confirmation`: once per slot, after the tick that applies the past slots' votes */
  onFastConfirmation(): void;
  fastConfirmationStore(): FastConfirmationStore;

  checkpoints(): {
    justified: Checkpoint;
    finalized: Checkpoint;
    unrealizedJustified: Checkpoint;
    unrealizedFinalized: Checkpoint;
  };
  blockIndex(root: Uint8Array): number | undefined;
  /** Node id the block's `pending` node hangs from, `undefined` for the root block */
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
  /** Each validator's latest message: its slot (`NaN` for none) and the node id it counts on (`NO_NODE` for none) */
  latestMessages(): {slots: Float64Array; nodes: Uint32Array};
}
