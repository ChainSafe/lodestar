import {generateKeyPair} from "@libp2p/crypto/keys";
import type {PublishOpts} from "@libp2p/gossipsub/types";
import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ssz} from "@lodestar/types";
import {ChainEventEmitter} from "../../../src/chain/emitter.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {Network} from "../../../src/network/network.js";

describe("network - publishDataColumnSidecar", () => {
  const config = createBeaconConfig(
    createChainForkConfig({
      ...configDef,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
    }),
    Buffer.alloc(32, 0)
  );

  async function createNetwork(core: {publishGossip: ReturnType<typeof vi.fn>}): Promise<Network> {
    const chain = {clock: {currentSlot: 0}, emitter: new ChainEventEmitter()};
    return new Network({
      privateKey: await generateKeyPair("secp256k1"),
      config,
      chain,
      logger: testLogger(),
      networkEventBus: new NetworkEventBus(),
      networkProcessor: {},
      core,
      aggregatorTracker: {},
    } as any);
  }

  function columnSidecar(): ReturnType<typeof ssz.gloas.DataColumnSidecar.defaultValue> {
    const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
    sidecar.slot = 1;
    return sidecar;
  }

  it("reports a column already in the seen cache as alreadyPublished", async () => {
    // Mirrors gossipsub's publish() for a message already in its seen cache
    const core = {
      publishGossip: vi.fn(async (_topic: string, _data: Uint8Array, opts?: PublishOpts) => {
        if (opts?.ignoreDuplicatePublishError) return 0;
        throw Error("PublishError.Duplicate");
      }),
    };
    const network = await createNetwork(core);

    await expect(network.publishDataColumnSidecar(columnSidecar())).resolves.toEqual({
      sentPeers: 0,
      alreadyPublished: true,
    });
  });

  it("reports a publish that reached no peers as not alreadyPublished", async () => {
    const core = {publishGossip: vi.fn().mockResolvedValue(0)};
    const network = await createNetwork(core);

    await expect(network.publishDataColumnSidecar(columnSidecar())).resolves.toEqual({
      sentPeers: 0,
      alreadyPublished: false,
    });
  });
});
