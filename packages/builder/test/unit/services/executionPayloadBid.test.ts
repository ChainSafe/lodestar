import {describe, expect, it} from "vitest";
import {SerializedList} from "@chainsafe/ssz";
import {ForkName, type ForkPostGloas} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {
  ExecutionPayloadBidError,
  ExecutionPayloadBidErrorCode,
  type ExecutionPayloadBidInput,
  computeExecutionBlockHash,
  createExecutionPayloadBid,
} from "../../../src/services/executionPayloadBid.js";
import type {BuiltPayload} from "../../../src/services/payloadSource.js";

const parentBlockRoot = Buffer.alloc(32, 1);

describe("createExecutionPayloadBid", () => {
  const slot = 10;
  const feeRecipient = Buffer.alloc(20, 2);
  const builderIndex = 7;
  const payloadAttributes = {prevRandao: Buffer.alloc(32, 5), timestamp: 0, withdrawals: []};

  it("constructs a Gloas bid from a built payload", () => {
    const payload = createBuiltPayload(ForkName.gloas);
    payload.executionPayload.gasLimit = 30_000_000;
    payload.executionRequests.deposits.push(ssz.gloas.DepositRequest.defaultValue());
    payload.blobsBundle.commitments.push(Buffer.alloc(48, 6));
    setBlockHash(payload);

    const bid = createExecutionPayloadBid({
      slot,
      parentBlockRoot,
      payloadAttributes,
      builderIndex,
      feeRecipient,
      value: 123,
      payload,
    });

    expect(bid).toEqual({
      parentBlockHash: payload.executionPayload.parentHash,
      parentBlockRoot,
      blockHash: payload.executionPayload.blockHash,
      prevRandao: payload.executionPayload.prevRandao,
      feeRecipient,
      gasLimit: 30_000_000n,
      builderIndex,
      slot,
      value: 123,
      executionPayment: 0n,
      blobKzgCommitments: payload.blobsBundle.commitments,
      executionRequestsRoot: ssz.gloas.ExecutionRequests.hashTreeRoot(payload.executionRequests),
    });
  });

  it.each([ForkName.gloas, ForkName.heze] as const)("rejects a %s payload with a different prevRandao", (fork) => {
    const payload = createBuiltPayload(fork);
    payload.executionPayload.prevRandao = Buffer.alloc(32, 6);
    const input = {
      slot,
      parentBlockRoot,
      payloadAttributes,
      builderIndex,
      feeRecipient,
      value: 1,
      payload,
    };

    expect(() => createExecutionPayloadBid(input)).toThrowError(
      expect.objectContaining({
        type: {
          code: ExecutionPayloadBidErrorCode.PREV_RANDAO_MISMATCH,
          expectedPrevRandao: `0x${"05".repeat(32)}`,
          payloadPrevRandao: `0x${"06".repeat(32)}`,
        },
      })
    );
  });

  it("rejects a payload with a different timestamp", () => {
    const payload = createBuiltPayload(ForkName.gloas);
    payload.executionPayload.timestamp = 12;

    expect(() =>
      createExecutionPayloadBid({
        slot,
        parentBlockRoot,
        payloadAttributes,
        builderIndex,
        feeRecipient,
        value: 1,
        payload,
      })
    ).toThrowError(
      expect.objectContaining({
        type: {code: ExecutionPayloadBidErrorCode.TIMESTAMP_MISMATCH, expectedTimestamp: 0, payloadTimestamp: 12},
      })
    );
  });

  it.each(["missing", "different"] as const)("rejects a payload with %s withdrawals", (kind) => {
    const withdrawal = ssz.capella.Withdrawal.defaultValue();
    const payload = createBuiltPayload(ForkName.gloas);
    if (kind === "different") payload.executionPayload.withdrawals.push({...withdrawal, amount: 1n});

    expect(() =>
      createExecutionPayloadBid({
        slot,
        parentBlockRoot,
        payloadAttributes: {...payloadAttributes, withdrawals: [withdrawal]},
        builderIndex,
        feeRecipient,
        value: 1,
        payload,
      })
    ).toThrowError(expect.objectContaining({type: {code: ExecutionPayloadBidErrorCode.WITHDRAWALS_MISMATCH}}));
  });

  it("rejects a payload with an empty transaction", () => {
    const payload = createBuiltPayload(ForkName.gloas);
    payload.executionPayload.transactions = SerializedList.fromArray([Buffer.alloc(1, 1), Buffer.alloc(0)]);

    expect(() =>
      createExecutionPayloadBid({
        slot,
        parentBlockRoot,
        payloadAttributes,
        builderIndex,
        feeRecipient,
        value: 1,
        payload,
      })
    ).toThrowError(expect.objectContaining({type: {code: ExecutionPayloadBidErrorCode.EMPTY_TRANSACTION, index: 1}}));
  });

  it.each([
    {
      name: "a payload changed after its block hash was set",
      change: (input: ExecutionPayloadBidInput) => {
        input.payload.executionPayload.stateRoot = Buffer.alloc(32, 9);
      },
    },
    {
      name: "a payload built on another parent block",
      change: (input: ExecutionPayloadBidInput) => {
        input.parentBlockRoot = Buffer.alloc(32, 9);
      },
    },
    {
      name: "a payload built with other execution requests",
      change: (input: ExecutionPayloadBidInput) => {
        input.payload.executionRequests.deposits.push(ssz.gloas.DepositRequest.defaultValue());
      },
    },
  ])("rejects $name", ({change}) => {
    const payload = createBuiltPayload(ForkName.gloas);
    const blockHash = toRootHex(payload.executionPayload.blockHash);
    const input = {slot, parentBlockRoot, payloadAttributes, builderIndex, feeRecipient, value: 1, payload};
    change(input);

    expect(() => createExecutionPayloadBid(input)).toThrowError(
      expect.objectContaining({
        type: {
          code: ExecutionPayloadBidErrorCode.BLOCK_HASH_MISMATCH,
          blockHash,
          computedBlockHash: expect.not.stringMatching(blockHash),
        },
      })
    );
  });

  it.each([Number("0x20000000000001"), Number("0xffffffffffffffff")])(
    "rejects an inexact payload gas limit %s",
    (gasLimit) => {
      const payload = createBuiltPayload(ForkName.gloas);
      payload.executionPayload.gasLimit = gasLimit;
      expect(() =>
        createExecutionPayloadBid({
          slot,
          parentBlockRoot,
          payloadAttributes,
          builderIndex,
          feeRecipient,
          value: 1,
          payload,
        })
      ).toThrowError(expect.objectContaining({type: {code: ExecutionPayloadBidErrorCode.INVALID_GAS_LIMIT, gasLimit}}));
    }
  );

  it("preserves the maximum safely representable gas limit", () => {
    const payload = createBuiltPayload(ForkName.gloas);
    payload.executionPayload.gasLimit = Number.MAX_SAFE_INTEGER;
    setBlockHash(payload);
    const bid = createExecutionPayloadBid({
      slot,
      parentBlockRoot,
      payloadAttributes,
      builderIndex,
      feeRecipient,
      value: 1,
      payload,
    });
    expect(bid.gasLimit).toBe(BigInt(Number.MAX_SAFE_INTEGER));
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid bid value %s",
    (value) => {
      expect(() =>
        createExecutionPayloadBid({
          slot,
          parentBlockRoot,
          payloadAttributes,
          builderIndex,
          feeRecipient,
          value,
          payload: createBuiltPayload(ForkName.gloas),
        })
      ).toThrowError(
        new ExecutionPayloadBidError(
          {code: ExecutionPayloadBidErrorCode.INVALID_VALUE, value},
          `Invalid bid value value=${value}`
        )
      );
    }
  );

  it.each(["slot", "parent"] as const)("rejects inconsistent payload %s before assembling a bid", (field) => {
    const payload = createBuiltPayload(ForkName.gloas);
    if (field === "slot") payload.executionPayload.slotNumber++;
    else payload.executionPayload.blockHash = payload.executionPayload.parentHash.slice();

    expect(() =>
      createExecutionPayloadBid({
        slot,
        parentBlockRoot,
        payloadAttributes,
        builderIndex,
        feeRecipient,
        value: 1,
        payload,
      })
    ).toThrowError(
      new ExecutionPayloadBidError(
        field === "slot"
          ? {code: ExecutionPayloadBidErrorCode.SLOT_MISMATCH, slot, payloadSlot: slot + 1}
          : {code: ExecutionPayloadBidErrorCode.BLOCK_HASH_EQUALS_PARENT}
      )
    );
  });
});

function createBuiltPayload<F extends ForkPostGloas>(fork: F): BuiltPayload & {fork: F} {
  const forkTypes = fork === ForkName.heze ? ssz.heze : ssz.gloas;
  const executionPayload = forkTypes.ExecutionPayload.defaultValue();
  executionPayload.slotNumber = 10;
  executionPayload.parentHash = Buffer.alloc(32, 3);
  executionPayload.prevRandao = Buffer.alloc(32, 5);
  const payload = {
    sourceId: "engine",
    fork,
    executionPayload,
    executionRequests: forkTypes.ExecutionRequests.defaultValue(),
    blobsBundle: forkTypes.BlobsBundle.defaultValue(),
    executionPayloadValue: 1n,
  };
  setBlockHash(payload);
  return payload;
}

/** Set the block hash of the payload as built on `parentBlockRoot`, to call again after changing the payload */
function setBlockHash(payload: BuiltPayload & {fork: ForkPostGloas}): void {
  payload.executionPayload.blockHash = computeExecutionBlockHash(payload, parentBlockRoot);
}
