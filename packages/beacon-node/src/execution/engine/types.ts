import {SerializedList, Type} from "@chainsafe/ssz";
import {
  BUILDER_DEPOSIT_REQUEST_TYPE,
  BUILDER_EXIT_REQUEST_TYPE,
  BUILDER_PQ_REGISTRATION_REQUEST_TYPE,
  BUILDER_PREREGISTRATION_REQUEST_TYPE,
  BYTES_PER_CELL,
  BYTES_PER_FIELD_ELEMENT,
  BYTES_PER_LOGS_BLOOM,
  CELLS_PER_EXT_BLOB,
  CONSOLIDATION_REQUEST_TYPE,
  DEPOSIT_REQUEST_TYPE,
  FIELD_ELEMENTS_PER_BLOB,
  ForkName,
  ForkPostElectra,
  ForkSeq,
  VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE,
  VALIDATOR_PREREGISTRATION_REQUEST_TYPE,
  VOLUNTARY_EXIT_REQUEST_TYPE,
  SWEEP_THRESHOLD_REQUEST_TYPE,
  WITHDRAWAL_REQUEST_TYPE,
} from "@lodestar/params";
import {
  BlobsBundle,
  ExecutionPayload,
  ExecutionRequests,
  Root,
  Wei,
  bellatrix,
  capella,
  deneb,
  gloas,
  heze,
  izar,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {BlobAndProofV2} from "@lodestar/types/fulu";
import {
  BlobCellsAndProofs,
  ExecutionPayloadStatus,
  ExecutionRequestType,
  PayloadAttributes,
  VersionedHashes,
  isExecutionRequestType,
} from "./interface.js";
import {WithdrawalV1} from "./payloadIdCache.js";
import {
  DATA,
  QUANTITY,
  bytesToData,
  dataIntoBytes,
  dataToBytes,
  numToQuantity,
  quantityToBigint,
  quantityToNum,
} from "./utils.js";

export type EngineApiRpcParamTypes = {
  /**
   * 1. Object - Instance of ExecutionPayload
   */
  engine_newPayloadV1: [ExecutionPayloadRpc];
  engine_newPayloadV2: [ExecutionPayloadRpc];
  engine_newPayloadV3: [ExecutionPayloadRpc, VersionedHashesRpc, DATA];
  engine_newPayloadV4: [ExecutionPayloadRpc, VersionedHashesRpc, DATA, ExecutionRequestsRpc];
  engine_newPayloadV5: [ExecutionPayloadRpc, VersionedHashesRpc, DATA, ExecutionRequestsRpc];
  /**
   * 1. Object - Payload validity status with respect to the consensus rules:
   *   - blockHash: DATA, 32 Bytes - block hash value of the payload
   *   - status: String: VALID|INVALID - result of the payload validation with respect to the proof-of-stake consensus rules
   */
  engine_forkchoiceUpdatedV1: [
    forkChoiceData: {headBlockHash: DATA; safeBlockHash: DATA; finalizedBlockHash: DATA},
    payloadAttributes?: PayloadAttributesRpc,
  ];
  engine_forkchoiceUpdatedV2: [
    forkChoiceData: {headBlockHash: DATA; safeBlockHash: DATA; finalizedBlockHash: DATA},
    payloadAttributes?: PayloadAttributesRpc,
  ];
  engine_forkchoiceUpdatedV3: [
    forkChoiceData: {headBlockHash: DATA; safeBlockHash: DATA; finalizedBlockHash: DATA},
    payloadAttributes?: PayloadAttributesRpc,
  ];
  engine_forkchoiceUpdatedV4: [
    forkChoiceData: {headBlockHash: DATA; safeBlockHash: DATA; finalizedBlockHash: DATA},
    payloadAttributes?: PayloadAttributesRpc,
    custodyColumns?: DATA | null,
  ];
  /**
   * 1. payloadId: QUANTITY, 64 Bits - Identifier of the payload building process
   */
  engine_getPayloadV1: [QUANTITY];
  engine_getPayloadV2: [QUANTITY];
  engine_getPayloadV3: [QUANTITY];
  engine_getPayloadV4: [QUANTITY];
  engine_getPayloadV5: [QUANTITY];
  engine_getPayloadV6: [QUANTITY];

  /**
   * 1. Array of DATA - Array of block_hash field values of the ExecutionPayload structure
   *  */
  engine_getPayloadBodiesByHashV2: DATA[][];

  /**
   * Object - Instance of ClientVersion
   */
  engine_getClientVersionV1: [ClientVersionRpc];

  engine_getBlobsV2: [DATA[]];

  /**
   * 1. Array of DATA - blob versioned hashes
   * 2. DATA, 16 Bytes - bitarray of the cell indices to return
   */
  engine_getBlobsV4: [DATA[], DATA];

  engine_exchangeCapabilities: [string[]];
};

export type PayloadStatus = {
  status: ExecutionPayloadStatus;
  latestValidHash: DATA | null;
  validationError: string | null;
};

export type EngineApiRpcReturnTypes = {
  /**
   * Object - Response object:
   * - status: String - the result of the payload execution:
   */
  engine_newPayloadV1: PayloadStatus;
  engine_newPayloadV2: PayloadStatus;
  engine_newPayloadV3: PayloadStatus;
  engine_newPayloadV4: PayloadStatus;
  engine_newPayloadV5: PayloadStatus;
  engine_forkchoiceUpdatedV1: {
    payloadStatus: PayloadStatus;
    payloadId: QUANTITY | null;
  };
  engine_forkchoiceUpdatedV2: {
    payloadStatus: PayloadStatus;
    payloadId: QUANTITY | null;
  };
  engine_forkchoiceUpdatedV3: {
    payloadStatus: PayloadStatus;
    payloadId: QUANTITY | null;
  };
  engine_forkchoiceUpdatedV4: {
    payloadStatus: PayloadStatus;
    payloadId: QUANTITY | null;
  };
  /**
   * payloadId | Error: QUANTITY, 64 Bits - Identifier of the payload building process
   */
  engine_getPayloadV1: ExecutionPayloadRpc;
  engine_getPayloadV2: ExecutionPayloadResponse;
  engine_getPayloadV3: ExecutionPayloadResponse;
  engine_getPayloadV4: ExecutionPayloadResponse;
  engine_getPayloadV5: ExecutionPayloadResponse;
  engine_getPayloadV6: ExecutionPayloadResponse;

  engine_getPayloadBodiesByHashV2: (ExecutionPayloadBodyV2Rpc | null)[];

  engine_getClientVersionV1: ClientVersionRpc[];

  engine_getBlobsV2: BlobAndProofV2Rpc[] | null;

  engine_getBlobsV4: (BlobCellsAndProofsV1Rpc | null)[] | null;

  engine_exchangeCapabilities: string[];
};

type ExecutionPayloadRpcWithValue = {
  executionPayload: ExecutionPayloadRpc;
  // even though CL tracks this as executionPayloadValue, EL returns this as blockValue
  blockValue: QUANTITY;
  blobsBundle?: BlobsBundleRpc;
  executionRequests?: ExecutionRequestsRpc;
  shouldOverrideBuilder?: boolean;
};
type ExecutionPayloadResponse = ExecutionPayloadRpcWithValue;

export type ExecutionPayloadBodyRpc = {
  transactions: DATA[];
  withdrawals: WithdrawalV1[] | null | undefined;
};

export type ExecutionPayloadBody = {
  transactions: bellatrix.Transactions;
  withdrawals: capella.Withdrawals | null;
};

/** engine_getPayloadBodiesByHashV2 (Amsterdam): adds the RLP-encoded block access list, or null if the EL has pruned it */
export type ExecutionPayloadBodyV2Rpc = ExecutionPayloadBodyRpc & {
  blockAccessList?: DATA | null;
};

export type ExecutionPayloadBodyV2 = ExecutionPayloadBody & {
  blockAccessList: Uint8Array | null;
};

export type ExecutionPayloadRpc = {
  parentHash: DATA; // 32 bytes
  feeRecipient: DATA; // 20 bytes
  stateRoot: DATA; // 32 bytes
  receiptsRoot: DATA; // 32 bytes
  logsBloom: DATA; // 256 bytes
  prevRandao: DATA; // 32 bytes
  blockNumber: QUANTITY;
  gasLimit: QUANTITY;
  gasUsed: QUANTITY;
  timestamp: QUANTITY;
  extraData: DATA; // 0 to 32 bytes
  baseFeePerGas: QUANTITY;
  blockHash: DATA; // 32 bytes
  transactions: DATA[];
  withdrawals?: WithdrawalRpc[]; // Capella hardfork
  blobGasUsed?: QUANTITY; // DENEB
  excessBlobGas?: QUANTITY; // DENEB
  blockAccessList?: DATA; // GLOAS:EIP-7928
  slotNumber?: QUANTITY; // GLOAS:EIP-7843
};

export type WithdrawalRpc = {
  index: QUANTITY;
  validatorIndex: QUANTITY;
  address: DATA;
  amount: QUANTITY;
};

/**
 * ExecutionRequestsRpc holds at most 7 elements and no repeated type, ordered by
 * the single-byte request type prefix:
 * - ssz'ed DepositRequests                  (0x00)
 * - ssz'ed WithdrawalRequests               (0x01)
 * - ssz'ed ConsolidationRequests            (0x02)
 * - ssz'ed BuilderDepositRequests           (0x03)
 * - ssz'ed BuilderExitRequests              (0x04)
 * - ssz'ed ValidatorPQRegistrationRequests  (0x05)
 * - ssz'ed BuilderPQRegistrationRequests    (0x06)
 */
export type ExecutionRequestsRpc = (
  | DepositRequestsRpc
  | WithdrawalRequestsRpc
  | ConsolidationRequestsRpc
  | BuilderDepositRequestsRpc
  | BuilderExitRequestsRpc
  | ValidatorPqRegistrationRequestsRpc
  | BuilderPqRegistrationRequestsRpc
)[];

export type DepositRequestsRpc = DATA;
export type WithdrawalRequestsRpc = DATA;
export type ConsolidationRequestsRpc = DATA;
export type BuilderDepositRequestsRpc = DATA;
export type BuilderExitRequestsRpc = DATA;
export type ValidatorPqRegistrationRequestsRpc = DATA;
export type BuilderPqRegistrationRequestsRpc = DATA;

export type BlobAndProofV2Rpc = {
  blob: DATA;
  proofs: DATA[];
};

/** Only the requested cells in ascending index order, `null` for a requested cell the EL does not have */
export type BlobCellsAndProofsV1Rpc = {
  blob_cells: (DATA | null)[];
  proofs: (DATA | null)[];
};

export const BLOB_BYTES = BYTES_PER_FIELD_ELEMENT * FIELD_ELEMENTS_PER_BLOB;
export const PROOF_BYTES = 48;

export type VersionedHashesRpc = DATA[];

export type PayloadAttributesRpc = {
  /** QUANTITY, 64 Bits - value for the timestamp field of the new payload */
  timestamp: QUANTITY;
  /** DATA, 32 Bytes - value for the prevRandao field of the new payload */
  prevRandao: DATA;
  /** DATA, 20 Bytes - suggested value for the coinbase field of the new payload */
  suggestedFeeRecipient: DATA;
  withdrawals?: WithdrawalRpc[];
  /** DATA, 32 Bytes - value for the parentBeaconBlockRoot to be used for building block */
  parentBeaconBlockRoot?: DATA;
  /** QUANTITY, 64 Bits - value for the slot number field of the new payload (EIP-7843) */
  slotNumber?: QUANTITY;
  /** QUANTITY, 64 Bits - target value for the gasLimit field of the new payload (GLOAS, execution-apis#796) */
  targetGasLimit?: QUANTITY;
};

export type ClientVersionRpc = {
  /** ClientCode */
  code: string;
  /** string, Human-readable name of the client */
  name: string;
  /** string, the version string of the current implementation */
  version: string;
  /** DATA, 4 bytes - first four bytes of the latest commit hash of this build  */
  commit: DATA;
};

export interface BlobsBundleRpc {
  commitments: DATA[]; // each 48 bytes
  blobs: DATA[]; // each 4096 * 32 = 131072 bytes
  proofs: DATA[]; // some ELs could also provide proofs, each 48 bytes
}

export function serializeExecutionPayload(fork: ForkName, data: ExecutionPayload): ExecutionPayloadRpc {
  const payload: ExecutionPayloadRpc = {
    parentHash: bytesToData(data.parentHash),
    feeRecipient: bytesToData(data.feeRecipient),
    stateRoot: bytesToData(data.stateRoot),
    receiptsRoot: bytesToData(data.receiptsRoot),
    logsBloom: bytesToData(data.logsBloom),
    prevRandao: bytesToData(data.prevRandao),
    blockNumber: numToQuantity(data.blockNumber),
    gasLimit: numToQuantity(data.gasLimit),
    gasUsed: numToQuantity(data.gasUsed),
    timestamp: numToQuantity(data.timestamp),
    extraData: bytesToData(data.extraData),
    baseFeePerGas: numToQuantity(data.baseFeePerGas),
    blockHash: bytesToData(data.blockHash),
    transactions: Array.from(data.transactions, (tran) => bytesToData(tran)),
  };

  // Capella adds withdrawals to the ExecutionPayload
  if (ForkSeq[fork] >= ForkSeq.capella) {
    const {withdrawals} = data as capella.ExecutionPayload;
    payload.withdrawals = withdrawals.map(serializeWithdrawal);
  }

  // DENEB adds blobGasUsed & excessBlobGas to the ExecutionPayload
  if (ForkSeq[fork] >= ForkSeq.deneb) {
    const {blobGasUsed, excessBlobGas} = data as deneb.ExecutionPayload;
    payload.blobGasUsed = numToQuantity(blobGasUsed);
    payload.excessBlobGas = numToQuantity(excessBlobGas);
  }

  // No changes in Electra

  if (ForkSeq[fork] >= ForkSeq.gloas) {
    const {blockAccessList, slotNumber} = data as gloas.ExecutionPayload;
    payload.blockAccessList = bytesToData(blockAccessList);
    payload.slotNumber = numToQuantity(slotNumber);
  }

  return payload;
}

export function serializeVersionedHashes(vHashes: VersionedHashes): VersionedHashesRpc {
  return vHashes.map(bytesToData);
}

export function hasPayloadValue(
  response: ExecutionPayloadResponse | ExecutionPayloadRpc
): response is ExecutionPayloadRpcWithValue {
  return (response as ExecutionPayloadRpcWithValue).blockValue !== undefined;
}

export function parseExecutionPayload(
  fork: ForkName,
  response: ExecutionPayloadResponse | ExecutionPayloadRpc
): {
  executionPayload: ExecutionPayload;
  executionPayloadValue: Wei;
  blobsBundle?: BlobsBundle;
  executionRequests?: ExecutionRequests;
  shouldOverrideBuilder?: boolean;
} {
  let data: ExecutionPayloadRpc;
  let executionPayloadValue: Wei;
  let blobsBundle: BlobsBundle | undefined;
  let executionRequests: ExecutionRequests | undefined;
  let shouldOverrideBuilder: boolean;

  if (hasPayloadValue(response)) {
    executionPayloadValue = quantityToBigint(response.blockValue);
    data = response.executionPayload;
    blobsBundle = response.blobsBundle ? parseBlobsBundle(response.blobsBundle) : undefined;
    executionRequests = response.executionRequests
      ? deserializeExecutionRequests(fork, response.executionRequests)
      : undefined;
    shouldOverrideBuilder = response.shouldOverrideBuilder ?? false;
  } else {
    data = response;
    // Just set it to zero as default
    executionPayloadValue = BigInt(0);
    blobsBundle = undefined;
    executionRequests = undefined;
    shouldOverrideBuilder = false;
  }

  const executionPayload = {
    parentHash: dataToBytes(data.parentHash, 32),
    feeRecipient: dataToBytes(data.feeRecipient, 20),
    stateRoot: dataToBytes(data.stateRoot, 32),
    receiptsRoot: dataToBytes(data.receiptsRoot, 32),
    logsBloom: dataToBytes(data.logsBloom, BYTES_PER_LOGS_BLOOM),
    prevRandao: dataToBytes(data.prevRandao, 32),
    blockNumber: quantityToNum(data.blockNumber),
    gasLimit: quantityToNum(data.gasLimit),
    gasUsed: quantityToNum(data.gasUsed),
    timestamp: quantityToNum(data.timestamp),
    extraData: dataToBytes(data.extraData, null),
    baseFeePerGas: quantityToBigint(data.baseFeePerGas),
    blockHash: dataToBytes(data.blockHash, 32),
    transactions: SerializedList.fromArray(data.transactions.map((tran) => dataToBytes(tran, null))),
  };

  if (ForkSeq[fork] >= ForkSeq.capella) {
    const {withdrawals} = data;
    // Geth can also reply with null
    if (withdrawals == null) {
      throw Error(
        `withdrawals missing for ${fork} >= capella executionPayload number=${executionPayload.blockNumber} hash=${data.blockHash}`
      );
    }
    (executionPayload as capella.ExecutionPayload).withdrawals = withdrawals.map((w) => deserializeWithdrawal(w));
  }

  // DENEB adds excessBlobGas to the ExecutionPayload
  if (ForkSeq[fork] >= ForkSeq.deneb) {
    const {blobGasUsed, excessBlobGas} = data;

    if (blobGasUsed == null) {
      throw Error(
        `blobGasUsed missing for ${fork} >= deneb executionPayload number=${executionPayload.blockNumber} hash=${data.blockHash}`
      );
    }
    if (excessBlobGas == null) {
      throw Error(
        `excessBlobGas missing for ${fork} >= deneb executionPayload number=${executionPayload.blockNumber} hash=${data.blockHash}`
      );
    }

    (executionPayload as deneb.ExecutionPayload).blobGasUsed = quantityToBigint(blobGasUsed);
    (executionPayload as deneb.ExecutionPayload).excessBlobGas = quantityToBigint(excessBlobGas);
  }

  // No changes in Electra

  if (ForkSeq[fork] >= ForkSeq.gloas) {
    const {blockAccessList, slotNumber} = data;
    if (blockAccessList == null) {
      throw Error(
        `blockAccessList missing for ${fork} >= gloas executionPayload number=${executionPayload.blockNumber} hash=${data.blockHash}`
      );
    }
    if (slotNumber == null) {
      throw Error(
        `slotNumber missing for ${fork} >= gloas executionPayload number=${executionPayload.blockNumber} hash=${data.blockHash}`
      );
    }
    (executionPayload as gloas.ExecutionPayload).blockAccessList = dataToBytes(blockAccessList, null);
    (executionPayload as gloas.ExecutionPayload).slotNumber = quantityToNum(slotNumber);
  }

  return {executionPayload, executionPayloadValue, blobsBundle, executionRequests, shouldOverrideBuilder};
}

export function serializePayloadAttributes(data: PayloadAttributes): PayloadAttributesRpc {
  return {
    timestamp: numToQuantity(data.timestamp),
    prevRandao: bytesToData(data.prevRandao),
    suggestedFeeRecipient: data.suggestedFeeRecipient,
    withdrawals: data.withdrawals?.map(serializeWithdrawal),
    parentBeaconBlockRoot: data.parentBeaconBlockRoot ? bytesToData(data.parentBeaconBlockRoot) : undefined,
    slotNumber: data.slotNumber !== undefined ? numToQuantity(data.slotNumber) : undefined,
    targetGasLimit: data.targetGasLimit !== undefined ? numToQuantity(data.targetGasLimit) : undefined,
  };
}

export function serializeBeaconBlockRoot(data: Root): DATA {
  return bytesToData(data);
}

export function deserializePayloadAttributes(data: PayloadAttributesRpc): PayloadAttributes {
  return {
    timestamp: quantityToNum(data.timestamp),
    prevRandao: dataToBytes(data.prevRandao, 32),
    // DATA is anyway a hex string, so we can just track it as a hex string to
    // avoid any conversions
    suggestedFeeRecipient: data.suggestedFeeRecipient,
    withdrawals: data.withdrawals?.map((withdrawal) => deserializeWithdrawal(withdrawal)),
    parentBeaconBlockRoot: data.parentBeaconBlockRoot ? dataToBytes(data.parentBeaconBlockRoot, 32) : undefined,
    slotNumber: data.slotNumber !== undefined ? quantityToNum(data.slotNumber) : undefined,
    targetGasLimit: data.targetGasLimit !== undefined ? quantityToBigint(data.targetGasLimit) : undefined,
  };
}

export function parseBlobsBundle(data: BlobsBundleRpc): BlobsBundle {
  return {
    // As of Nov 17th 2022 according to Dan's tests Geth returns null if no blobs in block
    commitments: (data.commitments ?? []).map((kzg) => dataToBytes(kzg, 48)),
    blobs: (data.blobs ?? []).map((blob) => dataToBytes(blob, BLOB_BYTES)),
    proofs: (data.proofs ?? []).map((kzg) => dataToBytes(kzg, PROOF_BYTES)),
  };
}

export function serializeBlobsBundle(data: BlobsBundle): BlobsBundleRpc {
  return {
    commitments: data.commitments.map((kzg) => bytesToData(kzg)),
    blobs: data.blobs.map((blob) => bytesToData(blob)),
    proofs: data.proofs.map((proof) => bytesToData(proof)),
  };
}

export function serializeWithdrawal(withdrawal: capella.Withdrawal): WithdrawalRpc {
  return {
    index: numToQuantity(withdrawal.index),
    validatorIndex: numToQuantity(withdrawal.validatorIndex),
    address: bytesToData(withdrawal.address),
    // Both CL and EL now deal in Gwei, just little-endian to big-endian conversion required
    amount: numToQuantity(withdrawal.amount),
  };
}

export function deserializeWithdrawal(serialized: WithdrawalRpc): capella.Withdrawal {
  return {
    index: quantityToNum(serialized.index),
    validatorIndex: quantityToNum(serialized.validatorIndex),
    address: dataToBytes(serialized.address, 20),
    // Both CL and EL now deal in Gwei, just big-endian to little-endian conversion required
    amount: quantityToBigint(serialized.amount),
  } as capella.Withdrawal;
}

/**
 * Serialize requests prefixed with a single-byte requestType in one allocation
 */
function serializePrefixedRequests<T>(type: Type<T>, requests: T, requestType: ExecutionRequestType): Uint8Array {
  const uint8Array = new Uint8Array(1 + type.value_serializedSize(requests));
  const dataView = new DataView(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength);
  uint8Array[0] = requestType;
  type.value_serializeToBytes({uint8Array, dataView}, 1, requests);

  return uint8Array;
}

/**
 * This is identical to get_execution_requests_list in
 * https://github.com/ethereum/consensus-specs/blob/v1.5.0-alpha.8/specs/electra/beacon-chain.md#new-get_execution_requests_list
 *
 * Gloas extends the list with builder deposits (0x03) and builder exits (0x04) per
 * https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.11/specs/gloas/beacon-chain.md#modified-get_execution_requests_list
 */
export function serializeExecutionRequestsToBytes(fork: ForkName, executionRequests: ExecutionRequests): Uint8Array[] {
  const {deposits, withdrawals, consolidations} = executionRequests;
  const result: Uint8Array[] = [];

  if (deposits.length !== 0) {
    result.push(serializePrefixedRequests(ssz.electra.DepositRequests, deposits, DEPOSIT_REQUEST_TYPE));
  }

  if (withdrawals.length !== 0) {
    result.push(serializePrefixedRequests(ssz.electra.WithdrawalRequests, withdrawals, WITHDRAWAL_REQUEST_TYPE));
  }

  if (consolidations.length !== 0) {
    result.push(
      serializePrefixedRequests(ssz.electra.ConsolidationRequests, consolidations, CONSOLIDATION_REQUEST_TYPE)
    );
  }

  if (ForkSeq[fork] >= ForkSeq.gloas) {
    const {builderDeposits, builderExits} = executionRequests as gloas.ExecutionRequests;

    if (builderDeposits.length !== 0) {
      result.push(
        serializePrefixedRequests(ssz.gloas.BuilderDepositRequests, builderDeposits, BUILDER_DEPOSIT_REQUEST_TYPE)
      );
    }

    if (builderExits.length !== 0) {
      result.push(serializePrefixedRequests(ssz.gloas.BuilderExitRequests, builderExits, BUILDER_EXIT_REQUEST_TYPE));
    }
  }

  if (ForkSeq[fork] >= ForkSeq.heze) {
    const {validatorPqRegistrations, builderPqRegistrations} = executionRequests as heze.ExecutionRequests;

    if (validatorPqRegistrations.length !== 0) {
      result.push(
        serializePrefixedRequests(
          ssz.heze.ValidatorPQRegistrationRequests,
          validatorPqRegistrations,
          VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE
        )
      );
    }

    if (builderPqRegistrations.length !== 0) {
      result.push(
        serializePrefixedRequests(
          ssz.heze.BuilderPQRegistrationRequests,
          builderPqRegistrations,
          BUILDER_PQ_REGISTRATION_REQUEST_TYPE
        )
      );
    }
  }

  if (ForkSeq[fork] >= ForkSeq.izar) {
    const {validatorPreregistrations, builderPreregistrations, voluntaryExits, sweepThresholds} =
      executionRequests as izar.ExecutionRequests;

    if (validatorPreregistrations.length !== 0) {
      result.push(
        serializePrefixedRequests(
          ssz.izar.ValidatorPreregistrationRequests,
          validatorPreregistrations,
          VALIDATOR_PREREGISTRATION_REQUEST_TYPE
        )
      );
    }

    if (builderPreregistrations.length !== 0) {
      result.push(
        serializePrefixedRequests(
          ssz.izar.BuilderPreregistrationRequests,
          builderPreregistrations,
          BUILDER_PREREGISTRATION_REQUEST_TYPE
        )
      );
    }

    if (voluntaryExits.length !== 0) {
      result.push(
        serializePrefixedRequests(ssz.izar.VoluntaryExitRequests, voluntaryExits, VOLUNTARY_EXIT_REQUEST_TYPE)
      );
    }

    if (sweepThresholds.length !== 0) {
      result.push(
        serializePrefixedRequests(ssz.izar.SweepThresholdRequests, sweepThresholds, SWEEP_THRESHOLD_REQUEST_TYPE)
      );
    }
  }

  return result;
}

export function serializeExecutionRequests(fork: ForkName, executionRequests: ExecutionRequests): ExecutionRequestsRpc {
  return serializeExecutionRequestsToBytes(fork, executionRequests).map(bytesToData);
}

export function deserializeExecutionRequestsFromBytes(fork: ForkName, serialized: Uint8Array[]): ExecutionRequests {
  const result: ExecutionRequests =
    ForkSeq[fork] >= ForkSeq.izar
      ? {
          deposits: [],
          withdrawals: [],
          consolidations: [],
          builderDeposits: [],
          builderExits: [],
          validatorPqRegistrations: [],
          builderPqRegistrations: [],
          validatorPreregistrations: [],
          builderPreregistrations: [],
          voluntaryExits: [],
          sweepThresholds: [],
        }
      : ForkSeq[fork] >= ForkSeq.heze
        ? {
            deposits: [],
            withdrawals: [],
            consolidations: [],
            builderDeposits: [],
            builderExits: [],
            validatorPqRegistrations: [],
            builderPqRegistrations: [],
          }
        : ForkSeq[fork] >= ForkSeq.gloas
          ? {deposits: [], withdrawals: [], consolidations: [], builderDeposits: [], builderExits: []}
          : {deposits: [], withdrawals: [], consolidations: []};

  let prevRequestType: ExecutionRequestType | undefined;

  for (const prefixedRequests of serialized) {
    if (prefixedRequests.length === 0) {
      throw Error("Invalid request type, request must be prefixed with its type");
    }

    const currentRequestType = prefixedRequests[0];

    if (!isExecutionRequestType(currentRequestType)) {
      throw Error(`Invalid request type currentRequestType=${currentRequestType}`);
    }

    const requests = prefixedRequests.subarray(1);

    if (requests.length === 0) {
      throw Error(
        `Request with empty data must be excluded from execution requests currentRequestType=${currentRequestType}`
      );
    }

    if (prevRequestType !== undefined && prevRequestType >= currentRequestType) {
      throw Error(
        `Current request type must be larger than previous request type prevRequestType=${prevRequestType} currentRequestType=${currentRequestType}`
      );
    }

    switch (currentRequestType) {
      case DEPOSIT_REQUEST_TYPE: {
        result.deposits = sszTypesFor(fork as ForkPostElectra).DepositRequests.deserialize(requests);
        break;
      }
      case WITHDRAWAL_REQUEST_TYPE: {
        result.withdrawals = ssz.electra.WithdrawalRequests.deserialize(requests);
        break;
      }
      case CONSOLIDATION_REQUEST_TYPE: {
        result.consolidations = ssz.electra.ConsolidationRequests.deserialize(requests);
        break;
      }
      case BUILDER_DEPOSIT_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.gloas) {
          throw Error(`Builder deposit request is not supported pre-gloas fork=${fork}`);
        }
        (result as gloas.ExecutionRequests).builderDeposits = ssz.gloas.BuilderDepositRequests.deserialize(requests);
        break;
      }
      case BUILDER_EXIT_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.gloas) {
          throw Error(`Builder exit request is not supported pre-gloas fork=${fork}`);
        }
        (result as gloas.ExecutionRequests).builderExits = ssz.gloas.BuilderExitRequests.deserialize(requests);
        break;
      }
      case VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.heze) {
          throw Error(`Validator PQ registration request is not supported pre-heze fork=${fork}`);
        }
        (result as heze.ExecutionRequests).validatorPqRegistrations =
          ssz.heze.ValidatorPQRegistrationRequests.deserialize(requests);
        break;
      }
      case BUILDER_PQ_REGISTRATION_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.heze) {
          throw Error(`Builder PQ registration request is not supported pre-heze fork=${fork}`);
        }
        (result as heze.ExecutionRequests).builderPqRegistrations =
          ssz.heze.BuilderPQRegistrationRequests.deserialize(requests);
        break;
      }
      case VALIDATOR_PREREGISTRATION_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.izar) {
          throw Error(`Validator preregistration request is not supported pre-izar fork=${fork}`);
        }
        (result as izar.ExecutionRequests).validatorPreregistrations =
          ssz.izar.ValidatorPreregistrationRequests.deserialize(requests);
        break;
      }
      case BUILDER_PREREGISTRATION_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.izar) {
          throw Error(`Builder preregistration request is not supported pre-izar fork=${fork}`);
        }
        (result as izar.ExecutionRequests).builderPreregistrations =
          ssz.izar.BuilderPreregistrationRequests.deserialize(requests);
        break;
      }
      case VOLUNTARY_EXIT_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.izar) {
          throw Error(`Voluntary exit request is not supported pre-izar fork=${fork}`);
        }
        (result as izar.ExecutionRequests).voluntaryExits = ssz.izar.VoluntaryExitRequests.deserialize(requests);
        break;
      }
      case SWEEP_THRESHOLD_REQUEST_TYPE: {
        if (ForkSeq[fork] < ForkSeq.izar) {
          throw Error(`Sweep threshold request is not supported pre-izar fork=${fork}`);
        }
        (result as izar.ExecutionRequests).sweepThresholds = ssz.izar.SweepThresholdRequests.deserialize(requests);
        break;
      }
    }
    prevRequestType = currentRequestType;
  }

  return result;
}

export function deserializeExecutionRequests(fork: ForkName, serialized: ExecutionRequestsRpc): ExecutionRequests {
  return deserializeExecutionRequestsFromBytes(
    fork,
    serialized.map((data) => dataToBytes(data, null))
  );
}

export function deserializeExecutionPayloadBody(data: ExecutionPayloadBodyRpc | null): ExecutionPayloadBody | null {
  return data
    ? {
        transactions: SerializedList.fromArray(data.transactions.map((tran) => dataToBytes(tran, null))),
        withdrawals: data.withdrawals ? data.withdrawals.map(deserializeWithdrawal) : null,
      }
    : null;
}

export function deserializeExecutionPayloadBodyV2(
  data: ExecutionPayloadBodyV2Rpc | null
): ExecutionPayloadBodyV2 | null {
  const body = deserializeExecutionPayloadBody(data);
  return body
    ? {...body, blockAccessList: data?.blockAccessList ? dataToBytes(data.blockAccessList, null) : null}
    : null;
}

export function serializeExecutionPayloadBodyV2(data: ExecutionPayloadBodyV2 | null): ExecutionPayloadBodyV2Rpc | null {
  const body = serializeExecutionPayloadBody(data);
  return body ? {...body, blockAccessList: data?.blockAccessList ? bytesToData(data.blockAccessList) : null} : null;
}

export function serializeExecutionPayloadBody(data: ExecutionPayloadBody | null): ExecutionPayloadBodyRpc | null {
  return data
    ? {
        transactions: Array.from(data.transactions, (tran) => bytesToData(tran)),
        withdrawals: data.withdrawals ? data.withdrawals.map(serializeWithdrawal) : null,
      }
    : null;
}

export function deserializeBlobAndProofsV2(data: BlobAndProofV2Rpc): BlobAndProofV2 {
  return {
    blob: dataToBytes(data.blob, BLOB_BYTES),
    proofs: data.proofs.map((proof) => dataToBytes(proof, PROOF_BYTES)),
  };
}

export function deserializeBlobCellsAndProofsV1(
  data: BlobCellsAndProofsV1Rpc,
  requestedCount: number
): BlobCellsAndProofs {
  if (data.blob_cells.length !== requestedCount || data.proofs.length !== requestedCount) {
    throw Error(
      `Invalid blob cells response cells=${data.blob_cells.length} proofs=${data.proofs.length} requested=${requestedCount}`
    );
  }
  const cells = data.blob_cells.map((cell) => (cell === null ? null : dataToBytes(cell, BYTES_PER_CELL)));
  const proofs = data.proofs.map((proof) => (proof === null ? null : dataToBytes(proof, PROOF_BYTES)));
  for (let i = 0; i < requestedCount; i++) {
    if ((cells[i] === null) !== (proofs[i] === null)) {
      throw Error(`Blob cells response has a cell without its proof at position ${i}`);
    }
  }
  return {cells, proofs};
}

/**
 * Like deserializeBlobAndProofsV2, but the blob is decoded into `buffer` and is only valid until it is reused.
 * Proofs get their own memory because they outlive the request as `DataColumnSidecar.kzgProofs`.
 */
export function deserializeBlobAndProofsV2IntoBytes(data: BlobAndProofV2Rpc, buffer: Uint8Array): BlobAndProofV2 {
  if (buffer.length !== BLOB_BYTES) {
    throw Error(`Invalid buffer length ${buffer.length}, expected ${BLOB_BYTES} to hold a blob`);
  }

  // https://github.com/ethereum/execution-apis/blob/main/src/engine/osaka.md#blobandproofv2
  // proofs MUST contain exactly CELLS_PER_EXT_BLOB cell proofs.
  if (data.proofs.length !== CELLS_PER_EXT_BLOB) {
    throw Error(`Invalid proofs length ${data.proofs.length}, expected ${CELLS_PER_EXT_BLOB}`);
  }

  return {
    blob: dataIntoBytes(data.blob, buffer),
    proofs: data.proofs.map((proof) => dataToBytes(proof, PROOF_BYTES)),
  };
}

export function assertReqSizeLimit(blockHashesReqCount: number, count: number): void {
  if (blockHashesReqCount > count) {
    throw new Error(`Requested blocks must not be > ${count}`);
  }
  return;
}
