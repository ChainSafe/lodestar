import {afterEach, describe, expect, it, vi} from "vitest";
import {INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {PayloadIdCache} from "../../../src/execution/engine/payloadIdCache.js";

function listsAt(positions: Record<number, number[]>): Uint8Array[][] {
  const lists: Uint8Array[][] = Array.from({length: INCLUSION_LIST_COMMITTEE_SIZE}, () => []);
  for (const [position, bytes] of Object.entries(positions)) {
    lists[Number(position)] = bytes.map((byte) => Uint8Array.of(byte));
  }
  return lists;
}

describe("PayloadIdCache", () => {
  const attributes = {
    headBlockHash: "0x01",
    timestamp: "0x10",
    prevRandao: "0x03",
    suggestedFeeRecipient: "0x04",
  };

  it("misses when the inclusion lists differ from the prepared payload", () => {
    const cache = new PayloadIdCache();
    cache.add({...attributes, inclusionLists: listsAt({0: [0xaa]})}, "0x1234");

    expect(cache.get({...attributes, inclusionLists: listsAt({0: [0xaa]})})).toMatchObject({payloadId: "0x1234"});
    expect(cache.get({...attributes, inclusionLists: listsAt({0: [0xab]})})).toBeUndefined();
    expect(cache.get({...attributes, inclusionLists: listsAt({0: [0xaa, 0xbb]})})).toBeUndefined();
    expect(cache.get(attributes)).toBeUndefined();
  });

  it("misses when the same transactions move to another committee position", () => {
    const cache = new PayloadIdCache();
    cache.add({...attributes, inclusionLists: listsAt({0: [0xaa]})}, "0x1234");

    expect(cache.get({...attributes, inclusionLists: listsAt({1: [0xaa]})})).toBeUndefined();
  });

  it("records when the payload was requested on the monotonic clock", () => {
    vi.useFakeTimers({toFake: ["performance"]});
    const cache = new PayloadIdCache();
    const requestedAtMs = performance.now();
    cache.add(attributes, "0x1234");
    vi.advanceTimersByTime(300);

    expect(cache.get(attributes)).toEqual({payloadId: "0x1234", preparedAtMs: requestedAtMs});
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
