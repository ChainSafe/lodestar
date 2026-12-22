import {EventEmitter} from "node:events";
import {privateKeyFromRaw} from "@libp2p/crypto/keys";
import type {Connection, PeerId} from "@libp2p/interface";
import {multiaddr} from "@multiformats/multiaddr";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {type ENR, SignableENR} from "@chainsafe/enr";
import {createBeaconConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import type {LoggerNode} from "@lodestar/logger/node";
import {ssz} from "@lodestar/types";
import {defer, sleep} from "@lodestar/utils";
import {getNodeApi} from "../../../../src/api/impl/node/index.js";
import type {ApiModules} from "../../../../src/api/impl/types.js";
import {defaultApiOptions} from "../../../../src/api/options.js";
import {Libp2pEvent} from "../../../../src/constants/index.js";
import {NetworkCore} from "../../../../src/network/core/networkCore.js";
import type {Discv5Worker} from "../../../../src/network/discv5/index.js";
import type {LodestarDiscv5Opts} from "../../../../src/network/discv5/types.js";
import {NetworkEvent, NetworkEventBus} from "../../../../src/network/events.js";
import type {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import type {Libp2p} from "../../../../src/network/interface.js";
import type {NetworkConfig} from "../../../../src/network/networkConfig.js";
import {PeerDiscovery} from "../../../../src/network/peers/discover.js";
import {type IReqRespBeaconNodePeerManager, PeerManager} from "../../../../src/network/peers/peerManager.js";
import {PeersData} from "../../../../src/network/peers/peersData.js";
import {PeerRpcScoreStore} from "../../../../src/network/peers/score/index.js";
import {ReqRespMethod} from "../../../../src/network/reqresp/types.js";
import {LocalStatusCache} from "../../../../src/network/statusCache.js";
import {type SubnetsService, computeNodeId} from "../../../../src/network/subnets/index.js";
import {CustodyConfig} from "../../../../src/util/dataColumns.js";
import {ClockStopped} from "../../../mocks/clock.js";
import {getMockedLogger} from "../../../mocks/loggerMock.js";

vi.mock("../../../../src/network/processor/gossipHandlers.js", () => ({getGossipHandlers: vi.fn()}));

const maxPeers = 10;
const maxDiscoveredEnrs = 11;

function createEnr(index: number): SignableENR {
  const keyBytes = new Uint8Array(32);
  new DataView(keyBytes.buffer).setUint32(28, index);
  const enr = SignableENR.createFromPrivateKey(privateKeyFromRaw(keyBytes));
  enr.setLocationMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/9000"));
  return enr;
}

function createConnection(peerId: PeerId): Connection {
  return {
    direction: "inbound",
    status: "open",
    remotePeer: peerId,
    remoteAddr: multiaddr("/ip4/127.0.0.1/tcp/9000"),
  } as Connection;
}

describe("network / peers / PeerManager ENRs", () => {
  const managers: PeerManager[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.close();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function setup(preOpenEnr?: SignableENR) {
    const localEnr = createEnr(1000);
    const libp2pEvents = new EventTarget();
    const connectionEvents = new EventTarget();
    const connections = new Map<string, {key: PeerId; value: Connection[]}>();
    const libp2p = {
      addEventListener: libp2pEvents.addEventListener.bind(libp2pEvents),
      removeEventListener: libp2pEvents.removeEventListener.bind(libp2pEvents),
      peerStore: {merge: vi.fn().mockResolvedValue(undefined)},
      services: {
        components: {
          events: connectionEvents,
          transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
          connectionManager: {getConnectionsMap: () => ({map: connections}), getDialQueue: () => []},
        },
      },
    } as unknown as Libp2p;
    const peersData = new PeersData();
    const discv5 = Object.assign(new EventEmitter(), {
      close: async () => {},
      getKadValues: vi.fn<Discv5Worker["getKadValues"]>().mockResolvedValue([]),
    });
    const networkConfig = {
      config: createBeaconConfig(config, new Uint8Array(32)),
      nodeId: computeNodeId(localEnr.peerId),
    } as NetworkConfig;
    const modules = {
      privateKey: privateKeyFromRaw(localEnr.privateKey),
      libp2p,
      networkConfig,
      clock: new ClockStopped(0),
      peerRpcScores: new PeerRpcScoreStore(),
      peersData,
      metrics: null,
      logger: getMockedLogger() as unknown as LoggerNode,
    };
    const discovery = new PeerDiscovery(
      modules,
      {
        maxPeers,
        discv5FirstQueryDelayMs: 0,
        discv5: {bootEnrs: []} as unknown as LodestarDiscv5Opts,
      },
      discv5 as unknown as Discv5Worker
    );
    vi.spyOn(discovery, "discoverPeers").mockImplementation(() => {});
    if (preOpenEnr) {
      discv5.emit("discovered", preOpenEnr.toENR());
      connections.set(preOpenEnr.peerId.toString(), {
        key: preOpenEnr.peerId,
        value: [createConnection(preOpenEnr.peerId)],
      });
    }
    const subnetsService = {getActiveSubnets: () => []} as unknown as SubnetsService;
    const manager = new PeerManager(
      {
        ...modules,
        events: new NetworkEventBus(),
        reqResp: {
          sendPing: vi.fn<IReqRespBeaconNodePeerManager["sendPing"]>(),
          sendStatus: vi.fn<IReqRespBeaconNodePeerManager["sendStatus"]>(),
          sendMetadata: vi.fn<IReqRespBeaconNodePeerManager["sendMetadata"]>(),
          sendGoodbye: vi.fn<IReqRespBeaconNodePeerManager["sendGoodbye"]>(),
        },
        gossip: {scoreParams: {}, isDirectPeer: () => false, getScore: () => 0} as unknown as Eth2Gossipsub,
        attnetsService: subnetsService,
        syncnetsService: subnetsService,
        statusCache: new LocalStatusCache(ssz.phase0.Status.defaultValue()),
      },
      {maxPeers, targetPeers: maxPeers, targetGroupPeers: 0, discv5: null},
      discovery
    );
    managers.push(manager);
    const networkCore = new NetworkCore({
      ...modules,
      config: networkConfig.config,
      peerManager: manager,
    } as unknown as ConstructorParameters<typeof NetworkCore>[0]);

    function connect(peerId: PeerId): Connection {
      const connection = createConnection(peerId);
      const existing = connections.get(peerId.toString())?.value ?? [];
      connections.set(peerId.toString(), {key: peerId, value: [...existing, connection]});
      connectionEvents.dispatchEvent(new CustomEvent(Libp2pEvent.connectionOpen, {detail: connection}));
      return connection;
    }

    function disconnect(connection: Connection): void {
      connection.status = "closed";
      connectionEvents.dispatchEvent(new CustomEvent(Libp2pEvent.connectionClose, {detail: connection}));
    }

    function discover(enr: SignableENR): Promise<void> {
      const onDiscovered = discv5.listeners("discovered")[0] as (enr: ENR) => Promise<void>;
      return onDiscovered(enr.toENR());
    }

    function churn(count = maxDiscoveredEnrs + 1): void {
      for (let index = 2; index < count + 2; index++) void discover(createEnr(index));
    }

    return {
      manager,
      discovery,
      peersData,
      networkCore,
      discv5,
      logger: modules.logger,
      connect,
      disconnect,
      discover,
      churn,
    };
  }

  it("keeps a connected peer ENR in API responses after discovery cache eviction", async () => {
    const {networkCore, discover, connect, churn} = setup();
    const enr = createEnr(1);
    const peerIdStr = enr.peerId.toString();
    await discover(enr);
    connect(enr.peerId);
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(enr.encodeTxt());
    churn();

    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(enr.encodeTxt());
    expect((await networkCore.dumpPeers()).map((peer) => peer.enr)).toEqual([enr.encodeTxt()]);
  });

  it("refreshes discovery cache recency when a peer is rediscovered", async () => {
    const {discovery, discover} = setup();
    const enrs = Array.from({length: maxDiscoveredEnrs + 1}, (_, index) => createEnr(index + 1));
    for (const enr of enrs.slice(0, maxDiscoveredEnrs)) await discover(enr);
    await discover(enrs[0]);
    await discover(enrs[maxDiscoveredEnrs]);

    expect(discovery.getDiscoveredEnr(enrs[0].peerId.toString())).toEqual({
      txt: enrs[0].encodeTxt(),
      seq: enrs[0].seq,
    });
    expect(discovery.getDiscoveredEnr(enrs[1].peerId.toString())).toBeUndefined();
    expect(discovery.getDiscoveredEnr(enrs[maxDiscoveredEnrs].peerId.toString())).toEqual({
      txt: enrs[maxDiscoveredEnrs].encodeTxt(),
      seq: enrs[maxDiscoveredEnrs].seq,
    });
  });

  it.each([1n, 2n, 3n])("updates cached and connected ENRs only for an equal or higher seq (%s)", async (seq) => {
    const {discovery, peersData, networkCore, connect, discover} = setup();
    const stored = createEnr(1);
    stored.seq = 2n;
    const incoming = createEnr(1);
    incoming.setLocationMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/9001"));
    incoming.seq = seq;
    const peerIdStr = stored.peerId.toString();
    await discover(stored);
    connect(stored.peerId);
    await discover(incoming);

    const expected = seq >= stored.seq ? incoming : stored;
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(expected.encodeTxt());
    expect(discovery.getDiscoveredEnr(peerIdStr)).toEqual({txt: expected.encodeTxt(), seq: expected.seq});
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toEqual({txt: expected.encodeTxt(), seq: expected.seq});
  });

  it("preserves a connected higher-seq ENR when a lower-seq ENR arrives after cache eviction", async () => {
    const {discovery, peersData, networkCore, connect, discover, churn} = setup();
    const stored = createEnr(1);
    stored.seq = 2n;
    const incoming = createEnr(1);
    incoming.setLocationMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/9001"));
    incoming.seq = 1n;
    const peerIdStr = stored.peerId.toString();
    await discover(stored);
    connect(stored.peerId);
    churn();
    expect(discovery.getDiscoveredEnr(peerIdStr)).toBeUndefined();
    await discover(incoming);

    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(stored.encodeTxt());
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toEqual({txt: stored.encodeTxt(), seq: stored.seq});
    expect(discovery.getDiscoveredEnr(peerIdStr)).toEqual({txt: incoming.encodeTxt(), seq: incoming.seq});
  });

  it("fills an unknown inbound peer ENR when discovered after connection", async () => {
    const {peersData, networkCore, connect, discover, churn} = setup();
    const enr = createEnr(1);
    const peerIdStr = enr.peerId.toString();
    connect(enr.peerId);
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toBeNull();
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBeNull();

    await discover(enr);
    churn();
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(enr.encodeTxt());
  });

  it("retains the ENR across duplicate connections until the last connection closes", async () => {
    const {peersData, connect, disconnect, discover, churn} = setup();
    const enr = createEnr(1);
    const peerIdStr = enr.peerId.toString();
    await discover(enr);
    const first = connect(enr.peerId);
    churn();
    const second = connect(enr.peerId);
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});

    disconnect(first);
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});
    disconnect(second);
    expect(peersData.connectedPeers.has(peerIdStr)).toBe(false);

    connect(enr.peerId);
    expect(peersData.connectedPeers.get(peerIdStr)?.enr).toBeNull();
  });

  it("copies discovered ENRs when bootstrapping already open connections", () => {
    const enr = createEnr(1);
    const {discovery, peersData, churn} = setup(enr);
    churn();

    expect(discovery.getDiscoveredEnr(enr.peerId.toString())).toBeUndefined();
    expect(peersData.connectedPeers.get(enr.peerId.toString())?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});
  });

  it("hydrates a missing ENR on the heartbeat and retains it after it leaves the routing table", async () => {
    const {manager, networkCore, discv5, connect} = setup();
    const enr = createEnr(1);
    const peerIdStr = enr.peerId.toString();
    connect(enr.peerId);
    discv5.getKadValues.mockResolvedValueOnce([enr.toENR()]);
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBeNull();
    expect(discv5.getKadValues).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);
    expect((await networkCore.dumpPeer(peerIdStr))?.enr).toBe(enr.encodeTxt());
    manager.onCommitteeSubscriptions();
    expect((await networkCore.dumpPeers()).map((peer) => peer.enr)).toEqual([enr.encodeTxt()]);
    expect(discv5.getKadValues).toHaveBeenCalledOnce();
    expect(discv5.getKadValues).toHaveBeenCalledWith([enr.nodeId]);
  });

  it("queries only peers missing an ENR and matches results by node id", async () => {
    const {networkCore, peersData, discv5, discover, connect} = setup();
    const known = createEnr(1);
    const first = createEnr(2);
    const second = createEnr(3);
    const unrelated = createEnr(4);
    await discover(known);
    connect(known.peerId);
    connect(first.peerId);
    connect(second.peerId);
    discv5.getKadValues.mockResolvedValueOnce([unrelated.toENR(), second.toENR()]);

    await vi.advanceTimersByTimeAsync(30_000);

    expect(discv5.getKadValues).toHaveBeenCalledOnce();
    expect(discv5.getKadValues).toHaveBeenCalledWith([first.nodeId, second.nodeId]);
    expect((await networkCore.dumpPeer(known.peerId.toString()))?.enr).toBe(known.encodeTxt());
    expect((await networkCore.dumpPeer(first.peerId.toString()))?.enr).toBeNull();
    expect((await networkCore.dumpPeer(second.peerId.toString()))?.enr).toBe(second.encodeTxt());
    expect(peersData.connectedPeers.has(unrelated.peerId.toString())).toBe(false);
  });

  it("skips a KAD ENR that fails to encode and fills the next valid peer on the heartbeat", async () => {
    const {networkCore, peersData, discv5, logger, connect} = setup();
    const invalid = createEnr(1).toENR();
    const valid = createEnr(2).toENR();
    const error = new Error("invalid ENR");
    const encode = vi.spyOn(invalid, "encodeTxt").mockImplementation(() => {
      throw error;
    });
    connect(invalid.peerId);
    connect(valid.peerId);
    discv5.getKadValues.mockResolvedValueOnce([invalid, valid]);

    await vi.advanceTimersByTimeAsync(30_000);

    expect((await networkCore.dumpPeer(valid.peerId.toString()))?.enr).toBe(valid.encodeTxt());
    expect(peersData.connectedPeers.get(invalid.peerId.toString())?.enr).toBeNull();
    expect(peersData.connectedPeers.get(valid.peerId.toString())?.enr).toEqual({
      txt: valid.encodeTxt(),
      seq: valid.seq,
    });
    expect(encode).toHaveBeenCalledOnce();
    expect(logger.debug).toHaveBeenCalledWith("Could not encode peer ENR", {}, error);
    expect(discv5.getKadValues).toHaveBeenCalledOnce();
    expect(discv5.getKadValues).toHaveBeenCalledWith([invalid.nodeId, valid.nodeId]);
  });

  it("returns peer snapshots and counts without querying KAD", async () => {
    const {networkCore, discv5, connect} = setup();
    const enr = createEnr(1);
    connect(enr.peerId);
    discv5.getKadValues.mockResolvedValue([enr.toENR()]);
    const api = getNodeApi(defaultApiOptions, {network: networkCore} as unknown as Pick<
      ApiModules,
      "network" | "sync" | "chain"
    >);

    expect((await networkCore.dumpPeer(enr.peerId.toString()))?.enr).toBeNull();
    expect((await networkCore.dumpPeers()).map((peer) => peer.enr)).toEqual([null]);
    expect(await api.getPeerCount()).toEqual({
      data: {disconnected: 0, connecting: 0, connected: 1, disconnecting: 0},
    });
    expect(discv5.getKadValues).not.toHaveBeenCalled();
  });

  it("skips KAD when no connected peer is missing an ENR", async () => {
    const {manager, discv5, discover, connect, disconnect} = setup();
    manager.onCommitteeSubscriptions();
    const enr = createEnr(1);
    await discover(enr);
    const connection = connect(enr.peerId);
    manager.onCommitteeSubscriptions();
    disconnect(connection);
    manager.onCommitteeSubscriptions();
    await Promise.resolve();

    expect(discv5.getKadValues).not.toHaveBeenCalled();
  });

  it("preserves connected ENRs when KAD rejects and retries on the next heartbeat", async () => {
    const {manager, networkCore, discv5, logger, discover, connect, churn} = setup();
    const known = createEnr(1);
    const missing = createEnr(50);
    await discover(known);
    connect(known.peerId);
    connect(missing.peerId);
    churn();
    const error = new Error("discv5 stopped");
    discv5.getKadValues.mockRejectedValueOnce(error);
    manager.onCommitteeSubscriptions();
    await Promise.resolve();

    expect((await networkCore.dumpPeer(known.peerId.toString()))?.enr).toBe(known.encodeTxt());
    expect((await networkCore.dumpPeer(missing.peerId.toString()))?.enr).toBeNull();
    expect(logger.debug).toHaveBeenCalledWith("Could not update peer ENRs from discv5", {}, error);

    discv5.getKadValues.mockResolvedValueOnce([missing.toENR()]);
    manager.onCommitteeSubscriptions();
    await Promise.resolve();
    expect((await networkCore.dumpPeer(missing.peerId.toString()))?.enr).toBe(missing.encodeTxt());
    expect(discv5.getKadValues).toHaveBeenCalledTimes(2);
  });

  it("does not restore disconnected peer data when a pending KAD lookup resolves", async () => {
    const {manager, networkCore, peersData, discv5, connect, disconnect} = setup();
    const enr = createEnr(1);
    const peerIdStr = enr.peerId.toString();
    const connection = connect(enr.peerId);
    const lookup = defer<Awaited<ReturnType<Discv5Worker["getKadValues"]>>>();
    discv5.getKadValues.mockReturnValueOnce(lookup.promise);
    manager.onCommitteeSubscriptions();
    expect(discv5.getKadValues).toHaveBeenCalledOnce();

    disconnect(connection);
    lookup.resolve([enr.toENR()]);
    await Promise.resolve();

    expect(await networkCore.dumpPeer(peerIdStr)).toMatchObject({enr: null, state: "disconnected"});
    expect(peersData.connectedPeers.has(peerIdStr)).toBe(false);
  });

  it("does not overwrite an ENR discovered while a KAD lookup is pending", async () => {
    const {manager, peersData, discv5, connect, discover} = setup();
    const enr = createEnr(1);
    connect(enr.peerId);
    const oldEnr = enr.toENR();
    const lookup = defer<Awaited<ReturnType<Discv5Worker["getKadValues"]>>>();
    discv5.getKadValues.mockReturnValueOnce(lookup.promise);
    manager.onCommitteeSubscriptions();

    enr.setLocationMultiaddr(multiaddr("/ip4/127.0.0.1/tcp/9001"));
    await discover(enr);
    lookup.resolve([oldEnr]);
    await Promise.resolve();

    expect(peersData.connectedPeers.get(enr.peerId.toString())?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});
  });

  it("coalesces pending KAD lookups and retries missing peers on a later heartbeat", async () => {
    const {manager, peersData, discv5, connect} = setup();
    const enr = createEnr(1);
    connect(enr.peerId);
    const lookup = defer<Awaited<ReturnType<Discv5Worker["getKadValues"]>>>();
    discv5.getKadValues.mockReturnValueOnce(lookup.promise);
    manager.onCommitteeSubscriptions();
    manager.onCommitteeSubscriptions();
    expect(discv5.getKadValues).toHaveBeenCalledOnce();

    lookup.resolve([]);
    await Promise.resolve();
    discv5.getKadValues.mockResolvedValueOnce([enr.toENR()]);
    manager.onCommitteeSubscriptions();
    await Promise.resolve();

    expect(peersData.connectedPeers.get(enr.peerId.toString())?.enr).toEqual({txt: enr.encodeTxt(), seq: enr.seq});
    expect(discv5.getKadValues).toHaveBeenCalledTimes(2);
  });
});

describe("network / peers / PeerManager protocol refresh", () => {
  const managers: PeerManager[] = [];

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.close();
  });

  it("refreshes advertised reqresp methods when a long-lived peer gains a fork protocol", async () => {
    const localEnr = createEnr(1000);
    const remotePeerId = createEnr(1).peerId;
    const connectionEvents = new EventTarget();
    const connections = new Map<string, {key: PeerId; value: Connection[]}>();
    const identify = vi
      .fn()
      .mockResolvedValueOnce({
        agentVersion: "Lighthouse/v6.0.1",
        protocols: [
          "/eth2/beacon_chain/req/status/1/ssz_snappy",
          "/eth2/beacon_chain/req/beacon_blocks_by_root/2/ssz_snappy",
        ],
      })
      .mockResolvedValueOnce({
        agentVersion: "Lighthouse/v6.0.1",
        protocols: [
          "/eth2/beacon_chain/req/status/1/ssz_snappy",
          "/eth2/beacon_chain/req/beacon_blocks_by_root/2/ssz_snappy",
          "/eth2/beacon_chain/req/data_column_sidecars_by_root/1/ssz_snappy",
        ],
      });
    const libp2p = {
      addEventListener: () => {},
      removeEventListener: () => {},
      peerStore: {merge: vi.fn().mockResolvedValue(undefined)},
      hangUp: vi.fn().mockResolvedValue(undefined),
      services: {
        identify: {identify},
        components: {
          events: connectionEvents,
          transportManager: {getTransports: () => [{[Symbol.toStringTag]: "@libp2p/tcp"}]},
          connectionManager: {getConnectionsMap: () => ({map: connections}), getDialQueue: () => []},
        },
      },
    } as unknown as Libp2p;
    const beaconConfig = createBeaconConfig(config, new Uint8Array(32));
    const nodeId = computeNodeId(localEnr.peerId);
    const networkConfig = {
      config: beaconConfig,
      nodeId,
      custodyConfig: new CustodyConfig({nodeId, config: beaconConfig}),
    } as NetworkConfig;
    const events = new NetworkEventBus();
    const status = ssz.phase0.Status.defaultValue();
    const statusCache = new LocalStatusCache(status);
    const manager = new PeerManager(
      {
        privateKey: privateKeyFromRaw(localEnr.privateKey),
        libp2p,
        networkConfig,
        clock: new ClockStopped(0),
        peerRpcScores: new PeerRpcScoreStore(),
        peersData: new PeersData(),
        metrics: null,
        logger: getMockedLogger() as unknown as LoggerNode,
        events,
        reqResp: {
          sendPing: vi.fn<IReqRespBeaconNodePeerManager["sendPing"]>().mockResolvedValue(0n),
          sendStatus: vi.fn<IReqRespBeaconNodePeerManager["sendStatus"]>().mockResolvedValue(status),
          sendMetadata: vi.fn<IReqRespBeaconNodePeerManager["sendMetadata"]>(),
          sendGoodbye: vi.fn<IReqRespBeaconNodePeerManager["sendGoodbye"]>().mockResolvedValue(undefined),
        },
        gossip: {scoreParams: {}, isDirectPeer: () => false, getScore: () => 0} as unknown as Eth2Gossipsub,
        attnetsService: {getActiveSubnets: () => []} as unknown as SubnetsService,
        syncnetsService: {getActiveSubnets: () => []} as unknown as SubnetsService,
        statusCache,
      },
      {maxPeers, targetPeers: maxPeers, targetGroupPeers: 0, discv5: null},
      null
    );
    managers.push(manager);

    const methodsByUpdate: (string[] | null)[] = [];
    events.on(NetworkEvent.peerReqRespMethods, ({methods}) => {
      methodsByUpdate.push(methods);
    });

    const connection = createConnection(remotePeerId);
    connections.set(remotePeerId.toString(), {key: remotePeerId, value: [connection]});
    connectionEvents.dispatchEvent(new CustomEvent(Libp2pEvent.connectionOpen, {detail: connection}));

    events.emit(NetworkEvent.reqRespRequest, {
      request: {method: ReqRespMethod.Status, body: status},
      peer: remotePeerId,
      peerClient: "Unknown",
    });
    await sleep(0);

    expect(identify).toHaveBeenCalledTimes(1);
    expect(methodsByUpdate.at(-1)).toEqual([ReqRespMethod.Status, ReqRespMethod.BeaconBlocksByRoot]);

    const postForkStatus = ssz.phase0.Status.clone(status);
    postForkStatus.forkDigest = Uint8Array.from([1, 2, 3, 4]);
    statusCache.update(postForkStatus);
    events.emit(NetworkEvent.reqRespRequest, {
      request: {method: ReqRespMethod.Status, body: postForkStatus},
      peer: remotePeerId,
      peerClient: "Unknown",
    });
    await sleep(0);

    expect(identify).toHaveBeenCalledTimes(2);
    expect(methodsByUpdate.at(-1)).toEqual([
      ReqRespMethod.Status,
      ReqRespMethod.BeaconBlocksByRoot,
      ReqRespMethod.DataColumnSidecarsByRoot,
    ]);
  });
});
