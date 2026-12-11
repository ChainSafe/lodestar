import {afterEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {ssz} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
import {GossipHandlerParamGeneric, GossipType} from "../../../src/network/gossip/index.js";
import {Network} from "../../../src/network/index.js";
import {connect, getPeerIdOf, onPeerConnect} from "../../utils/network.js";
import {getNetworkForTest} from "../../utils/networkWithMockDb.js";

describe("adversarial gossip partition", () => {
  vi.setConfig({testTimeout: 30_000});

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
      gossipHandlersPartial: {
        [GossipType.beacon_block]: async ({gossipData}: GossipHandlerParamGeneric<GossipType.beacon_block>) => {
          blocks.push(gossipData.serializedData);
        },
      },
    });
    afterEachCallbacks.push(close);
    return {net, blocks};
  }

  it("sends the majority and minority blocks to disjoint peers", async () => {
    const a = await createNetwork("partition-A");
    const b = await createNetwork("partition-B");
    const c = await createNetwork("partition-C");

    await Promise.all([onPeerConnect(b.net), connect(a.net, b.net)]);
    await Promise.all([onPeerConnect(c.net), connect(a.net, c.net)]);
    expect(a.net.getConnectedPeerCount()).toBe(2);

    for (const {net} of [a, b, c]) {
      await net.subscribeGossipCoreTopics();
    }
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if (Object.values(await a.net.dumpMeshPeers()).some((peers) => peers.length === 2)) break;
    }

    const majorityBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    const minorityBlock = ssz.phase0.SignedBeaconBlock.defaultValue();
    minorityBlock.message.proposerIndex = 1;

    const result = await a.net.publishBeaconBlockPartition(majorityBlock, minorityBlock, 5000);
    expect(result).toEqual({majorityPeers: 1, minorityPeers: 1});
    await sleep(1000);

    // The minority set is the first `minorityBps` fraction of the sorted peer ids
    const peerB = await getPeerIdOf(b.net);
    const peerC = await getPeerIdOf(c.net);
    const [minority, majority] = peerB < peerC ? [b, c] : [c, b];

    expect(minority.blocks.map((block) => Buffer.from(block))).toEqual([
      Buffer.from(ssz.phase0.SignedBeaconBlock.serialize(minorityBlock)),
    ]);
    expect(majority.blocks.map((block) => Buffer.from(block))).toEqual([
      Buffer.from(ssz.phase0.SignedBeaconBlock.serialize(majorityBlock)),
    ]);
    expect(a.blocks).toHaveLength(0);
  });
});
