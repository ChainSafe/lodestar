import {describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {QueuedStateRegenerator} from "../../../../src/chain/regen/queued.js";

describe("QueuedStateRegenerator", () => {
  it("knows the finalized epoch before taking over persisted states, whose retention depends on it", async () => {
    const calls: unknown[][] = [];
    const regen = new QueuedStateRegenerator({
      forkChoice: {
        getFinalizedCheckpoint: () => ({epoch: 3}),
        getJustifiedCheckpoint: () => ({epoch: 4}),
      },
      checkpointStateCache: {
        onCheckpoint: vi.fn((...args) => calls.push(["onCheckpoint", ...args])),
        init: vi.fn(async (...args) => calls.push(["init", ...args])),
      },
      logger: testLogger(),
      signal: new AbortController().signal,
    } as unknown as ConstructorParameters<typeof QueuedStateRegenerator>[0]);
    const persisted = [{epoch: 5, rootHex: "0x01"}];

    await regen.init(persisted);

    expect(calls).toEqual([
      ["onCheckpoint", 3, 4],
      ["init", persisted],
    ]);
  });
});
