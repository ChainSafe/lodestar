import {byteArrayEquals} from "@chainsafe/ssz";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {pruneSetToMax} from "@lodestar/utils";
import {PayloadAttributesRpc} from "./types.js";
import {DATA, QUANTITY} from "./utils.js";

// Idealy this only need to be set to the max head reorgs number
const MAX_PAYLOAD_IDS = SLOTS_PER_EPOCH;

// An execution engine can produce a payload id anywhere the uint64 range
// Since we do no processing with this id, we have no need to deserialize it
export type PayloadId = string;

/** Payload id returned by the engine and when the payload was requested from it, monotonic `performance.now()` ms */
export type PreparedPayloadId = {payloadId: PayloadId; preparedAtMs: number};

export type WithdrawalV1 = {
  index: QUANTITY;
  validatorIndex: QUANTITY;
  address: DATA;
  amount: QUANTITY;
};

type FcuAttributes = {headBlockHash: DATA} & Omit<
  PayloadAttributesRpc,
  "withdrawals" | "inclusionListTransactions" | "inclusionLists"
> & {
    inclusionLists?: Uint8Array[][];
  };

export class PayloadIdCache {
  private readonly payloadIdByFcuAttributes = new Map<
    string,
    PreparedPayloadId & {fullKey: string; inclusionLists?: Uint8Array[][]}
  >();

  getFullKey({headBlockHash, timestamp, prevRandao, suggestedFeeRecipient}: FcuAttributes): string {
    return `${headBlockHash}-${timestamp}-${prevRandao}-${suggestedFeeRecipient}`;
  }
  getKey({timestamp}: Pick<FcuAttributes, "timestamp">): string {
    return timestamp;
  }

  hasPayload(fcuAttributes: Pick<FcuAttributes, "timestamp">): boolean {
    const key = this.getKey(fcuAttributes);
    return this.payloadIdByFcuAttributes.get(key) !== undefined;
  }

  add(fcuAttributes: FcuAttributes, payloadId: PayloadId): void {
    const key = this.getKey(fcuAttributes);
    const fullKey = this.getFullKey(fcuAttributes);
    const {inclusionLists} = fcuAttributes;
    this.payloadIdByFcuAttributes.set(key, {
      payloadId,
      preparedAtMs: performance.now(),
      fullKey,
      inclusionLists,
    });
  }

  prune(): void {
    // This is not so optimized function, but could maintain a 2d array may be?
    pruneSetToMax(this.payloadIdByFcuAttributes, MAX_PAYLOAD_IDS);
  }

  get(fcuAttributes: FcuAttributes): PreparedPayloadId | undefined {
    const key = this.getKey(fcuAttributes);
    const fullKey = this.getFullKey(fcuAttributes);
    const payloadInfo = this.payloadIdByFcuAttributes.get(key);
    return payloadInfo?.fullKey === fullKey &&
      isSameInclusionLists(payloadInfo.inclusionLists, fcuAttributes.inclusionLists)
      ? {payloadId: payloadInfo.payloadId, preparedAtMs: payloadInfo.preparedAtMs}
      : undefined;
  }
}

function isSameInclusionLists(a?: Uint8Array[][], b?: Uint8Array[][]): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return (
    a.length === b.length &&
    a.every(
      (list, position) =>
        list.length === b[position].length && list.every((tx, i) => byteArrayEquals(tx, b[position][i]))
    )
  );
}
