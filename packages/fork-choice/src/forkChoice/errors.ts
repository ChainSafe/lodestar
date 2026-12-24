import {Epoch, RootHex, Slot} from "@lodestar/types";
import {LodestarError} from "@lodestar/utils";

export enum InvalidBlockCode {
  UNKNOWN_PARENT = "UNKNOWN_PARENT",
  FUTURE_SLOT = "FUTURE_SLOT",
  FINALIZED_SLOT = "FINALIZED_SLOT",
  NOT_FINALIZED_DESCENDANT = "NOT_FINALIZED_DESCENDANT",
  PARENT_EXECUTION_INVALID = "PARENT_EXECUTION_INVALID",
  EXECUTION_INVALID = "EXECUTION_INVALID",
  PAYLOAD_PARENT_MISMATCH = "PAYLOAD_PARENT_MISMATCH",
}

export type InvalidBlock =
  | {code: InvalidBlockCode.UNKNOWN_PARENT; root: RootHex; hash: RootHex | null}
  | {code: InvalidBlockCode.FUTURE_SLOT; currentSlot: Slot; blockSlot: Slot}
  | {code: InvalidBlockCode.FINALIZED_SLOT; finalizedSlot: Slot; blockSlot: Slot}
  | {code: InvalidBlockCode.NOT_FINALIZED_DESCENDANT; finalizedRoot: RootHex; blockAncestor?: RootHex}
  | {code: InvalidBlockCode.PARENT_EXECUTION_INVALID; root: RootHex; hash: RootHex | null}
  | {code: InvalidBlockCode.EXECUTION_INVALID; root: RootHex; hash: RootHex}
  | {code: InvalidBlockCode.PAYLOAD_PARENT_MISMATCH; root: RootHex; hash: RootHex};

export enum InvalidAttestationCode {
  /**
   * The attestations aggregation bits were empty when they shouldn't be.
   */
  EMPTY_AGGREGATION_BITFIELD = "EMPTY_AGGREGATION_BITFIELD",
  /**
   * The `attestation.data.beacon_block_root` block is unknown.
   */
  UNKNOWN_HEAD_BLOCK = "UNKNOWN_HEAD_BLOCK",
  /**
   * The `attestation.data.slot` is not from the same epoch as `data.target.epoch` and therefore
   * the attestation is invalid.
   */
  BAD_TARGET_EPOCH = "BAD_TARGET_EPOCH",
  /**
   * The target root of the attestation points to a block that we have not verified.
   */
  UNKNOWN_TARGET_ROOT = "UNKNOWN_TARGET_ROOT",
  /**
   * The attestation is for an epoch in the future (with respect to the gossip clock disparity).
   */
  FUTURE_EPOCH = "FUTURE_EPOCH",
  /**
   * The attestation is for an epoch in the past (with respect to the gossip clock disparity).
   */
  PAST_EPOCH = "PAST_EPOCH",
  /**
   * The attestation references a target root that does not match what is stored in our database.
   */
  INVALID_TARGET = "INVALID_TARGET",
  /**
   * The attestation is attesting to a state that is later than itself. (Viz., attesting to the future).
   */
  ATTESTS_TO_FUTURE_BLOCK = "ATTESTS_TO_FUTURE_BLOCK",
  /**
   * Attestations can only affect the fork choice of subsequent slots.
   * Delay consideration in the fork choice until their slot is in the past.
   */
  FUTURE_SLOT = "FUTURE_SLOT",
  /**
   * The attestation data index is invalid for a Gloas block (must be 0 or 1).
   */
  INVALID_DATA_INDEX = "INVALID_DATA_INDEX",
  /**
   * The attestation votes for a full payload (index=1) but the payload status is not known.
   */
  UNKNOWN_PAYLOAD_STATUS = "UNKNOWN_PAYLOAD_STATUS",
  /**
   * The attestation target is before `IZAR_FORK_EPOCH` and Izar has started.
   */
  PRE_IZAR_TARGET_EPOCH = "PRE_IZAR_TARGET_EPOCH",
}

export type InvalidAttestation =
  | {code: InvalidAttestationCode.EMPTY_AGGREGATION_BITFIELD}
  | {code: InvalidAttestationCode.UNKNOWN_HEAD_BLOCK; beaconBlockRoot: RootHex}
  | {code: InvalidAttestationCode.BAD_TARGET_EPOCH; target: Epoch; slot: Slot}
  | {code: InvalidAttestationCode.UNKNOWN_TARGET_ROOT; root: RootHex}
  | {code: InvalidAttestationCode.FUTURE_EPOCH; attestationEpoch: Epoch; currentEpoch: Epoch}
  | {code: InvalidAttestationCode.PAST_EPOCH; attestationEpoch: Epoch; currentEpoch: Epoch}
  | {code: InvalidAttestationCode.INVALID_TARGET; attestation: RootHex; local: RootHex}
  | {code: InvalidAttestationCode.ATTESTS_TO_FUTURE_BLOCK; block: Slot; attestation: Slot}
  | {code: InvalidAttestationCode.FUTURE_SLOT; attestationSlot: Slot; latestPermissibleSlot: Slot}
  | {code: InvalidAttestationCode.INVALID_DATA_INDEX; index: number}
  | {code: InvalidAttestationCode.UNKNOWN_PAYLOAD_STATUS; beaconBlockRoot: RootHex}
  | {code: InvalidAttestationCode.PRE_IZAR_TARGET_EPOCH; targetEpoch: Epoch};

export enum ForkChoiceErrorCode {
  INVALID_ATTESTATION = "FORKCHOICE_ERROR_INVALID_ATTESTATION",
  INVALID_BLOCK = "FORKCHOICE_ERROR_INVALID_BLOCK",
  PROTO_ARRAY_ERROR = "FORKCHOICE_ERROR_PROTO_ARRAY_ERROR",
  INVALID_PROTO_ARRAY_BYTES = "FORKCHOICE_ERROR_INVALID_PROTO_ARRAY_BYTES",
  MISSING_PROTO_ARRAY_BLOCK = "FORKCHOICE_ERROR_MISSING_PROTO_ARRAY_BLOCK",
  UNKNOWN_ANCESTOR = "FORKCHOICE_ERROR_UNKNOWN_ANCESTOR",
  INCONSISTENT_ON_TICK = "FORKCHOICE_ERROR_INCONSISTENT_ON_TICK",
  BEACON_STATE_ERROR = "FORKCHOICE_ERROR_BEACON_STATE_ERROR",
  ATTEMPT_TO_REVERT_JUSTIFICATION = "FORKCHOICE_ERROR_ATTEMPT_TO_REVERT_JUSTIFICATION",
  FORK_CHOICE_STORE_ERROR = "FORKCHOICE_ERROR_FORK_CHOICE_STORE_ERROR",
  UNABLE_TO_SET_JUSTIFIED_CHECKPOINT = "FORKCHOICE_ERROR_UNABLE_TO_SET_JUSTIFIED_CHECKPOINT",
  AFTER_BLOCK_FAILED = "FORKCHOICE_ERROR_AFTER_BLOCK_FAILED",
  MISSING_EXECUTION_PAYLOAD_BLOCK_HASH = "FORKCHOICE_ERROR_MISSING_EXECUTION_PAYLOAD_BLOCK_HASH",
  INVALID_JUSTIFIED_EXECUTION_STATUS = "FORKCHOICE_ERROR_INVALID_JUSTIFIED_EXECUTION_STATUS",
}

export type ForkChoiceErrorType =
  | {code: ForkChoiceErrorCode.INVALID_ATTESTATION; err: InvalidAttestation}
  | {code: ForkChoiceErrorCode.INVALID_BLOCK; err: InvalidBlock}
  | {code: ForkChoiceErrorCode.PROTO_ARRAY_ERROR; err: string}
  | {code: ForkChoiceErrorCode.INVALID_PROTO_ARRAY_BYTES; err: string}
  | {code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK; root: RootHex}
  | {code: ForkChoiceErrorCode.UNKNOWN_ANCESTOR; ancestorSlot: Slot; descendantRoot: RootHex}
  | {code: ForkChoiceErrorCode.INCONSISTENT_ON_TICK; previousSlot: Slot; time: Slot}
  | {code: ForkChoiceErrorCode.BEACON_STATE_ERROR; error: Error}
  | {code: ForkChoiceErrorCode.ATTEMPT_TO_REVERT_JUSTIFICATION; store: Slot; state: Slot}
  | {code: ForkChoiceErrorCode.FORK_CHOICE_STORE_ERROR; error: Error}
  | {code: ForkChoiceErrorCode.UNABLE_TO_SET_JUSTIFIED_CHECKPOINT; error: Error}
  | {code: ForkChoiceErrorCode.AFTER_BLOCK_FAILED; error: Error}
  | {code: ForkChoiceErrorCode.MISSING_EXECUTION_PAYLOAD_BLOCK_HASH; root: RootHex; slot: Slot}
  | {code: ForkChoiceErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS; epoch: Epoch; root: RootHex};

export class ForkChoiceError extends LodestarError<ForkChoiceErrorType> {}
