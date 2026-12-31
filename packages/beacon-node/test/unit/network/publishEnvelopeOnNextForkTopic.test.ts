import {generateKeyPair} from "@libp2p/crypto/keys";
import {describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {SignedExecutionPayloadEnvelope, ssz} from "@lodestar/types";
import {ChainEventEmitter} from "../../../src/chain/emitter.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {GossipType} from "../../../src/network/gossip/index.js";
import {parseGossipTopic} from "../../../src/network/gossip/topic.js";
import {Network} from "../../../src/network/network.js";

describe("network - publishSignedExecutionPayloadEnvelopeOnNextForkTopic", () => {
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
      HEZE_FORK_EPOCH: 5,
      IZAR_FORK_EPOCH: 10,
    }),
    Buffer.alloc(32, 0)
  );

  async function publish(epoch: number, signedEnvelope: SignedExecutionPayloadEnvelope) {
    const core = {publishGossip: vi.fn().mockResolvedValue(3)};
    const network = new Network({
      privateKey: await generateKeyPair("secp256k1"),
      config,
      chain: {clock: {currentSlot: 0}, emitter: new ChainEventEmitter()},
      logger: testLogger(),
      networkEventBus: new NetworkEventBus(),
      networkProcessor: {},
      core,
      aggregatorTracker: {},
    } as any);
    signedEnvelope.message.payload.slotNumber = epoch * SLOTS_PER_EPOCH;
    signedEnvelope.message.beaconBlockRoot = Buffer.alloc(32, 7);
    signedEnvelope.signature = new Uint8Array(signedEnvelope.signature.length).fill(9);
    const result = await network.publishSignedExecutionPayloadEnvelopeOnNextForkTopic(signedEnvelope);
    return {result, calls: core.publishGossip.mock.calls};
  }

  it.each([2, 10])("does nothing in epoch %i, no topic of a next fork is open", async (epoch) => {
    const type = epoch < 5 ? ssz.gloas : ssz.izar;
    const {result, calls} = await publish(epoch, type.SignedExecutionPayloadEnvelope.defaultValue());
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it.each([
    {epoch: 3, own: ForkName.gloas, next: ForkName.heze},
    {epoch: 4, own: ForkName.gloas, next: ForkName.heze},
    {epoch: 9, own: ForkName.heze, next: ForkName.izar},
  ] as const)("publishes a $own envelope of epoch $epoch as $next", async ({epoch, own, next}) => {
    const signedEnvelope = ssz[own].SignedExecutionPayloadEnvelope.defaultValue();
    signedEnvelope.message.executionRequests.builderDeposits = [ssz.gloas.BuilderDepositRequest.defaultValue()];
    const {result, calls} = await publish(epoch, signedEnvelope);
    expect(result).toEqual({fork: next, sentPeers: 3});
    expect(calls).toHaveLength(1);

    const [topicStr, data] = calls[0];
    const topic = parseGossipTopic(config, topicStr);
    expect(topic.type).toBe(GossipType.execution_payload);
    expect(topic.boundary.fork).toBe(next);

    // A node that decodes with the type of the topic gets the values of the own envelope
    const received = ssz[next].SignedExecutionPayloadEnvelope.deserialize(data);
    expect(received.message.payload.slotNumber).toBe(epoch * SLOTS_PER_EPOCH);
    expect(received.message.beaconBlockRoot).toEqual(new Uint8Array(32).fill(7));
    const {executionRequests} = received.message;
    expect(
      "legacyBuilderDeposits" in executionRequests
        ? executionRequests.legacyBuilderDeposits
        : executionRequests.builderDeposits
    ).toHaveLength(1);
    expect(received.signature.subarray(0, 96)).toEqual(new Uint8Array(96).fill(9));
  });
});
