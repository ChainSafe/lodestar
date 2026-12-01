import {afterEach, describe, expect, it, vi} from "vitest";
import {SerializedList} from "@chainsafe/ssz";
import {PayloadIdCache} from "../../../src/execution/engine/payloadIdCache.js";

describe("PayloadIdCache", () => {
  const attributes = {
    headBlockHash: "0x01",
    timestamp: "0x10",
    prevRandao: "0x03",
    suggestedFeeRecipient: "0x04",
  };

  it("misses when the inclusion lists differ from the prepared payload", () => {
    const cache = new PayloadIdCache();
    const list = (...bytes: number[]) => SerializedList.fromArray(bytes.map((byte) => Uint8Array.of(byte)));
    cache.add({...attributes, inclusionLists: [list(0xaa), list()]}, "0x1234");

    expect(cache.get({...attributes, inclusionLists: [list(0xaa), list()]})).toMatchObject({payloadId: "0x1234"});
    expect(cache.get({...attributes, inclusionLists: [list(0xab), list()]})).toBeUndefined();
    expect(cache.get({...attributes, inclusionLists: [list(0xaa, 0xbb), list()]})).toBeUndefined();
    // The same transaction at another committee position is a different set of lists
    expect(cache.get({...attributes, inclusionLists: [list(), list(0xaa)]})).toBeUndefined();
    expect(cache.get(attributes)).toBeUndefined();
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
