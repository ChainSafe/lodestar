import {routes} from "@lodestar/api";
import {
  BUILDER_DEPOSIT_REQUEST_TYPE,
  BUILDER_EXIT_REQUEST_TYPE,
  BUILDER_PQ_REGISTRATION_REQUEST_TYPE,
  BUILDER_PREREGISTRATION_REQUEST_TYPE,
  CONSOLIDATION_REQUEST_TYPE,
  DEPOSIT_REQUEST_TYPE,
  ForkName,
  ForkPostFulu,
  SWEEP_THRESHOLD_REQUEST_TYPE,
  VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE,
  VALIDATOR_PREREGISTRATION_REQUEST_TYPE,
  VOLUNTARY_EXIT_REQUEST_TYPE,
  WITHDRAWAL_REQUEST_TYPE,
} from "@lodestar/params";
import {
  BlobsBundle,
  ColumnIndex,
  ExecutionPayload,
  ExecutionRequests,
  Root,
  RootHex,
  Wei,
  capella,
} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {LodestarError} from "@lodestar/utils";
import {PayloadId, PayloadIdCache, WithdrawalV1} from "./payloadIdCache.js";
import {ExecutionPayloadBodyV2} from "./types.js";
import {DATA} from "./utils.js";

export {type PayloadId, PayloadIdCache, type WithdrawalV1};
export type ClientVersion = routes.node.ClientVersion;
export const ClientCode = routes.node.ClientCode;

/** Cells and proofs of one blob at the requested columns in ascending column order, `null` where the EL lacks a cell */
export type BlobCellsAndProofs = {cells: (Uint8Array | null)[]; proofs: (Uint8Array | null)[]};

export enum ExecutionPayloadStatus {
  /** given payload is valid */
  VALID = "VALID",
  /** given payload is invalid */
  INVALID = "INVALID",
  /** sync process is in progress */
  SYNCING = "SYNCING",
  /**
   * blockHash is valid, but payload is not part of canonical chain and hasn't been fully
   * validated
   */
  ACCEPTED = "ACCEPTED",
  /** blockHash is invalid */
  INVALID_BLOCK_HASH = "INVALID_BLOCK_HASH",
  /** EL error */
  ELERROR = "ELERROR",
  /** EL unavailable */
  UNAVAILABLE = "UNAVAILABLE",
  /** EL replied with SYNCING or ACCEPTED when its not safe to import optimistic blocks */
  UNSAFE_OPTIMISTIC_STATUS = "UNSAFE_OPTIMISTIC_STATUS",
}

export enum ExecutionEngineState {
  ONLINE = "ONLINE",
  OFFLINE = "OFFLINE",
  SYNCING = "SYNCING",
  SYNCED = "SYNCED",
  AUTH_FAILED = "AUTH_FAILED",
}

export type ExecutionRequestType =
  | typeof DEPOSIT_REQUEST_TYPE
  | typeof WITHDRAWAL_REQUEST_TYPE
  | typeof CONSOLIDATION_REQUEST_TYPE
  | typeof BUILDER_DEPOSIT_REQUEST_TYPE
  | typeof BUILDER_EXIT_REQUEST_TYPE
  | typeof VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE
  | typeof BUILDER_PQ_REGISTRATION_REQUEST_TYPE
  | typeof VALIDATOR_PREREGISTRATION_REQUEST_TYPE
  | typeof BUILDER_PREREGISTRATION_REQUEST_TYPE
  | typeof VOLUNTARY_EXIT_REQUEST_TYPE
  | typeof SWEEP_THRESHOLD_REQUEST_TYPE;

export function isExecutionRequestType(type: number): type is ExecutionRequestType {
  return (
    type === DEPOSIT_REQUEST_TYPE ||
    type === WITHDRAWAL_REQUEST_TYPE ||
    type === CONSOLIDATION_REQUEST_TYPE ||
    type === BUILDER_DEPOSIT_REQUEST_TYPE ||
    type === BUILDER_EXIT_REQUEST_TYPE ||
    type === VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE ||
    type === BUILDER_PQ_REGISTRATION_REQUEST_TYPE ||
    type === VALIDATOR_PREREGISTRATION_REQUEST_TYPE ||
    type === BUILDER_PREREGISTRATION_REQUEST_TYPE ||
    type === VOLUNTARY_EXIT_REQUEST_TYPE ||
    type === SWEEP_THRESHOLD_REQUEST_TYPE
  );
}

export type ExecutePayloadResponse =
  | {
      status: ExecutionPayloadStatus.SYNCING | ExecutionPayloadStatus.ACCEPTED;
      latestValidHash: null;
      validationError: null;
    }
  | {
      status: ExecutionPayloadStatus.VALID;
      latestValidHash: RootHex;
      validationError: null;
    }
  | {status: ExecutionPayloadStatus.INVALID; latestValidHash: RootHex | null; validationError: string | null}
  | {
      status:
        | ExecutionPayloadStatus.INVALID_BLOCK_HASH
        | ExecutionPayloadStatus.ELERROR
        | ExecutionPayloadStatus.UNAVAILABLE;
      latestValidHash: null;
      validationError: string;
      /** Set when the call itself did not complete: it reached its timeout, or it was aborted */
      callFailure?: NewPayloadCallFailure;
    };

/** How a call failed without an answer of the engine: `queue_full` for one the full queue of the client never sent */
export type NewPayloadCallFailure = "timeout" | "aborted" | "queue_full";

export type PayloadStatusResult = {
  status: ExecutionPayloadStatus;
  latestValidHash: RootHex | null;
  validationError: string | null;
};

export type ForkchoiceUpdatedResult = {
  payloadStatus: PayloadStatusResult;
  payloadId: PayloadId | null;
};

export type ForkChoiceUpdateStatus =
  | ExecutionPayloadStatus.VALID
  | ExecutionPayloadStatus.INVALID
  | ExecutionPayloadStatus.SYNCING;

export type PayloadAttributes = {
  timestamp: number;
  prevRandao: Uint8Array;
  // DATA is anyway a hex string, so we can just track it as a hex string to
  // avoid any conversions
  suggestedFeeRecipient: string;
  withdrawals?: capella.Withdrawal[];
  parentBeaconBlockRoot?: Uint8Array;
  slotNumber?: number; // EIP-7843
  targetGasLimit?: bigint; // GLOAS (PayloadAttributesV4, execution-apis#796)
};

export type VersionedHashes = Uint8Array[];

export enum ExecutionEngineErrorCode {
  /**
   * `notifyForkchoiceUpdate` requested a payload while the execution client is syncing, the head block is not
   * available to build on yet
   */
  SYNCING = "EXECUTION_ENGINE_ERROR_SYNCING",
}

export type ExecutionEngineErrorType = {code: ExecutionEngineErrorCode.SYNCING};

export class ExecutionEngineError extends LodestarError<ExecutionEngineErrorType> {}

/**
 * Execution engine represents an abstract protocol to interact with execution clients. Potential transports include:
 * - JSON RPC over network
 * - IPC
 * - Integrated code into the same binary
 */
export interface IExecutionEngine {
  readonly state: ExecutionEngineState;

  readonly clientVersion?: ClientVersion | null;

  payloadIdCache: PayloadIdCache;
  /**
   * A state transition function which applies changes to the self.execution_state.
   * Returns ``True`` iff ``execution_payload`` is valid with respect to ``self.execution_state``.
   *
   * Required for block processing in the beacon state transition function.
   * https://github.com/ethereum/consensus-specs/blob/0eb0a934a3/specs/merge/beacon-chain.md#on_payload
   *
   * Should be called in advance before, after or in parallel to block processing
   */
  notifyNewPayload(
    fork: ForkName,
    executionPayload: ExecutionPayload,
    versionedHashes?: VersionedHashes,
    parentBeaconBlockRoot?: Root,
    executionRequests?: ExecutionRequests
  ): Promise<ExecutePayloadResponse>;

  /**
   * Signal fork choice updates
   * This function performs two actions atomically:
   * - Re-organizes the execution payload chain and corresponding state to make head_block_hash the head.
   * - Applies finality to the execution state: it irreversibly persists the chain of all execution payloads and
   *   corresponding state, up to and including finalized_block_hash.
   *
   * The call of the notify_forkchoice_updated function maps on the POS_FORKCHOICE_UPDATED event defined in the EIP-3675.
   * https://github.com/ethereum/consensus-specs/blob/v1.1.7/specs/merge/fork-choice.md#notify_forkchoice_updated
   *
   * Should be called in response to fork-choice head and finalized events.
   *
   * An INVALID verdict is returned, not thrown: the caller feeds it back into fork choice together with the
   * `latestValidHash`. Only SYNCING while building a payload is an error, thrown as `ExecutionEngineError` with code `SYNCING`.
   */
  notifyForkchoiceUpdate(
    fork: ForkName,
    headBlockHash: RootHex,
    safeBlockHash: RootHex,
    finalizedBlockHash: RootHex,
    payloadAttributes?: PayloadAttributes,
    signal?: AbortSignal
  ): Promise<ForkchoiceUpdatedResult>;

  /**
   * Given the payload_id, get_payload returns the most recent version of the execution payload that has been built
   * since the corresponding call to prepare_payload method.
   *
   * Required for block producing
   * https://github.com/ethereum/consensus-specs/blob/v1.1.7/specs/merge/validator.md#get_payload
   */
  getPayload(
    fork: ForkName,
    payloadId: PayloadId,
    signal?: AbortSignal
  ): Promise<{
    executionPayload: ExecutionPayload;
    executionPayloadValue: Wei;
    blobsBundle?: BlobsBundle;
    executionRequests?: ExecutionRequests;
    shouldOverrideBuilder?: boolean;
  }>;

  /** Includes the block access list; REST returns null for bodies outside the era of `fork` */
  getPayloadBodiesByHashV2(blockHash: DATA[], fork: ForkName): Promise<(ExecutionPayloadBodyV2 | null)[]>;

  getBlobs(
    fork: ForkPostFulu,
    versionedHashes: VersionedHashes,
    buffers?: Uint8Array[]
  ): Promise<BlobAndProofV2[] | null>;

  /** Whether the execution client advertises `engine_getBlobsV4` on the transport `getBlobsV4` would use */
  supportsGetBlobsV4(): boolean;

  /** `columns` must be sorted ascending, a missing blob is `null` */
  getBlobsV4(versionedHashes: VersionedHashes, columns: ColumnIndex[]): Promise<(BlobCellsAndProofs | null)[] | null>;

  /**
   * Columns sent as `custodyColumns` on forkchoice updates from Amsterdam on, only while the execution client
   * serves `engine_getBlobsV4`. An execution client told a partial custody set may not hold full blobs anymore.
   */
  setCustodyColumns(columns: ColumnIndex[]): void;
}
