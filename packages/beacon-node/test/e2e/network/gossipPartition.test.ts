import {afterEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ssz} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
import {GossipHandlerParamGeneric, GossipType} from "../../../src/network/gossip/index.js";
import {Network} from "../../../src/network/index.js";
import {connect, getPeerIdOf, onPeerConnect} from "../../utils/network.js";
import {getNetworkForTest} from "../../utils/networkWithMockDb.js";

describe("adversarial gossip partition", () => {
  vi.setConfig({testTimeout: 60_000});

  const afterEachCallbacks: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    while (afterEachCallbacks.length > 0) {
      const callback = afterEachCallbacks.pop();
      if (callback) await callback();
    }
  });

  const config = createChainForkConfig(defaultChainConfig);

  async function createNetwork(name: string): Promise<{net: Network; blocks: Uint8Array[]}> {
    const blocks: Uint8Array[] = [];
    const [net, close] = await getNetworkForTest(name, config, {
      // The publishing node must keep all three peers, the default target is one
      opts: {targetPeers: 3},
      gossipHandlersPartial: {
        [GossipType.beacon_block]: async ({gossipData}: GossipHandlerParamGeneric<GossipType.beacon_block>) => {
          blocks.push(gossipData.serializedData);
        },
      },
    });
    afterEachCallbacks.push(close);
    return {net, blocks};
  }

  it("sends the majority and each minority block to disjoint peers", async () => {
    const a = await createNetwork("partition-A");
    const others = [
      await createNetwork("partition-B"),
      await createNetwork("partition-C"),
      await createNetwork("partition-D"),
    ];

    for (const {net} of others) {
      await Promise.all([onPeerConnect(net), connect(a.net, net)]);
    }

    for (const {net} of [a, ...others]) {
      await net.subscribeGossipCoreTopics();
    }
    let meshPeerCount = 0;
    for (let i = 0; i < 40 && meshPeerCount < others.length; i++) {
      await sleep(250);
      meshPeerCount = Math.max(...Object.values(await a.net.dumpMeshPeers()).map((peers) => peers.length));
    }
    expect(meshPeerCount).toBe(others.length);

    const majorityBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    const minorityBlocks = [1, 2].map((proposerIndex) => {
      const block = ssz.phase0.SignedBeaconBlock.defaultValue();
      block.message.proposerIndex = proposerIndex;
      return block;
    });

    // Two of the three peers form the minority, one for each minority block
    const result = await a.net.publishBeaconBlockPartition(majorityBlock, minorityBlocks, 7000);
    expect(result).toEqual({majorityPeers: 1, minorityPeers: [1, 1]});
    await sleep(1000);

    // The minority is the first `minorityBps` fraction of the sorted peer ids, dealt to the minority blocks in order
    const peerIds = await Promise.all(others.map(({net}) => getPeerIdOf(net)));
    const byPeerId = others
      .map(({blocks}, i) => ({blocks, peerId: peerIds[i]}))
      .sort((x, y) => (x.peerId < y.peerId ? -1 : 1));
    const expectedBlocks = [...minorityBlocks, majorityBlock];

    for (const [i, {blocks, peerId}] of byPeerId.entries()) {
      expect(
        blocks.map((block) => Buffer.from(block)),
        `wrong blocks for peer ${peerId}`
      ).toEqual([Buffer.from(ssz.phase0.SignedBeaconBlock.serialize(expectedBlocks[i]))]);
    }
    expect(a.blocks).toHaveLength(0);
  });
});
