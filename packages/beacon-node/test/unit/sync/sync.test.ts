import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {testLogger} from "@lodestar/logger/test-utils";
import {SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Slot, Status} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {notWhileSyncing} from "../../../src/api/impl/utils.js";
import {GoodByeReasonCode} from "../../../src/constants/index.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {INetwork, NetworkEvent, PeerAction} from "../../../src/network/index.js";
import {SyncState} from "../../../src/sync/interface.js";
import {BeaconSync} from "../../../src/sync/sync.js";
import {ClockEvent} from "../../../src/util/clock.js";
import {ClockStopped} from "../../mocks/clock.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../mocks/mockedBeaconChain.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../mocks/mockedBeaconDb.js";
import {MockedNetwork, getMockedNetwork} from "../../mocks/mockedNetwork.js";
import {generateProtoBlock} from "../../utils/typeGenerator.js";

describe("BeaconSync.verifyPastFinalizedCheckpoint", () => {
  const peer = "peer";
  const finalizedEpoch = 4;
  const startSlot = computeStartSlotAtEpoch(finalizedEpoch);
  const finalizedRoot = Buffer.alloc(32, 1);
  const otherRoot = Buffer.alloc(32, 2);
  const remote: Status = {
    forkDigest: Buffer.alloc(4),
    finalizedRoot,
    finalizedEpoch,
    headRoot: Buffer.alloc(32, 3),
    headSlot: startSlot + 1,
  };

  let chain: MockedBeaconChain;
  let db: MockedBeaconDb;
  let network: MockedNetwork;
  let sync: BeaconSync;

  beforeEach(() => {
    chain = getMockedBeaconChain();
    db = getMockedBeaconDb();
    network = getMockedNetwork();
    network.reportPeer = vi.fn();
    network.goodbyeAndDisconnect = vi.fn();
    chain.forkChoice.getHead.mockReturnValue(generateProtoBlock());
    sync = new BeaconSync(
      {disableRangeSync: true, disableBlockInputSync: true, isSingleNode: true},
      {config: chain.config, chain, db, network, metrics: null, logger: testLogger()}
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const testCases: {
    id: string;
    canonicalRoot: Buffer | null;
    slot?: Slot | null;
    childSlot?: Slot | null;
    earliestAvailableSlot?: Slot;
    rejected: boolean;
  }[] = [
    {id: "fork choice canonical block matches", canonicalRoot: finalizedRoot, rejected: false},
    {id: "fork choice canonical block differs", canonicalRoot: otherRoot, rejected: true},
    {id: "db root at epoch start", canonicalRoot: null, slot: startSlot, rejected: false},
    {id: "db root after epoch start", canonicalRoot: null, slot: startSlot + 1, rejected: true},
    {
      id: "db root before epoch start, child after epoch start",
      canonicalRoot: null,
      slot: startSlot - 2,
      childSlot: startSlot + 1,
      rejected: false,
    },
    {
      id: "db root before epoch start, child at epoch start",
      canonicalRoot: null,
      slot: startSlot - 2,
      childSlot: startSlot,
      rejected: true,
    },
    {
      id: "db root pruned, child after epoch start",
      canonicalRoot: null,
      slot: null,
      childSlot: startSlot + 1,
      rejected: false,
    },
    {
      id: "db root and child unknown after earliest available slot",
      canonicalRoot: null,
      slot: null,
      childSlot: null,
      earliestAvailableSlot: startSlot - 1,
      rejected: true,
    },
    {
      id: "db root and child unknown at earliest available slot",
      canonicalRoot: null,
      slot: null,
      childSlot: null,
      earliestAvailableSlot: startSlot,
      rejected: false,
    },
  ];

  it.each(testCases)("$id", async ({canonicalRoot, slot, childSlot, earliestAvailableSlot, rejected}) => {
    chain.forkChoice.getCanonicalBlockClosestLteSlot.mockReturnValue(
      canonicalRoot && generateProtoBlock({slot: startSlot, blockRoot: toRootHex(canonicalRoot)})
    );
    db.blockArchive.getSlotByRoot.mockResolvedValue(slot ?? null);
    db.blockArchive.getSlotByParentRoot.mockResolvedValue(childSlot ?? null);
    chain.earliestAvailableSlot = earliestAvailableSlot ?? 0;

    await sync.verifyPastFinalizedCheckpoint(peer, remote);

    if (rejected) {
      expect(network.reportPeer).toHaveBeenCalledWith(peer, PeerAction.Fatal, "PeerFinalizedCheckpointMismatch");
      expect(network.goodbyeAndDisconnect).toHaveBeenCalledWith(peer, GoodByeReasonCode.IRRELEVANT_NETWORK);
    } else {
      expect(network.reportPeer).not.toHaveBeenCalled();
      expect(network.goodbyeAndDisconnect).not.toHaveBeenCalled();
    }
  });
});

describe("BeaconSync network halt", () => {
  const startSlot = 10 * SLOTS_PER_EPOCH;
  const behindSlot = startSlot + 2 * SLOTS_PER_EPOCH + 1;

  function fixture(opts: {headSlot: Slot; isSingleNode?: boolean}) {
    const clock = new ClockStopped(startSlot);
    const chain = {...getMockedBeaconChain(), clock};
    chain.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot: opts.headSlot}));
    let gossipSubscribed = false;
    const network = {
      events: new NetworkEventBus(),
      getConnectedPeerCount: () => 1,
      getConnectedPeers: () => [],
      isSubscribedToGossipCoreTopics: () => gossipSubscribed,
      subscribeGossipCoreTopics: vi.fn(async () => {
        gossipSubscribed = true;
      }),
      unsubscribeGossipCoreTopics: vi.fn(async () => {
        gossipSubscribed = false;
      }),
    } satisfies Pick<
      INetwork,
      | "events"
      | "getConnectedPeerCount"
      | "getConnectedPeers"
      | "isSubscribedToGossipCoreTopics"
      | "subscribeGossipCoreTopics"
      | "unsubscribeGossipCoreTopics"
    >;
    const sync = new BeaconSync(
      {isSingleNode: opts.isSingleNode},
      {
        config: chain.config,
        chain,
        db: getMockedBeaconDb(),
        network: network as unknown as INetwork,
        metrics: null,
        logger: testLogger(),
      }
    );
    const tickEpoch = async (slot: Slot): Promise<void> => {
      clock.setSlot(slot);
      clock.emit(ClockEvent.epoch, clock.currentEpoch);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const status: Status = {
      forkDigest: Buffer.alloc(4),
      finalizedRoot: Buffer.alloc(32),
      finalizedEpoch: 0,
      headRoot: Buffer.alloc(32, 1),
      headSlot: opts.headSlot,
    };
    chain.getStatus = vi.fn(() => status);
    const connectPeer = (peer: string, peerStatus: Status = status): void => {
      network.events.emit(NetworkEvent.peerConnected, {peer, status: peerStatus, clientAgent: "", custodyColumns: []});
    };
    const disconnectPeer = (peer: string): void => {
      network.events.emit(NetworkEvent.peerDisconnected, {peer});
    };
    return {
      chain,
      network,
      sync,
      tickEpoch,
      connectPeer,
      disconnectPeer,
      isGossipSubscribed: () => gossipSubscribed,
    };
  }

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps serving and stays on gossip after the head falls behind with a peer at our head", async () => {
    const {chain, network, sync, tickEpoch, connectPeer, isGossipSubscribed} = fixture({headSlot: startSlot});
    try {
      connectPeer("peer");
      await tickEpoch(startSlot);
      expect(isGossipSubscribed()).toBe(true);
      expect(sync.state).toBe(SyncState.Synced);

      chain.forkChoice.pauseFastConfirmation.mockClear();
      await tickEpoch(behindSlot);

      expect(sync.state).toBe(SyncState.Stalled);
      expect(network.unsubscribeGossipCoreTopics).not.toHaveBeenCalled();
      expect(isGossipSubscribed()).toBe(true);
      expect(chain.forkChoice.pauseFastConfirmation).toHaveBeenCalled();
      expect(() => notWhileSyncing(chain, sync.state)).not.toThrow();

      const pastWindowSlot = startSlot + SLOTS_PER_HISTORICAL_ROOT - SLOTS_PER_EPOCH;
      await tickEpoch(pastWindowSlot);
      expect(sync.state).toBe(SyncState.Stalled);
      expect(() => notWhileSyncing(chain, sync.state)).toThrow(
        `Node is syncing - headSlot ${startSlot} currentSlot ${pastWindowSlot}`
      );
    } finally {
      sync.close();
    }
  });

  it("is WaitingForPeers and keeps gossip off when started behind the clock", async () => {
    const {chain, network, sync, tickEpoch, isGossipSubscribed} = fixture({headSlot: startSlot});
    try {
      await tickEpoch(behindSlot);

      expect(sync.state).toBe(SyncState.WaitingForPeers);
      expect(network.subscribeGossipCoreTopics).not.toHaveBeenCalled();
      expect(isGossipSubscribed()).toBe(false);
      expect(chain.forkChoice.resumeFastConfirmation).not.toHaveBeenCalled();
      expect(() => notWhileSyncing(chain, sync.state)).toThrow("Node is syncing - waiting for peers");
    } finally {
      sync.close();
    }
  });

  it("serves and joins gossip after a restart once a peer reports the same head", async () => {
    const {chain, sync, tickEpoch, connectPeer, isGossipSubscribed} = fixture({headSlot: startSlot});
    try {
      await tickEpoch(behindSlot);
      expect(sync.state).toBe(SyncState.WaitingForPeers);

      connectPeer("peer");

      expect(sync.state).toBe(SyncState.Stalled);
      expect(isGossipSubscribed()).toBe(true);
      expect(chain.forkChoice.resumeFastConfirmation).not.toHaveBeenCalled();
      expect(() => notWhileSyncing(chain, sync.state)).not.toThrow();
    } finally {
      sync.close();
    }
  });

  it("pauses gossip after the head falls behind without a peer at our head", async () => {
    const {chain, network, sync, tickEpoch, connectPeer, disconnectPeer, isGossipSubscribed} = fixture({
      headSlot: startSlot,
    });
    try {
      connectPeer("peer");
      await tickEpoch(startSlot);
      await tickEpoch(behindSlot);
      expect(isGossipSubscribed()).toBe(true);

      disconnectPeer("peer");
      await tickEpoch(behindSlot + SLOTS_PER_EPOCH);

      expect(sync.state).toBe(SyncState.WaitingForPeers);
      expect(network.unsubscribeGossipCoreTopics).toHaveBeenCalledTimes(1);
      expect(isGossipSubscribed()).toBe(false);
      expect(chain.forkChoice.pauseFastConfirmation).toHaveBeenCalled();
    } finally {
      sync.close();
    }
  });

  it("stays WaitingForPeers with only a peer behind our head", async () => {
    const {chain, sync, tickEpoch, connectPeer} = fixture({headSlot: startSlot});
    const behindStatus: Status = {
      forkDigest: Buffer.alloc(4),
      finalizedRoot: Buffer.alloc(32),
      finalizedEpoch: 0,
      headRoot: Buffer.alloc(32, 2),
      headSlot: 1,
    };
    try {
      await tickEpoch(behindSlot);
      connectPeer("peer1", behindStatus);
      expect(sync.state).toBe(SyncState.WaitingForPeers);
      expect(() => notWhileSyncing(chain, sync.state)).toThrow("Node is syncing - waiting for peers");

      connectPeer("peer2");
      expect(sync.state).toBe(SyncState.Stalled);

      connectPeer("peer2", behindStatus);
      expect(sync.state).toBe(SyncState.WaitingForPeers);
    } finally {
      sync.close();
    }
  });

  it("stops serving when the last peer at our head disconnects", async () => {
    const {chain, sync, tickEpoch, connectPeer, disconnectPeer} = fixture({headSlot: startSlot});
    try {
      connectPeer("peer1");
      connectPeer("peer2");
      await tickEpoch(behindSlot);
      expect(sync.state).toBe(SyncState.Stalled);

      disconnectPeer("peer1");
      expect(sync.state).toBe(SyncState.Stalled);

      disconnectPeer("peer2");
      expect(sync.state).toBe(SyncState.WaitingForPeers);
      expect(() => notWhileSyncing(chain, sync.state)).toThrow("Node is syncing - waiting for peers");
    } finally {
      sync.close();
    }
  });

  it("treats a single node as already synced", () => {
    const {chain, sync} = fixture({headSlot: startSlot - 2 * SLOTS_PER_EPOCH - 1, isSingleNode: true});
    try {
      expect(sync.state).toBe(SyncState.Stalled);
      expect(() => notWhileSyncing(chain, sync.state)).not.toThrow();
    } finally {
      sync.close();
    }
  });
});
