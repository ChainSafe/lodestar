import {EventEmitter} from "node:events";
import {generateKeyPair, privateKeyFromRaw} from "@libp2p/crypto/keys";
import {multiaddr} from "@multiformats/multiaddr";
import {describe, expect, it, vi} from "vitest";
import {type ENR, SignableENR} from "@chainsafe/enr";
import {config} from "@lodestar/config/default";
import type {LoggerNode} from "@lodestar/logger/node";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import type {Discv5Worker} from "../../../../src/network/discv5/index.js";
import type {LodestarDiscv5Opts} from "../../../../src/network/discv5/types.js";
import type {Libp2p} from "../../../../src/network/interface.js";
import type {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {
  PeerDiscovery,
  type PeerDiscoveryModules,
  type PeerDiscoveryOpts,
} from "../../../../src/network/peers/discover.js";
import {PeersData} from "../../../../src/network/peers/peersData.js";
import {type IPeerRpcScoreStore, PeerRpcScoreStore, ScoreState} from "../../../../src/network/peers/score/index.js";
import {computeNodeId} from "../../../../src/network/subnets/interface.js";
import type {IClock} from "../../../../src/util/clock.js";
import {getCustodyGroups} from "../../../../src/util/dataColumns.js";
import {peerIdFromString} from "../../../../src/util/peerId.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";
import {getRandPeerIdStr, getValidPeerId} from "../../../utils/peer.js";

describe("network / peers / discover", () => {
  it("PeerId API", () => {
    const peerId = getValidPeerId();
    const peerIdStr = peerId.toString();
    const peerFromHex = peerIdFromString(peerIdStr);
    expect(peerFromHex.toString()).toBe(peerIdStr);
  });

  it.each([true, false])("handles ENRs that fail to encode (transport: %s)", async (hasTransport) => {
    const logger = getMockedLogger();
    const keyBytes = new Uint8Array(32);
    keyBytes[31] = 1;
    const privateKey = privateKeyFromRaw(keyBytes);
    const signableEnr = SignableENR.createFromPrivateKey(privateKey);
    const address = multiaddr("/ip4/127.0.0.1/tcp/9000");
    if (hasTransport) signableEnr.setLocationMultiaddr(address);
    const enr = signableEnr.toENR();
    const error = new Error("invalid ENR");
    const encode = vi.spyOn(enr, "encodeTxt").mockImplementation(() => {
      throw error;
    });
    const merge = vi.fn().mockResolvedValue({addresses: [{multiaddr: address}]});
    const dial = vi.fn().mockResolvedValue(undefined);
    const libp2p = {
      addEventListener: () => {},
      peerStore: {merge},
      dial,
      services: {
        components: {
          transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
          connectionManager: {getConnectionsMap: () => ({map: new Map()}), getDialQueue: () => []},
        },
      },
    } as unknown as Libp2p;
    const discv5 = new EventEmitter();
    const discovery = new PeerDiscovery(
      {
        privateKey,
        networkConfig: {config} as unknown as NetworkConfig,
        libp2p,
        clock: {currentSlot: 0, genesisTime: 0} as unknown as IClock,
        peerRpcScores: {
          getScoreState: () => ScoreState.Healthy,
          isCoolingDown: () => false,
        } as unknown as IPeerRpcScoreStore,
        peersData: new PeersData(),
        metrics: null,
        logger: logger as unknown as LoggerNode,
      },
      {
        maxPeers: 50,
        discv5FirstQueryDelayMs: 0,
        discv5: {bootEnrs: []} as unknown as LodestarDiscv5Opts,
      },
      discv5 as unknown as Discv5Worker
    );
    const onDiscovered = discv5.listeners("discovered")[0] as (enr: ENR) => Promise<void>;

    await expect(onDiscovered(enr)).resolves.toBeUndefined();

    expect(discovery.getDiscoveredEnr(enr.peerId.toString())).toBeUndefined();
    expect(encode).toHaveBeenCalledOnce();
    expect(logger.debug).toHaveBeenCalledWith("Could not encode peer ENR", {}, error);
    if (hasTransport) {
      discovery.discoverPeers(1, new Map());
      await Promise.resolve();
      expect(merge).toHaveBeenCalledWith(enr.peerId, {multiaddrs: [address]});
      expect(dial).toHaveBeenCalledWith(enr.peerId);
    } else {
      expect(logger.warn).toHaveBeenCalledWith("Discv5 worker sent enr without any transport multiaddr", {
        enr: undefined,
      });
      expect(dial).not.toHaveBeenCalled();
    }
  });

  describe("custody group discovery", () => {
    const peerId = getValidPeerId();
    const groups = getCustodyGroups(config, computeNodeId(peerId), config.CUSTODY_REQUIREMENT);
    const address = multiaddr("/ip4/127.0.0.1/tcp/9000");

    async function setup() {
      const logger = getMockedLogger();
      const dial = vi.fn();
      const libp2p = Object.assign(new EventTarget(), {
        dial,
        peerStore: {merge: async () => ({addresses: [{multiaddr: address}]})},
        services: {
          components: {
            transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
            connectionManager: {getConnectionsMap: () => ({map: new Map()}), getDialQueue: () => []},
          },
        },
      });
      const findRandomNode = vi.fn<Discv5Worker["findRandomNode"]>().mockResolvedValue([]);
      const discovery = new PeerDiscovery(
        {
          privateKey: await generateKeyPair("secp256k1"),
          networkConfig: {config} as NetworkConfig,
          libp2p: libp2p as unknown as Libp2p,
          clock: {currentSlot: config.FULU_FORK_EPOCH * SLOTS_PER_EPOCH} as IClock,
          peerRpcScores: new PeerRpcScoreStore(),
          peersData: new PeersData(),
          metrics: null,
          logger: logger as unknown as LoggerNode,
        },
        {maxPeers: 50, discv5FirstQueryDelayMs: 0, discv5: {bootEnrs: []} as unknown as LodestarDiscv5Opts},
        {on: vi.fn(), findRandomNode} as unknown as Discv5Worker
      );
      const discoverPeer = () =>
        libp2p.dispatchEvent(new CustomEvent("peer:discovery", {detail: {id: peerId, multiaddrs: [address]}}));
      return {discovery, discoverPeer, findRandomNode, dial, logger};
    }

    it("queries once with an empty cache and dials a result for the requested group at target peers", async () => {
      const {discovery, discoverPeer, findRandomNode, dial} = await setup();
      let finishQuery!: () => void;
      findRandomNode.mockReturnValueOnce(
        new Promise((resolve) => {
          finishQuery = () => resolve([]);
        })
      );
      const requested = new Map([[groups[0], 1]]);
      discovery.discoverPeers(0, requested);
      await vi.waitFor(() => expect(findRandomNode).toHaveBeenCalledOnce());
      discovery.discoverPeers(0, requested);
      discoverPeer();
      await vi.waitFor(() => expect(dial).toHaveBeenCalledExactlyOnceWith(peerId));
      expect(findRandomNode).toHaveBeenCalledOnce();
      finishQuery();
    });

    it.each([1, 2])("credits a cached peer once towards each group with target %i", async (target) => {
      const {discovery, discoverPeer, findRandomNode, dial, logger} = await setup();
      discoverPeer();
      discovery.discoverPeers(
        0,
        new Map([
          [groups[0], target],
          [groups[1], 1],
        ])
      );
      await vi.waitFor(() => expect(dial).toHaveBeenCalledExactlyOnceWith(peerId));
      expect(logger.debug).toHaveBeenCalledWith(
        "Discover peers outcome",
        expect.objectContaining({
          groupPeersToDiscover: target - 1,
          shouldRunFindRandomNodeQuery: target > 1,
        })
      );
      expect(findRandomNode).toHaveBeenCalledTimes(target > 1 ? 1 : 0);
    });

    it("defers an unrelated dial while custody peers are needed", async () => {
      const {discovery, discoverPeer, findRandomNode, dial} = await setup();
      let otherGroup = 0;
      while (groups.includes(otherGroup)) otherGroup++;
      discovery.discoverPeers(1, new Map([[otherGroup, 1]]));
      discoverPeer();
      await vi.waitFor(() => expect(findRandomNode).toHaveBeenCalledOnce());
      expect(dial).not.toHaveBeenCalled();

      discovery.discoverPeers(1, new Map());
      await vi.waitFor(() => expect(dial).toHaveBeenCalledExactlyOnceWith(peerId));
    });

    it("clears previously requested groups and skips zero targets", async () => {
      const {discovery, discoverPeer, logger, dial} = await setup();
      discovery.discoverPeers(0, new Map([[groups[0], 1]]));
      discovery.discoverPeers(0, new Map());
      discoverPeer();
      discovery.discoverPeers(0, new Map([[groups[1], 0]]));
      await Promise.resolve();
      expect(dial).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(
        "Discover peers outcome",
        expect.objectContaining({
          groupsToDiscover: "",
          groupPeersToDiscover: 0,
          shouldRunFindRandomNodeQuery: false,
        })
      );
    });
  });

  // Regression test for https://github.com/ChainSafe/lodestar/pull/9560
  // When network.connectToDiscv5Bootnodes is enabled, the constructor synchronously processes the
  // bootENRs (onDiscoveredENR -> handleDiscoveredPeer), which reads this.transports. Previously
  // this.transports was assigned at the END of the constructor, so it was still undefined during
  // bootENR processing and handleDiscoveredPeer threw
  // "Cannot read properties of undefined (reading 'includes')" (caught + logged as "Error onDiscovered"),
  // meaning the node never dialed its bootnodes on startup.
  it("processes bootENRs at construction without throwing on undefined transports", async () => {
    const logger = getMockedLogger();

    const privateKey = await generateKeyPair("secp256k1");
    const enr = SignableENR.createFromPrivateKey(privateKey);
    enr.setLocationMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/9000"));
    const bootEnr = enr.encodeTxt();

    const libp2p = {
      addEventListener: () => {},
      services: {
        components: {
          transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
          connectionManager: {getConnectionsMap: () => ({map: new Map()}), getDialQueue: () => []},
        },
      },
    } as unknown as Libp2p;

    const modules: PeerDiscoveryModules = {
      privateKey,
      networkConfig: {config} as unknown as NetworkConfig,
      libp2p,
      clock: {currentSlot: 0, genesisTime: 0} as unknown as IClock,
      peerRpcScores: {
        getScoreState: () => ScoreState.Healthy,
        isCoolingDown: () => false,
      } as unknown as IPeerRpcScoreStore,
      peersData: new PeersData(),
      metrics: null,
      logger: logger as unknown as LoggerNode,
    };
    const opts: PeerDiscoveryOpts = {
      maxPeers: 50,
      discv5FirstQueryDelayMs: 0,
      discv5: {bootEnrs: [bootEnr]} as unknown as LodestarDiscv5Opts,
      connectToDiscv5Bootnodes: true,
    };
    const discv5 = {on: () => {}, off: () => {}} as unknown as Discv5Worker;

    new PeerDiscovery(modules, opts, discv5);

    // Allow the fire-and-forget onDiscoveredENR promise(s) to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    const errorMessages = logger.error.mock.calls.map((args) => String(args[0]));
    expect(errorMessages).not.toContain("Error onDiscovered");
  });

  it("does not carry over peersToConnect from previous heartbeats", async () => {
    let dialCount = 0;
    const address = multiaddr("/ip4/127.0.0.1/tcp/9000");
    const libp2p = Object.assign(new EventTarget(), {
      dial: async () => {
        dialCount++;
      },
      peerStore: {merge: async () => ({addresses: [{multiaddr: address}]})},
      services: {
        components: {
          transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
          connectionManager: {getConnectionsMap: () => ({map: new Map()}), getDialQueue: () => []},
        },
      },
    });
    const discovery = new PeerDiscovery(
      {
        privateKey: await generateKeyPair("secp256k1"),
        networkConfig: {config} as unknown as NetworkConfig,
        libp2p: libp2p as unknown as Libp2p,
        clock: {currentSlot: 0, genesisTime: 0} as unknown as IClock,
        peerRpcScores: {
          getScoreState: () => ScoreState.Healthy,
          isCoolingDown: () => false,
        } as unknown as IPeerRpcScoreStore,
        peersData: new PeersData(),
        metrics: null,
        logger: getMockedLogger() as unknown as LoggerNode,
      },
      {maxPeers: 50, discv5FirstQueryDelayMs: 0, discv5: {bootEnrs: []} as unknown as LodestarDiscv5Opts},
      {on: () => {}, findRandomNode: async () => []} as unknown as Discv5Worker
    );

    discovery.discoverPeers(10, new Map());
    discovery.discoverPeers(1, new Map());

    for (const id of [getValidPeerId(), peerIdFromString(await getRandPeerIdStr())]) {
      libp2p.dispatchEvent(new CustomEvent("peer:discovery", {detail: {id, multiaddrs: [address]}}));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dialCount).toBe(1);
  });
});
