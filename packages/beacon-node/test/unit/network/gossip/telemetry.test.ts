import {generateKeyPair} from "@libp2p/crypto/keys";
import type {Message} from "@libp2p/gossipsub";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import type {GossipPublishObservation, ObservedGossipPublish} from "../../../../src/chain/pq/telemetry/types.js";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import {msgIdFn, msgIdToStrFn} from "../../../../src/network/gossip/encoding.js";
import {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import {GossipType} from "../../../../src/network/gossip/interface.js";
import {GossipTopicCache, stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {type Libp2p} from "../../../../src/network/interface.js";
import {PeersData} from "../../../../src/network/peers/peersData.js";
import {PendingGossipsubMessage} from "../../../../src/network/processor/types.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

type MsgIdFn = (msg: Message) => Uint8Array;

const router = vi.hoisted(() => ({
  listeners: new Map<string, (event: {detail: unknown}) => void>(),
  opts: {} as {msgIdFn?: MsgIdFn},
  publish: undefined as unknown as (topic: string, data: Uint8Array) => Promise<{recipients: unknown[]}>,
}));

vi.mock("@libp2p/gossipsub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@libp2p/gossipsub")>()),
  gossipsub: (opts: {msgIdFn: MsgIdFn}) => {
    router.opts = opts;
    return () => ({
      addEventListener: (type: string, listener: (event: {detail: unknown}) => void) =>
        router.listeners.set(type, listener),
      subscribe: () => {},
      publish: (topic: string, data: Uint8Array) => router.publish(topic, data),
    });
  },
}));

describe("gossip telemetry on the network thread", async () => {
  const peerId = peerIdFromPrivateKey(await generateKeyPair("secp256k1"));
  const nodeId = new Uint8Array(32);
  const config = createBeaconConfig({ALTAIR_FORK_EPOCH: 0}, new Uint8Array(32));
  const networkConfig = {config, nodeId, custodyConfig: new CustodyConfig({config, nodeId})};
  const boundary = config.getForkBoundaryAtEpoch(0);
  let events: NetworkEventBus;
  let gossip: Eth2Gossipsub;

  beforeEach(() => {
    router.listeners.clear();
    events = new NetworkEventBus();
    gossip = new Eth2Gossipsub(
      {skipParamsLog: true, telemetryReceiptTopics: [GossipType.beacon_attestation]},
      {
        networkConfig,
        libp2p: {services: {components: {}}} as unknown as Libp2p,
        logger: getMockedLogger(),
        metricsRegister: null,
        eth2Context: {currentSlot: 0, currentEpoch: 0, activeValidatorCount: 1024},
        peersData: new PeersData(),
        events,
      }
    );
  });

  async function deliver(topicStr: string): Promise<{message: PendingGossipsubMessage; before: number; after: bigint}> {
    const pending = new Promise<PendingGossipsubMessage>((resolve) =>
      events.on(NetworkEvent.pendingGossipsubMessage, resolve)
    );
    const before = Date.now();
    router.listeners.get("gossipsub:message")?.({
      detail: {propagationSource: peerId, msgId: "0x01", msg: {topic: topicStr, data: new Uint8Array()}},
    });
    const after = process.hrtime.bigint();
    return {message: await pending, before, after};
  }

  it("reads both clocks at the delivery of a measured topic, before the yield to the main thread", async () => {
    const topic = {type: GossipType.beacon_attestation, boundary, subnet: 3} as const;
    gossip.subscribeTopic(topic);
    const {message, before, after} = await deliver(stringifyGossipTopic(config, topic));
    expect(message.telemetryReceived?.unixMs).toBeGreaterThanOrEqual(before);
    expect(message.telemetryReceived?.unixMs).toBe(message.seenTimestampSec * 1000);
    expect(message.telemetryReceived?.hrtimeNs).toBeLessThanOrEqual(after);
  });

  it("reads no telemetry clock for a topic it does not measure", async () => {
    const topic = {type: GossipType.voluntary_exit, boundary} as const;
    gossip.subscribeTopic(topic);
    const {message} = await deliver(stringifyGossipTopic(config, topic));
    expect(message.telemetryReceived).toBeUndefined();
  });

  describe("publish", () => {
    const topic = {type: GossipType.beacon_attestation, boundary, subnet: 3} as const;
    const topicStr = stringifyGossipTopic(config, topic);
    const cache = new GossipTopicCache(config);
    cache.setTopic(topicStr, topic);

    function expectedMsgId(data: Uint8Array): string {
      return msgIdToStrFn(msgIdFn(cache, {type: "unsigned", topic: topicStr, data}));
    }

    function observationOf(published: ObservedGossipPublish): GossipPublishObservation {
      if ("error" in published) throw Error(`Unexpected failed publish: ${published.error.message}`);
      return published.observation;
    }

    beforeEach(() => gossip.subscribeTopic(topic));

    it("gives the message id gossipsub computed in the publish, not that of a message it took meanwhile", async () => {
      const data = Uint8Array.from([1, 2, 3]);
      const inbound = Uint8Array.from([4, 5, 6]);
      router.publish = async (publishTopic, publishData) => {
        await Promise.resolve();
        router.opts.msgIdFn?.({type: "unsigned", topic: publishTopic, data: inbound});
        router.opts.msgIdFn?.({type: "unsigned", topic: publishTopic, data: publishData});
        return {recipients: [peerId, peerId]};
      };
      const published = await gossip.publishObserved(topicStr, data);
      expect(published).toMatchObject({recipients: 2, observation: {msgId: expectedMsgId(data)}});
      expect(observationOf(published).msgId).not.toBe(expectedMsgId(inbound));
    });

    it("gives no message id for a publish that computed none", async () => {
      router.publish = async () => ({recipients: []});
      expect(await gossip.publishObserved(topicStr, Uint8Array.from([1]))).toMatchObject({
        recipients: 0,
        observation: {msgId: null},
      });
    });

    it("reads both clocks immediately around gossipsub's publish", async () => {
      let during = 0n;
      router.publish = async () => {
        during = process.hrtime.bigint();
        await Promise.resolve();
        return {recipients: []};
      };
      const before = process.hrtime.bigint();
      const observation = observationOf(await gossip.publishObserved(topicStr, Uint8Array.from([1])));
      const after = process.hrtime.bigint();
      expect(observation.invoked.hrtimeNs).toBeGreaterThanOrEqual(before);
      expect(observation.invoked.hrtimeNs).toBeLessThanOrEqual(during);
      expect(observation.returned.hrtimeNs).toBeGreaterThanOrEqual(during);
      expect(observation.returned.hrtimeNs).toBeLessThanOrEqual(after);
      expect(observation.returned.unixMs).toBeGreaterThanOrEqual(observation.invoked.unixMs);
    });

    it("resolves a publish that threw with its error and the clocks around it", async () => {
      let during = 0n;
      router.publish = async () => {
        during = process.hrtime.bigint();
        await Promise.resolve();
        throw Error("PublishError.NoPeersSubscribedToTopic");
      };
      const before = process.hrtime.bigint();
      const published = await gossip.publishObserved(topicStr, Uint8Array.from([1]));
      const after = process.hrtime.bigint();
      if (!("error" in published)) throw Error("Expected the publish to fail");
      expect(published.error).toMatchObject({name: "Error", message: "PublishError.NoPeersSubscribedToTopic"});
      expect(published.invoked.hrtimeNs).toBeGreaterThanOrEqual(before);
      expect(published.invoked.hrtimeNs).toBeLessThanOrEqual(during);
      expect(published.returned.hrtimeNs).toBeGreaterThanOrEqual(during);
      expect(published.returned.hrtimeNs).toBeLessThanOrEqual(after);
    });

    it("forgets a publish that threw", async () => {
      const data = Uint8Array.from([1]);
      router.publish = async () => {
        throw Error("PublishError.NoPeersSubscribedToTopic");
      };
      expect(await gossip.publishObserved(topicStr, data)).toMatchObject({error: {message: /NoPeers/}});
      router.publish = async (publishTopic, publishData) => {
        router.opts.msgIdFn?.({type: "unsigned", topic: publishTopic, data: publishData});
        return {recipients: []};
      };
      await gossip.publish(topicStr, data);
      expect(await gossip.publishObserved(topicStr, Uint8Array.from([2]))).toMatchObject({
        observation: {msgId: expectedMsgId(Uint8Array.from([2]))},
      });
    });
  });
});
