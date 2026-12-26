import {describe, expect, it, vi} from "vitest";
import {createChainForkConfig} from "@lodestar/config";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BeaconChain} from "../../../src/chain/chain.js";
import {encodeArchivedHeaderEnvelope} from "../../../src/db/repositories/index.js";
import {toSignedHeaderEnvelope} from "../../../src/util/headerEnvelope.js";
import {generateSignedExecutionPayloadEnvelope} from "../../utils/typeGenerator.js";

describe("BeaconChain archived execution payload envelope reads", () => {
  const config = createChainForkConfig({GLOAS_FORK_EPOCH: 0});
  const slot = 10;
  const envelope = generateSignedExecutionPayloadEnvelope(slot);
  const envelopeBytes = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);
  const canonicalRoot = toRootHex(envelope.message.beaconBlockRoot);
  const orphanRoot = toRootHex(new Uint8Array(32).fill(0x11));

  function setup(entry: "full" | "header"): {
    chain: BeaconChain;
    getPayloadBodiesByHashV2: ReturnType<typeof vi.fn>;
  } {
    const archivedBytes =
      entry === "full" ? envelopeBytes : encodeArchivedHeaderEnvelope(toSignedHeaderEnvelope(envelope));
    const getPayloadBodiesByHashV2 = vi.fn(async () => [null]);
    const chain = {
      config,
      metrics: null,
      logger: {debug: vi.fn()},
      executionEngine: {getPayloadBodiesByHashV2},
      seenPayloadEnvelopeInputCache: {get: vi.fn(() => undefined)},
      serializedCache: {get: vi.fn(() => undefined)},
      db: {
        executionPayloadEnvelope: {get: vi.fn(async () => null), getBinary: vi.fn(async () => null)},
        executionPayloadEnvelopeArchive: {getBinary: vi.fn(async (s: number) => (s === slot ? archivedBytes : null))},
        blockArchive: {
          getSlotByRoot: vi.fn(async (root: Uint8Array) => (toRootHex(root) === canonicalRoot ? slot : null)),
        },
      },
    };
    return {chain: chain as unknown as BeaconChain, getPayloadBodiesByHashV2};
  }

  it("getSerializedExecutionPayloadEnvelopes serves the canonical root at an archived slot", async () => {
    const {chain} = setup("full");
    const [result] = await BeaconChain.prototype.getSerializedExecutionPayloadEnvelopes.call(chain, [
      {blockSlot: slot, blockRootHex: canonicalRoot},
    ]);
    expect(result).toEqual(envelopeBytes);
  });

  it.each(["full", "header"] as const)(
    "getSerializedExecutionPayloadEnvelopes misses a non-canonical root at a slot with a %s archive entry",
    async (entry) => {
      const {chain, getPayloadBodiesByHashV2} = setup(entry);
      const result = await BeaconChain.prototype.getSerializedExecutionPayloadEnvelopes.call(
        chain,
        [{blockSlot: slot, blockRootHex: orphanRoot}],
        "omit"
      );
      expect(result).toEqual([null]);
      expect(getPayloadBodiesByHashV2).not.toHaveBeenCalled();
    }
  );

  it("getExecutionPayloadEnvelope serves the canonical root at an archived slot", async () => {
    const {chain} = setup("full");
    const result = await BeaconChain.prototype.getExecutionPayloadEnvelope.call(chain, slot, canonicalRoot);
    expect(result).toEqual(envelope);
  });

  it("getExecutionPayloadEnvelope misses a non-canonical root at an archived slot", async () => {
    const {chain} = setup("full");
    await expect(BeaconChain.prototype.getExecutionPayloadEnvelope.call(chain, slot, orphanRoot)).resolves.toBeNull();
  });

  it("getParentExecutionRequests reads the canonical parent at an archived slot", async () => {
    const {chain} = setup("header");
    await expect(
      BeaconChain.prototype.getParentExecutionRequests.call(chain, slot, canonicalRoot, slot + 1)
    ).resolves.toEqual(envelope.message.executionRequests);
  });

  it("getParentExecutionRequests does not find a non-canonical parent at an archived slot", async () => {
    const {chain} = setup("header");
    await expect(
      BeaconChain.prototype.getParentExecutionRequests.call(chain, slot, orphanRoot, slot + 1)
    ).rejects.toThrow("Parent execution payload envelope not found");
  });
});
