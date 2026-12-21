import {generateKeyPair} from "@libp2p/crypto/keys";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import {GossipType} from "../../../../src/network/gossip/interface.js";
import {stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {type Libp2p} from "../../../../src/network/interface.js";
import {PeersData} from "../../../../src/network/peers/peersData.js";
import {PendingGossipsubMessage} from "../../../../src/network/processor/types.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

const router = vi.hoisted(() => ({
  listeners: new Map<string, (event: {detail: unknown}) => void>(),
}));

vi.mock("@libp2p/gossipsub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@libp2p/gossipsub")>()),
  gossipsub: () => () => ({
    addEventListener: (type: string, listener: (event: {detail: unknown}) => void) =>
      router.listeners.set(type, listener),
    subscribe: () => {},
  }),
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
});
