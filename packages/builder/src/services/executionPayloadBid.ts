import {computeExecutionBlockHash as computeExecutionBlockHashNative} from "@lodestar/native/execution-block-hash";
import {ForkName, type ForkPostGloas, ForkSeq, INCLUSION_LIST_COMMITTEE_SIZE, isForkPostHeze} from "@lodestar/params";
import type {
  BuilderIndex,
  ExecutionAddress,
  ExecutionPayloadBid,
  Root,
  RootHex,
  Slot,
  gloas,
  heze,
} from "@lodestar/types";
import {ssz, sszTypesFor} from "@lodestar/types";
import {LodestarError, byteArrayEquals, toRootHex} from "@lodestar/utils";
import type {BuiltPayload, PayloadAttributes} from "./payloadSource.js";

type CommonBidInput<F extends ForkPostGloas> = {
  slot: Slot;
  parentBlockRoot: Root;
  /**
   * Payload attributes of the beacon node used for this build. The bid does not commit to all of them, but an
   * envelope with a payload that does not match them is rejected on gossip and the bid is paid without a reveal.
   */
  payloadAttributes: Pick<PayloadAttributes, "prevRandao" | "timestamp" | "withdrawals">;
  builderIndex: BuilderIndex;
  feeRecipient: ExecutionAddress;
  /** Bid value in gwei */
  value: number;
  payload: BuiltPayload & {fork: F};
};

export type GloasBidInput = CommonBidInput<ForkName.gloas>;

export type HezeBidInput = CommonBidInput<ForkName.heze> & {
  inclusionListBits: heze.ExecutionPayloadBid["inclusionListBits"];
};

export type ExecutionPayloadBidInput = GloasBidInput | HezeBidInput;

export enum ExecutionPayloadBidErrorCode {
  INVALID_VALUE = "EXECUTION_PAYLOAD_BID_ERROR_INVALID_VALUE",
  INVALID_GAS_LIMIT = "EXECUTION_PAYLOAD_BID_ERROR_INVALID_GAS_LIMIT",
  SLOT_MISMATCH = "EXECUTION_PAYLOAD_BID_ERROR_SLOT_MISMATCH",
  BLOCK_HASH_EQUALS_PARENT = "EXECUTION_PAYLOAD_BID_ERROR_BLOCK_HASH_EQUALS_PARENT",
  INVALID_INCLUSION_LIST_BITS = "EXECUTION_PAYLOAD_BID_ERROR_INVALID_INCLUSION_LIST_BITS",
  PREV_RANDAO_MISMATCH = "EXECUTION_PAYLOAD_BID_ERROR_PREV_RANDAO_MISMATCH",
  TIMESTAMP_MISMATCH = "EXECUTION_PAYLOAD_BID_ERROR_TIMESTAMP_MISMATCH",
  WITHDRAWALS_MISMATCH = "EXECUTION_PAYLOAD_BID_ERROR_WITHDRAWALS_MISMATCH",
  EMPTY_TRANSACTION = "EXECUTION_PAYLOAD_BID_ERROR_EMPTY_TRANSACTION",
  BLOCK_HASH_MISMATCH = "EXECUTION_PAYLOAD_BID_ERROR_BLOCK_HASH_MISMATCH",
}

export type ExecutionPayloadBidErrorType =
  | {code: ExecutionPayloadBidErrorCode.INVALID_GAS_LIMIT; gasLimit: number}
  | {code: ExecutionPayloadBidErrorCode.SLOT_MISMATCH; slot: Slot; payloadSlot: Slot}
  | {code: ExecutionPayloadBidErrorCode.BLOCK_HASH_EQUALS_PARENT}
  | {code: ExecutionPayloadBidErrorCode.INVALID_INCLUSION_LIST_BITS; bitLen: number | undefined}
  | {
      code: ExecutionPayloadBidErrorCode.PREV_RANDAO_MISMATCH;
      expectedPrevRandao: RootHex;
      payloadPrevRandao: RootHex;
    }
  | {code: ExecutionPayloadBidErrorCode.TIMESTAMP_MISMATCH; expectedTimestamp: number; payloadTimestamp: number}
  | {code: ExecutionPayloadBidErrorCode.WITHDRAWALS_MISMATCH}
  | {code: ExecutionPayloadBidErrorCode.EMPTY_TRANSACTION; index: number}
  | {code: ExecutionPayloadBidErrorCode.BLOCK_HASH_MISMATCH; blockHash: RootHex; computedBlockHash: RootHex}
  | {
      code: ExecutionPayloadBidErrorCode.INVALID_VALUE;
      value: number;
    };

export class ExecutionPayloadBidError extends LodestarError<ExecutionPayloadBidErrorType> {}

/**
 * Execution block hash of a built payload. The execution block header also commits to the parent beacon block
 * root and the execution requests, both are part of the envelope the payload is revealed in. An envelope with a
 * payload that advertises another block hash is rejected on gossip.
 */
export function computeExecutionBlockHash(
  {
    fork,
    executionPayload,
    executionRequests,
  }: Pick<BuiltPayload & {fork: ForkPostGloas}, "fork" | "executionPayload" | "executionRequests">,
  parentBlockRoot: Root
): Uint8Array {
  const forkTypes = sszTypesFor(fork);
  return computeExecutionBlockHashNative(
    ForkSeq[fork],
    forkTypes.ExecutionPayload.serialize(executionPayload),
    parentBlockRoot,
    forkTypes.ExecutionRequests.serialize(executionRequests)
  );
}

export function createExecutionPayloadBid(input: GloasBidInput): gloas.ExecutionPayloadBid;
export function createExecutionPayloadBid(input: HezeBidInput): heze.ExecutionPayloadBid;
export function createExecutionPayloadBid(input: ExecutionPayloadBidInput): ExecutionPayloadBid;
export function createExecutionPayloadBid(input: ExecutionPayloadBidInput): ExecutionPayloadBid {
  if (!Number.isSafeInteger(input.value) || input.value < 0) {
    throw new ExecutionPayloadBidError(
      {code: ExecutionPayloadBidErrorCode.INVALID_VALUE, value: input.value},
      `Invalid bid value value=${input.value}`
    );
  }

  const {fork, executionPayload, executionRequests, blobsBundle} = input.payload;
  if (executionPayload.gasLimit > Number.MAX_SAFE_INTEGER) {
    throw new ExecutionPayloadBidError({
      code: ExecutionPayloadBidErrorCode.INVALID_GAS_LIMIT,
      gasLimit: executionPayload.gasLimit,
    });
  }
  if (executionPayload.slotNumber !== input.slot) {
    throw new ExecutionPayloadBidError({
      code: ExecutionPayloadBidErrorCode.SLOT_MISMATCH,
      slot: input.slot,
      payloadSlot: executionPayload.slotNumber,
    });
  }
  if (byteArrayEquals(executionPayload.blockHash, executionPayload.parentHash)) {
    throw new ExecutionPayloadBidError({code: ExecutionPayloadBidErrorCode.BLOCK_HASH_EQUALS_PARENT});
  }
  const {prevRandao, timestamp, withdrawals} = input.payloadAttributes;
  if (!byteArrayEquals(executionPayload.prevRandao, prevRandao)) {
    throw new ExecutionPayloadBidError({
      code: ExecutionPayloadBidErrorCode.PREV_RANDAO_MISMATCH,
      expectedPrevRandao: toRootHex(prevRandao),
      payloadPrevRandao: toRootHex(executionPayload.prevRandao),
    });
  }
  if (executionPayload.timestamp !== timestamp) {
    throw new ExecutionPayloadBidError({
      code: ExecutionPayloadBidErrorCode.TIMESTAMP_MISMATCH,
      expectedTimestamp: timestamp,
      payloadTimestamp: executionPayload.timestamp,
    });
  }
  if (!ssz.capella.Withdrawals.equals(executionPayload.withdrawals, withdrawals)) {
    throw new ExecutionPayloadBidError({code: ExecutionPayloadBidErrorCode.WITHDRAWALS_MISMATCH});
  }
  for (let index = 0; index < executionPayload.transactions.length; index++) {
    if (executionPayload.transactions.getSize(index) === 0) {
      throw new ExecutionPayloadBidError({code: ExecutionPayloadBidErrorCode.EMPTY_TRANSACTION, index});
    }
  }
  const computedBlockHash = computeExecutionBlockHash(input.payload, input.parentBlockRoot);
  if (!byteArrayEquals(computedBlockHash, executionPayload.blockHash)) {
    throw new ExecutionPayloadBidError({
      code: ExecutionPayloadBidErrorCode.BLOCK_HASH_MISMATCH,
      blockHash: toRootHex(executionPayload.blockHash),
      computedBlockHash: toRootHex(computedBlockHash),
    });
  }
  const bid: gloas.ExecutionPayloadBid = {
    parentBlockHash: executionPayload.parentHash,
    parentBlockRoot: input.parentBlockRoot,
    blockHash: executionPayload.blockHash,
    prevRandao,
    feeRecipient: input.feeRecipient,
    gasLimit: BigInt(executionPayload.gasLimit),
    builderIndex: input.builderIndex,
    slot: input.slot,
    value: input.value,
    executionPayment: 0n,
    blobKzgCommitments: blobsBundle.commitments,
    executionRequestsRoot: sszTypesFor(fork).ExecutionRequests.hashTreeRoot(executionRequests),
  };

  if (isForkPostHeze(fork)) {
    const inclusionListBits = "inclusionListBits" in input ? input.inclusionListBits : undefined;
    if (inclusionListBits?.bitLen !== INCLUSION_LIST_COMMITTEE_SIZE) {
      throw new ExecutionPayloadBidError({
        code: ExecutionPayloadBidErrorCode.INVALID_INCLUSION_LIST_BITS,
        bitLen: inclusionListBits?.bitLen,
      });
    }
    return {...bid, inclusionListBits};
  }

  return bid;
}
