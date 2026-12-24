import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot, UintNum64, ValidatorIndex} from "@lodestar/types";

// RootHex is a root as a hex string
// Used for lightweight and easy comparison
export const HEX_ZERO_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * The null vote index indicates that a validator votes to a non-existent block. This usually happens when
 * we prune the proto array and the validator's latest message is in the pruned part.
 * The number of proto nodes will never exceed this value because it represents (0xffffffff / 365 / 24 / 60 / 5), ie > 1634 years of non-finalized network.
 */
export const NULL_VOTE_INDEX = 0xffffffff;

/**
 * A vote index is a non-negative integer from 0 to NULL_VOTE_INDEX inclusive, and it will never be undefined.
 */
export type VoteIndex = number;

/**
 * Execution status of a block in fork choice.
 *
 * - Valid: Execution payload verified as valid by the EL
 * - Syncing: EL is syncing, payload validity unknown (optimistic sync)
 * - PreMerge: Block is from before The Merge, no execution payload exists
 * - Invalid: Execution payload was invalidated by the EL (post-import status)
 *
 * For gloas blocks the PENDING/EMPTY variants inherit `executionStatus` from the parent's chain
 * (Valid/Syncing/PreMerge); the FULL variant carries the EL response for this block's own payload.
 */
export enum ExecutionStatus {
  Valid = "Valid",
  Syncing = "Syncing",
  PreMerge = "PreMerge",
  Invalid = "Invalid",
}

/**
 * Payload status for ePBS (Gloas fork)
 * Spec: gloas/fork-choice.md#constants
 */
export enum PayloadStatus {
  PENDING = 0,
  EMPTY = 1,
  FULL = 2,
}

/**
 * Check if a block is in the Gloas fork (ePBS enabled)
 */
export function isGloasBlock(block: ProtoBlock): block is ProtoBlock & {parentBlockHash: RootHex} {
  return block.parentBlockHash !== null;
}

export type LVHValidResponse = {
  executionStatus: ExecutionStatus.Valid;
  latestValidExecHash: RootHex;
  /** Resolves the exact node to validate when several nodes carry the same payload hash (gloas variants) */
  blockRoot?: RootHex;
};
/** Which payload the execution engine judged INVALID, relative to the node the invalidation starts from */
export enum LVHInvalidJudged {
  /** The from node's own payload, e.g. the head sent in forkchoiceUpdated */
  FromBlock = "from_block",
  /** A payload built on the from node that is not in fork choice, e.g. a payload rejected by newPayload */
  ChildPayload = "child_payload",
}
export type LVHInvalidResponse = {
  executionStatus: ExecutionStatus.Invalid;
  latestValidExecHash: RootHex | null;
  invalidateFromBlockRoot: RootHex;
  // EL block hash of the from node's payload chain, disambiguates which variant (FULL vs EMPTY) to invalidate from.
  // For `ChildPayload` it is the judged payload's parent hash.
  invalidateFromBlockHash: RootHex;
  judged: LVHInvalidJudged;
};
export type LVHExecResponse = LVHValidResponse | LVHInvalidResponse;

export enum LVHNotAppliedReason {
  /** VALID verdict whose latest valid hash is not in fork choice */
  UnknownLVH = "unknown_lvh",
  /** Fork choice already holds the verdict */
  AlreadyApplied = "already_applied",
  /** The verdict contradicts a status the engine already resolved */
  Contradiction = "contradiction",
  /** INVALID verdict on a payload that is not in fork choice, with a latest valid hash that is null or unknown */
  UnusableLVH = "unusable_lvh",
  /** INVALID verdict that covers no node above the latest valid hash or the justified block */
  NothingToInvalidate = "nothing_to_invalidate",
  Error = "error",
}
export type LVHVerdictResult =
  | {applied: true}
  | {applied: false; reason: Exclude<LVHNotAppliedReason, LVHNotAppliedReason.Error>}
  | {applied: false; reason: LVHNotAppliedReason.Error; error: Error};

/**
 * Any execution status that is not definitively invalid.
 * Valid | Syncing | PreMerge
 */
export type BlockExecutionStatus = Exclude<ExecutionStatus, ExecutionStatus.Invalid>;

/**
 * Execution status for a block whose execution payload is present and has been submitted to the EL.
 * Used post-Gloas when transitioning a PENDING block to FULL via onExecutionPayload().
 */
export type PayloadExecutionStatus = ExecutionStatus.Valid | ExecutionStatus.Syncing;

export type BlockExtraMeta =
  | {
      // Pre-gloas:
      //   - block hash of payload of the block
      // Post-gloas:
      //   - this is parentBlockHash of block bid because payload is only received later
      //   - payload block hash for FULL variant
      executionPayloadBlockHash: RootHex;
      executionPayloadNumber: UintNum64;
      // Gas limit of the executed payload identified by executionPayloadBlockHash. Set on
      // pre-Gloas blocks (from block.body.executionPayload.gasLimit) and on Gloas variants:
      //   - PENDING/EMPTY: inherited from the parent payload that the bid commits to extend
      //     (matches executionPayloadBlockHash, which also points to that parent payload)
      //   - FULL: the actual delivered payload's gasLimit (set in onExecutionPayload)
      // Consumers (e.g. Gloas bid gas-limit validation) can read this without re-deriving from
      // state.
      executionPayloadGasLimit: UintNum64;
      executionStatus: Exclude<ExecutionStatus, ExecutionStatus.PreMerge>;
      dataAvailabilityStatus: DataAvailabilityStatus;
    }
  | {
      executionPayloadBlockHash: null;
      executionStatus: ExecutionStatus.PreMerge;
      dataAvailabilityStatus: DataAvailabilityStatus.PreData;
    };

/**
 * A block that is to be applied to the fork choice
 *
 * A simplified version of BeaconBlock
 */

export type ProtoBlock = BlockExtraMeta & {
  /** [Modified in PQ:EIP8530] Members of the block's payload timeliness committee, `PTC_SIZE` when not set */
  ptcSize?: number;
  /**
   * [New in PQ:EIP8558] Percent of the PTC by which its votes must lean to overrule the proposer in
   * `should_extend_payload`, `PROPOSER_SCORE_BOOST` from the last block before Izar and not set before
   */
  payloadVoteMarginPercent?: number;
  /**
   * The slot is not necessary for ProtoArray,
   * it just exists so external components can easily query the block slot.
   * This is useful for upstream fork choice logic.
   */
  slot: Slot;
  blockRoot: RootHex;
  parentRoot: RootHex;
  /**
   * The stateRoot is not necessary for ProtoArray either,
   * it also just exists for upstream components (namely attestation verification)
   */
  stateRoot: RootHex;
  /**
   * The root that would be used for the attestation.data.target.root if a LMD vote was cast for this block.
   *
   * The targetRoot is not necessary for ProtoArray either,
   * it also just exists for upstream components (namely attestation verification)
   */
  targetRoot: RootHex;

  justifiedEpoch: Epoch;
  justifiedRoot: RootHex;
  finalizedEpoch: Epoch;
  finalizedRoot: RootHex;
  unrealizedJustifiedEpoch: Epoch;
  unrealizedJustifiedRoot: RootHex;
  unrealizedFinalizedEpoch: Epoch;
  unrealizedFinalizedRoot: RootHex;

  // Indicate whether block arrives in a timely manner ie. before the 4 second mark
  timeliness: boolean;

  // Indicate whether block arrives before the PTC deadline
  // Spec: gloas/fork-choice.md#modified-record_block_timeliness (block_timeliness[PTC_TIMELINESS_INDEX])
  ptcTimeliness: boolean;

  // Indicate whether THIS node finished importing the block before the attestation cutoff
  importedTimely: boolean;

  // The index of the block proposer. Used by should_apply_proposer_boost to detect proposer equivocations
  proposerIndex: ValidatorIndex;

  /** Payload status for this node (Gloas fork). Always FULL in pre-gloas */
  payloadStatus: PayloadStatus;

  // Used to determine if this block extends EMPTY or FULL parent variant
  // Spec: gloas/fork-choice.md#new-get_parent_payload_status
  parentBlockHash: RootHex | null;
};

/**
 * A block root with additional metadata required to form a DAG
 * with vote weights and best blocks stored as metadata
 *
 * It is also used as ForkChoiceNode in fork choice spec
 */
export type ProtoNode = ProtoBlock & {
  parent?: number;
  /** Total weight in Gwei, ie. attestationScore plus the proposer boost credited to this node */
  weight: bigint;
  /**
   * Weight in Gwei from attester votes only, excluding proposer boost.
   * Spec: get_attestation_score
   */
  attestationScore: bigint;
  bestChild?: number;
  bestDescendant?: number;
};

/**
 * PTC majority per PayloadAttestationData field: `true` or `false` once more than PTC_SIZE // 2
 * members voted that way, `null` while neither outcome has a majority.
 */
export type PtcQuorum = {
  payloadPresent: boolean | null;
  blobDataAvailable: boolean | null;
};

/**
 * The PTC verdict fork choice acts on: `false` once either field has a majority against the
 * payload, `true` once both have a majority for it, `null` while undecided. A single majority
 * against is final on its own because should_extend_payload needs both in favour and
 * should_build_on_full moves the proposer onto EMPTY on either.
 */
export function getPtcVerdict({payloadPresent, blobDataAvailable}: PtcQuorum): boolean | null {
  if (payloadPresent === false || blobDataAvailable === false) return false;
  if (payloadPresent === true && blobDataAvailable === true) return true;
  return null;
}
