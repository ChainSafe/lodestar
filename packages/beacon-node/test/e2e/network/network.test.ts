import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {config} from "@lodestar/config/default";
import {sleep} from "@lodestar/utils";
import {Network, NetworkEvent} from "../../../src/network/index.js";
import {connect, disconnect, onPeerConnect, onPeerDisconnect} from "../../utils/network.js";
import {getNetworkForTest} from "../../utils/networkWithMockDb.js";
import {getValidPeerId} from "../../utils/peer.js";

describe("network", () => {
  vi.setConfig({testTimeout: 10_000});

  const afterEachCallbacks: (() => Promise<void> | void)[] = [];

  let controller: AbortController;

  beforeEach(() => {
    controller = new AbortController();
  });

  afterEach(async () => {
    controller.abort();
    while (afterEachCallbacks.length > 0) {
      const callback = afterEachCallbacks.pop();
      if (callback) await callback();
    }
  });

  async function createTestNode(nodeName: string) {
    const [network, closeAll] = await getNetworkForTest(nodeName, config, {});

    afterEachCallbacks.push(async () => {
      await closeAll();
    });

    return network;
  }

  async function createTestNodesAB(): Promise<[Network, Network]> {
    return Promise.all([createTestNode("network-A"), createTestNode("network-A")]);
  }

  it("Disconnect peer", async () => {
    const network = await createTestNode("network-DP");
    await network.disconnectPeer(getValidPeerId().toString());
  });

  it("return getNetworkIdentity", async () => {
    const network = await createTestNode("network-NI");
    const networkIdentity = await network.getNetworkIdentity();
    expect(networkIdentity.peerId).toBe(network.peerId.toString());
  });

  it("should create a peer on connect", async () => {
    const [netA, netB] = await createTestNodesAB();
    await Promise.all([onPeerConnect(netA), onPeerConnect(netB), connect(netA, netB)]);
    expect(netA.getConnectedPeerCount()).toBe(1);
    expect(netB.getConnectedPeerCount()).toBe(1);
  });

  it("should delete a peer on disconnect", async () => {
    const [netA, netB] = await createTestNodesAB();
    const connected = Promise.all([onPeerConnect(netA), onPeerConnect(netB)]);
    await connect(netA, netB);
    await connected;

    const disconnection = Promise.all([onPeerDisconnect(netA), onPeerDisconnect(netB)]);
    await sleep(200);

    await disconnect(netA, netB.peerId.toString());
    await disconnection;
    await sleep(400);

    expect(netA.getConnectedPeerCount()).toBe(0);
    expect(netB.getConnectedPeerCount()).toBe(0);
  });

  // Current implementation of discv5 consumer doesn't allow to deterministically force a peer to be found
  // a random find node lookup can yield no results if there are too few peers in the DHT
  it.todo("should connect to new peer by subnet", async () => {});

  it("Should goodbye peers on stop", async () => {
    const [netA, netB] = await createTestNodesAB();

    const connected = Promise.all([onPeerConnect(netA), onPeerConnect(netB)]);
    await connect(netA, netB);
    await connected;

    // Wait some time and stop netA expecting to goodbye netB
    await sleep(500, controller.signal);

    // NetworkEvent.reqRespRequest is not emitted across the worker boundary
    const onDisconnectNetB = vi.fn<(_: string) => void>();
    netB.events.on(NetworkEvent.peerDisconnected, ({peer}) => {
      onDisconnectNetB(peer);
    });

    await netA.close();
    await sleep(500, controller.signal);

    const [peer] = onDisconnectNetB.mock.calls[0];
    expect(peer).toBe(netA.peerId.toString());
  });

  it("Should subscribe to gossip core topics on demand", async () => {
    const netA = await createTestNode("network-CT");

    // Beacon attestation topics are subscribed to when a nodeId is passed in to
    // the constructor of AttnetsService.
    expect(await getTopics(netA)).toEqual([
      expect.stringContaining("beacon_attestation"),
      expect.stringContaining("beacon_attestation"),
    ]);

    await netA.subscribeGossipCoreTopics();
    expect(await getTopics(netA)).toEqual([
      expect.stringContaining("beacon_attestation"),
      expect.stringContaining("beacon_attestation"),
      "/eth2/18ae4ccb/beacon_block/ssz_snappy",
      "/eth2/18ae4ccb/beacon_aggregate_and_proof/ssz_snappy",
      "/eth2/18ae4ccb/voluntary_exit/ssz_snappy",
      "/eth2/18ae4ccb/proposer_slashing/ssz_snappy",
      "/eth2/18ae4ccb/attester_slashing/ssz_snappy",
    ]);

    await netA.unsubscribeGossipCoreTopics();
    expect(await getTopics(netA)).toEqual([
      expect.stringContaining("beacon_attestation"),
      expect.stringContaining("beacon_attestation"),
    ]);
  });
});

async function getTopics(net: Network): Promise<string[]> {
  return Object.keys(await net.dumpMeshPeers());
}
