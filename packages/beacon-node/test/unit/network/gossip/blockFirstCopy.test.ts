import {randomBytes} from "node:crypto";
import {generateKeyPair} from "@libp2p/crypto/keys";
import {defaultLogger} from "@libp2p/logger";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {NetworkEventBus} from "../../../../src/network/events.js";
import {getQuicConnection} from "../../../../src/network/gossip/blockFirstCopy.js";
import {Eth2Gossipsub, type GossipSubInternal} from "../../../../src/network/gossip/gossipsub.js";
import {GossipType} from "../../../../src/network/gossip/interface.js";
import {stringifyGossipTopic} from "../../../../src/network/gossip/topic.js";
import {type Libp2p} from "../../../../src/network/interface.js";
import {createNodeJsLibp2p} from "../../../../src/network/libp2p/index.js";
import {PeersData} from "../../../../src/network/peers/peersData.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

type Peer = {id: string; firstDeliveries: number; rtt: number; quic?: boolean; inMesh?: boolean};
type MockedPeer = {id: string; sent: number; connection: unknown};

const BLOCK_SIZE = 600_000;

// The instance of gossipsub is not mocked, so that an update which changes the internals we use fails here
describe("network / gossip / BlockFirstCopy", async () => {
  const privateKeys = await Promise.all(Array.from({length: 5}, () => generateKeyPair("secp256k1")));
  const [ownId, ...peerIds] = privateKeys.map((key) => peerIdFromPrivateKey(key));
  const [a, b, c, d] = peerIds.map((peerId) => peerId.toString());
  const nodeId = new Uint8Array(32);
  const config = createBeaconConfig(
    {
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 1,
    },
    new Uint8Array(32)
  );
  const [fuluTopic, topic] = [0, 1].map((epoch) =>
    stringifyGossipTopic(config, {type: GossipType.beacon_block, boundary: config.getForkBoundaryAtEpoch(epoch)})
  );

  let peers: Map<string, MockedPeer>;
  /** Peers in the order the block was sent to them */
  let copies: string[];
  let gossip: Eth2Gossipsub;
  let router: GossipSubInternal;

  beforeEach(async () => {
    vi.useFakeTimers();
    peers = new Map();
    copies = [];
    gossip = new Eth2Gossipsub(
      {skipParamsLog: true, disableFloodPublish: true},
      {
        networkConfig: {config, nodeId, custodyConfig: new CustodyConfig({config, nodeId})},
        libp2p: {
          services: {
            components: {
              peerId: ownId,
              logger: defaultLogger(),
              registrar: {
                handle: async () => {},
                register: async () => "id",
                unhandle: async () => {},
                unregister: () => {},
              },
            },
          },
          getConnections: (peerId?: {toString(): string}) =>
            [...peers.values()].filter(({id}) => !peerId || peerId.toString() === id).map(({connection}) => connection),
        } as unknown as Libp2p,
        logger: getMockedLogger(),
        metricsRegister: null,
        eth2Context: {currentSlot: 0, currentEpoch: 0, activeValidatorCount: 1024},
        peersData: new PeersData(),
        events: new NetworkEventBus(),
      }
    );
    router = gossip["gossipsub"];
    await gossip.start();
  });

  afterEach(async () => {
    await gossip.stop();
    vi.useRealTimers();
  });

  function addPeers(...added: Peer[]): void {
    addPeersToTopic(topic, added);
  }

  function addPeersToTopic(topic: string, added: Peer[]): void {
    const {score} = router as unknown as {
      score: {addPeer(id: string): void; markFirstMessageDelivery: (id: string, topic: string) => void};
    };
    router.topics.set(topic, new Set(added.map(({id}) => id)));
    router.mesh.set(topic, new Set(added.filter(({inMesh}) => inMesh !== false).map(({id}) => id)));
    for (const {id, firstDeliveries, rtt, quic} of added) {
      const rawStream = {};
      const native = {rtt: () => rtt, stats: () => ({udpTxBytes: peers.get(id)?.sent, pathLostBytes: 0})};
      const muxer = quic === false ? {} : {init: {connection: native}};
      peers.set(id, {id, sent: 0, connection: {streams: [rawStream], muxer}});
      router.peers.set(id, peerIds.find((peerId) => peerId.toString() === id) as (typeof peerIds)[0]);
      (router.streamsOutbound as Map<string, unknown>).set(id, {
        rawStream,
        close: async () => {},
        pushPrefixed: () => copies.push(id),
      });
      score.addPeer(id);
      for (let i = 0; i < firstDeliveries; i++) score.markFirstMessageDelivery(id, topic);
    }
  }

  function setSent(id: string, bytes: number): void {
    (peers.get(id) as MockedPeer).sent = bytes;
  }

  async function publish(block = randomBytes(BLOCK_SIZE), blockTopic = topic): Promise<{recipients: number | null}> {
    const result: {recipients: number | null} = {recipients: null};
    void gossip.publish(blockTopic, block, {ignoreDuplicatePublishError: true}).then(({recipients}) => {
      result.recipients = recipients.length;
    });
    await vi.advanceTimersByTimeAsync(0);
    return result;
  }

  it("sends the block to one peer, and to the others when that copy has left the node", async () => {
    addPeers(
      {id: a, firstDeliveries: 0, rtt: 10},
      {id: b, firstDeliveries: 4, rtt: 10},
      {id: c, firstDeliveries: 0, rtt: 10},
      {id: d, firstDeliveries: 6, rtt: 90, inMesh: false}
    );
    const result = await publish();
    expect(copies).toEqual([d]);

    setSent(d, BLOCK_SIZE / 2);
    await vi.advanceTimersByTimeAsync(100);
    expect(copies).toEqual([d]);
    expect(result.recipients).toBeNull();

    setSent(d, BLOCK_SIZE * 1.1);
    await vi.advanceTimersByTimeAsync(5);
    expect(copies).toEqual([d, a, b, c]);
    expect(result.recipients).toBe(4);
  });

  it.each([
    {peer: "the most first deliveries", b: {firstDeliveries: 9, rtt: 90}, c: {firstDeliveries: 5, rtt: 10}},
    {
      peer: "the lowest round trip time of equal peers",
      b: {firstDeliveries: 5, rtt: 10},
      c: {firstDeliveries: 5, rtt: 90},
    },
    {peer: "a QUIC connection", b: {firstDeliveries: 5, rtt: 90}, c: {firstDeliveries: 9, rtt: 10, quic: false}},
  ])("picks the peer with $peer", async (peer) => {
    addPeers({id: a, firstDeliveries: 0, rtt: 1}, {id: b, ...peer.b}, {id: c, ...peer.c});
    await publish();
    expect(copies).toEqual([b]);
  });

  it("waits for a slow copy as long as it keeps moving", async () => {
    addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 5, rtt: 10});
    const result = await publish();
    // 12 Mbit/s
    for (let ms = 0; ms < 390; ms += 10) {
      expect(copies).toEqual([b]);
      setSent(b, ms * 1500);
      await vi.advanceTimersByTimeAsync(10);
    }
    setSent(b, BLOCK_SIZE * 1.1);
    await vi.advanceTimersByTimeAsync(10);
    expect(copies).toEqual([b, a]);
    expect(result.recipients).toBe(2);
  });

  it("does not wait for a copy that is stuck", async () => {
    addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 5, rtt: 10});
    const result = await publish();
    await vi.advanceTimersByTimeAsync(210);
    expect(copies).toEqual([b, a]);
    // The caller waits a bit longer, as nobody got the block early
    expect(result.recipients).toBeNull();
    await vi.advanceTimersByTimeAsync(250);
    expect(result.recipients).toBe(2);
  });

  it("sends a block once if it is published twice", async () => {
    addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 5, rtt: 10});
    const block = randomBytes(BLOCK_SIZE);
    const [first, second] = [await publish(block), await publish(block)];
    setSent(b, BLOCK_SIZE * 1.1);
    expect([first.recipients, second.recipients]).toEqual([null, null]);
    await vi.advanceTimersByTimeAsync(10);
    expect([first.recipients, second.recipients]).toEqual([2, 0]);
    expect(copies).toEqual([b, a]);
  });

  describe("sends the block to all peers at once", () => {
    it("if it is small", async () => {
      addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 5, rtt: 10});
      expect((await publish(randomBytes(100_000))).recipients).toBe(2);
      expect(copies).toEqual([a, b]);
    });

    it("if no peer delivered enough blocks", async () => {
      addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 2, rtt: 10});
      expect((await publish()).recipients).toBe(2);
      expect(copies).toEqual([a, b]);
    });

    it("before gloas", async () => {
      addPeersToTopic(fuluTopic, [
        {id: a, firstDeliveries: 0, rtt: 10},
        {id: b, firstDeliveries: 5, rtt: 10},
      ]);
      expect((await publish(undefined, fuluTopic)).recipients).toBe(2);
      expect(copies).toEqual([a, b]);
    });

    it("if gossipsub changed", async () => {
      addPeers({id: a, firstDeliveries: 0, rtt: 10}, {id: b, firstDeliveries: 5, rtt: 10});
      router.dumpPeerScoreStats = undefined as never;
      expect((await publish()).recipients).toBe(2);
      expect(copies).toEqual([a, b]);
    });
  });

  it("finds the counters of a QUIC connection", async () => {
    vi.useRealTimers();
    const opts = {tcp: false, quic: true, localMultiaddrs: ["/ip4/127.0.0.1/udp/0/quic-v1"]};
    const nodes = await Promise.all(
      privateKeys.slice(0, 2).map((key) => createNodeJsLibp2p(key, opts, {disablePeerDiscovery: true}))
    );
    try {
      await Promise.all(nodes.map((node) => node.start()));
      const quic = getQuicConnection(await nodes[0].dial(nodes[1].getMultiaddrs()));
      expect(quic?.stats()).toMatchObject({udpTxBytes: expect.any(Number), pathLostBytes: expect.any(Number)});
      expect(quic?.stats().udpTxBytes).toBeGreaterThan(0);
      expect(quic?.rtt()).toEqual(expect.any(Number));
    } finally {
      await Promise.all(nodes.map((node) => node.stop()));
    }
  });
});
