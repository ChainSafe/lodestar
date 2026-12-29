import {describe, expect, it} from "vitest";
import {SeenExecutionPayloadBids} from "../../../../src/chain/seenCache/seenExecutionPayloadBids.js";

describe("SeenExecutionPayloadBids", () => {
  const hashA = "0xaa";
  const rootA = "0x0a";
  const hashB = "0xbb";
  const rootB = "0x0b";

  it("counts bids per builder and tracks the highest value per slot and parent", () => {
    const cache = new SeenExecutionPayloadBids();

    cache.add(10, 1, hashA, rootA, 2, 100);
    cache.add(10, 2, hashA, rootA, 3, 200);
    cache.add(10, 1, hashA, rootA, 2, 300);

    expect(cache.get(10, 1, hashA, rootA)).toEqual({count: 2, limit: 2});
    expect(cache.get(10, 2, hashA, rootA)).toEqual({count: 1, limit: 3});
    expect(cache.getHighestValue(10, hashA, rootA)).toBe(300);
  });

  it("keeps slots and parents apart", () => {
    const cache = new SeenExecutionPayloadBids();

    cache.add(10, 1, hashA, rootA, 2, 100);

    for (const [slot, hash, root] of [
      [11, hashA, rootA],
      [10, hashB, rootA],
      [10, hashA, rootB],
    ] as const) {
      expect(cache.get(slot, 1, hash, root), `slot ${slot} parent ${hash} ${root}`).toBeUndefined();
      expect(cache.getHighestValue(slot, hash, root), `slot ${slot} parent ${hash} ${root}`).toBeUndefined();
    }
  });

  it("prunes old slots and rejects bids for them", () => {
    const cache = new SeenExecutionPayloadBids();

    cache.add(10, 1, hashA, rootA, 2, 100);
    cache.add(12, 1, hashA, rootA, 2, 100);
    cache.prune(13);

    expect(cache.get(10, 1, hashA, rootA)).toBeUndefined();
    expect(cache.getHighestValue(10, hashA, rootA)).toBeUndefined();
    expect(cache.getHighestValue(12, hashA, rootA)).toBe(100);
    expect(() => cache.add(10, 1, hashA, rootA, 2, 200)).toThrow();
  });
});
