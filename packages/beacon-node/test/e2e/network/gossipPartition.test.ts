import {afterEach, describe, expect, it, vi} from "vitest";
import {Type} from "@chainsafe/ssz";
import {ChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ForkAll, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeEpochAtSlot} from "@lodestar/state-transition";
import {SignedBeaconBlock} from "@lodestar/types";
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

  async function createNetwork(name: string, config: ChainForkConfig): Promise<{net: Network; blocks: Uint8Array[]}> {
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

  it.each([
    [ForkName.phase0, 0],
    [ForkName.izar, SLOTS_PER_EPOCH],
  ])("sends %s blocks of each side to disjoint peers", async (fork, slot) => {
    const config = getConfig(fork, computeEpochAtSlot(slot));
    const SignedBeaconBlockType = config.getForkTypes(slot).SignedBeaconBlock as Type<SignedBeaconBlock<ForkAll>>;
    const a = await createNetwork("partition-A", config);
    const others = [
      await createNetwork("partition-B", config),
      await createNetwork("partition-C", config),
      await createNetwork("partition-D", config),
    ];

    for (const {net} of others) {
      await Promise.all([onPeerConnect(net), connect(a.net, net)]);
    }

    // The nodes start at genesis and subscribe to the topics of the next fork ahead of it
    for (const {net} of [a, ...others]) {
      await net.subscribeGossipCoreTopics();
      Object.assign(net["clock"], {currentSlot: slot});
    }
    let meshPeerCount = 0;
    for (let i = 0; i < 40 && meshPeerCount < others.length; i++) {
      await sleep(250);
      const blockTopics = Object.entries(await a.net.dumpMeshPeers()).filter(([topic]) =>
        topic.includes("/beacon_block/")
      );
      meshPeerCount = Math.min(...blockTopics.map(([, peers]) => peers.length));
    }
    expect(meshPeerCount).toBe(others.length);

    const [majorityBlock, ...minorityBlocks] = [0, 1, 2].map((proposerIndex) => {
      const block = SignedBeaconBlockType.defaultValue();
      block.message.slot = slot;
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
      ).toEqual([Buffer.from(SignedBeaconBlockType.serialize(expectedBlocks[i]))]);
    }
    expect(a.blocks).toHaveLength(0);
  });
});
