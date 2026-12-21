import {generateKeyPair} from "@libp2p/crypto/keys";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ssz} from "@lodestar/types";
import {ChainEventEmitter} from "../../../src/chain/emitter.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {Network} from "../../../src/network/network.js";

describe("network - publish observed for the telemetry", () => {
  const config = createBeaconConfig(
    createChainForkConfig({...configDef, ALTAIR_FORK_EPOCH: 0, BELLATRIX_FORK_EPOCH: 0, ELECTRA_FORK_EPOCH: 0}),
    Buffer.alloc(32, 0)
  );
  const observation = {
    msgId: `0x${"ab".repeat(20)}`,
    invoked: {unixMs: 1_800_000_000_000, hrtimeNs: 1_000n},
    returned: {unixMs: 1_800_000_000_001, hrtimeNs: 2_000n},
  };
  let core: {publishGossip: ReturnType<typeof vi.fn>; publishGossipObserved: ReturnType<typeof vi.fn>};
  let network: Network;

  beforeEach(async () => {
    core = {
      publishGossip: vi.fn().mockResolvedValue(5),
      publishGossipObserved: vi.fn().mockResolvedValue({recipients: 3, observation}),
    };
    network = new Network({
      privateKey: await generateKeyPair("secp256k1"),
      config,
      chain: {clock: {currentSlot: 0}, emitter: new ChainEventEmitter()},
      logger: testLogger(),
      networkEventBus: new NetworkEventBus(),
      networkProcessor: {},
      core,
      aggregatorTracker: {},
    } as unknown as ConstructorParameters<typeof Network>[0]);
  });

  it("hands the observer what the network thread observed of the publish", async () => {
    const observer = {requested: vi.fn(), returned: vi.fn(), failed: vi.fn()};
    const sentPeers = await network.publishBeaconAttestation(ssz.electra.SingleAttestation.defaultValue(), 3, observer);
    expect(sentPeers).toBe(3);
    expect(core.publishGossip).not.toHaveBeenCalled();
    expect(observer.requested).toHaveBeenCalledWith(
      expect.stringContaining("beacon_attestation_3"),
      expect.any(Uint8Array)
    );
    expect(observer.returned).toHaveBeenCalledWith(3, observation);
    expect(observer.failed).not.toHaveBeenCalled();
  });

  it("tells the observer of a publish that threw, with the clocks the network thread read around it", async () => {
    const {invoked, returned} = observation;
    const error = {name: "Error", message: "PublishError.NoPeersSubscribedToTopic", stack: "at gossipsub"};
    core.publishGossipObserved.mockResolvedValue({error, invoked, returned});
    const observer = {requested: vi.fn(), returned: vi.fn(), failed: vi.fn()};
    const publish = network.publishBeaconAttestation(ssz.electra.SingleAttestation.defaultValue(), 3, observer);
    const thrown = await publish.catch((e: Error) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({
      name: "Error",
      message: "PublishError.NoPeersSubscribedToTopic",
      stack: "at gossipsub",
    });
    expect(observer.failed).toHaveBeenCalledWith(thrown, {invoked, returned});
    expect(observer.returned).not.toHaveBeenCalled();
  });

  it("tells the observer of a publish the hop to the network thread refused, without clocks", async () => {
    const error = Error("Worker terminated");
    core.publishGossipObserved.mockRejectedValue(error);
    const observer = {requested: vi.fn(), returned: vi.fn(), failed: vi.fn()};
    await expect(
      network.publishBeaconAttestation(ssz.electra.SingleAttestation.defaultValue(), 3, observer)
    ).rejects.toBe(error);
    expect(observer.failed).toHaveBeenCalledWith(error);
    expect(observer.returned).not.toHaveBeenCalled();
  });

  it("publishes without observing what has no observer", async () => {
    expect(await network.publishBeaconAttestation(ssz.electra.SingleAttestation.defaultValue(), 3)).toBe(5);
    expect(core.publishGossipObserved).not.toHaveBeenCalled();
  });
});
