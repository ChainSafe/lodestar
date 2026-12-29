import {beforeEach, describe, expect, it} from "vitest";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {ExecutionPayloadBidPool} from "../../../../src/chain/opPools/executionPayloadBidPool.js";
import {InsertOutcome} from "../../../../src/chain/opPools/types.js";

describe("ExecutionPayloadBidPool", () => {
  const slot = 10;
  const parentBlockRoot = toRootHex(Buffer.alloc(32, 1));
  const parentBlockHash = toRootHex(Buffer.alloc(32, 2));
  let pool: ExecutionPayloadBidPool;

  function bid(builderIndex: number, value: number, bidSlot = slot) {
    const signedBid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
    signedBid.message.slot = bidSlot;
    signedBid.message.parentBlockRoot = Buffer.alloc(32, 1);
    signedBid.message.parentBlockHash = Buffer.alloc(32, 2);
    signedBid.message.builderIndex = builderIndex;
    signedBid.message.value = value;
    return signedBid;
  }

  function bestBuilder(isEligible?: (builderIndex: number) => boolean): number | undefined {
    return pool.getBestBid(slot, parentBlockHash, parentBlockRoot, isEligible)?.signedBid.message.builderIndex;
  }

  beforeEach(() => {
    pool = new ExecutionPayloadBidPool();
  });

  it("keeps the best bid of each builder", () => {
    expect(pool.add(bid(1, 10), 0)).toBe(InsertOutcome.NewData);
    expect(pool.add(bid(2, 20), 0)).toBe(InsertOutcome.NewData);
    expect(pool.add(bid(1, 15), 0)).toBe(InsertOutcome.NewData);
    expect(pool.add(bid(1, 15), 0)).toBe(InsertOutcome.AlreadyKnown);
    expect(pool.add(bid(2, 5), 0)).toBe(InsertOutcome.NotBetterThan);
    expect(pool.size).toBe(2);

    expect(bestBuilder()).toBe(2);
    expect(
      pool.getBestBid(slot, parentBlockHash, parentBlockRoot, (index) => index !== 2)?.signedBid.message.value
    ).toBe(15);
  });

  it("keeps the highest bids of a parent once more builders bid than it retains", () => {
    const retained = 16;
    for (let builderIndex = 0; builderIndex <= retained; builderIndex++) {
      expect(pool.add(bid(builderIndex, 10 + builderIndex), 0)).toBe(InsertOutcome.NewData);
    }
    expect(pool.size).toBe(retained);
    expect(bestBuilder()).toBe(retained);
    expect(bestBuilder((index) => index === 0)).toBeUndefined();
    expect(bestBuilder((index) => index === 1)).toBe(1);

    expect(pool.add(bid(100, 5), 0)).toBe(InsertOutcome.NotBetterThan);
    expect(pool.size).toBe(retained);
    expect(bestBuilder((index) => index === 100)).toBeUndefined();
  });

  it("returns the earliest received of equal bids", () => {
    pool.add(bid(1, 10), 200);
    pool.add(bid(2, 10), 100);
    expect(bestBuilder()).toBe(2);
  });

  it("returns no bid if no builder is eligible", () => {
    pool.add(bid(1, 10), 0);
    expect(bestBuilder(() => false)).toBeUndefined();
    expect(pool.getBestBid(slot, null, parentBlockRoot)).toBeNull();
  });

  it("removes the bids of a builder", () => {
    pool.add(bid(1, 10), 0);
    pool.add(bid(2, 20), 0);
    pool.add(bid(2, 30, slot + 1), 0);

    expect(pool.removeBuilderBids(2)).toEqual([
      {slot, parentBlockRoot, parentBlockHash},
      {slot: slot + 1, parentBlockRoot, parentBlockHash},
    ]);
    expect(pool.size).toBe(1);
    expect(bestBuilder()).toBe(1);
    expect(pool.removeBuilderBids(2)).toEqual([]);
  });
});
