import {ForkName} from "@lodestar/params";
import {Slot, ssz} from "@lodestar/types";
import {GWEI_TO_WEI} from "@lodestar/utils";
import {computeExecutionBlockHash} from "../../../src/services/executionPayloadBid.js";
import {BuiltPayload} from "../../../src/services/payloadStore.js";

export function mockBuiltPayload({
  sourceId = "el",
  slot = 1,
  parentHash = Buffer.alloc(32, 1),
  blockHash = Buffer.alloc(32, 2),
  parentBlockRoot,
  prevRandao = Buffer.alloc(32, 3),
  valueGwei = 1_000_000_000,
  gasLimit = 30_000_000,
}: {
  sourceId?: string;
  slot?: Slot;
  parentHash?: Uint8Array;
  blockHash?: Uint8Array;
  /** Set the block hash of the payload as built on this parent beacon block, instead of `blockHash` */
  parentBlockRoot?: Uint8Array;
  prevRandao?: Uint8Array;
  valueGwei?: number;
  gasLimit?: number;
} = {}): BuiltPayload {
  const executionPayload = ssz.gloas.ExecutionPayload.defaultValue();
  executionPayload.parentHash = parentHash;
  executionPayload.blockHash = blockHash;
  executionPayload.prevRandao = prevRandao;
  executionPayload.gasLimit = gasLimit;
  executionPayload.slotNumber = slot;
  const executionRequests = ssz.gloas.ExecutionRequests.defaultValue();
  if (parentBlockRoot !== undefined) {
    executionPayload.blockHash = computeExecutionBlockHash(
      {fork: ForkName.gloas, executionPayload, executionRequests},
      parentBlockRoot
    );
  }
  return {
    sourceId,
    executionPayload,
    executionRequests,
    blobsBundle: ssz.fulu.BlobsBundle.defaultValue(),
    executionPayloadValue: BigInt(valueGwei) * GWEI_TO_WEI,
  };
}
