import {setImmediate as yieldToIO} from "node:timers/promises";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {config as defaultConfig} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateView, computeStartSlotAtEpoch, computeTimeAtSlotMs} from "@lodestar/state-transition";
import {Epoch, Slot, Status} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {GoodByeReasonCode} from "../../../src/constants/index.js";
import {NetworkEventBus} from "../../../src/network/events.js";
import {INetwork, NetworkEvent, PeerAction} from "../../../src/network/index.js";
import {PeerSyncMeta} from "../../../src/network/peers/peersData.js";
import {MAX_NETWORK_HEAD_GAP_EPOCHS} from "../../../src/sync/constants.js";
import {SyncState} from "../../../src/sync/interface.js";
import {BatchStatus} from "../../../src/sync/range/batch.js";
import {SyncChain, SyncChainStatus} from "../../../src/sync/range/chain.js";
import {RangeSync} from "../../../src/sync/range/range.js";
import {BeaconSync} from "../../../src/sync/sync.js";
import {cacheByRangeResponses, downloadByRange} from "../../../src/sync/utils/downloadByRange.js";
import {PeerSyncType, RangeSyncType, getPeerSyncType} from "../../../src/sync/utils/remoteSyncType.js";
import {Clock, ClockEvent} from "../../../src/util/clock.js";
import {CustodyConfig} from "../../../src/util/dataColumns.js";
import {PeerIdStr} from "../../../src/util/peerId.js";
import {ClockStopped} from "../../mocks/clock.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../mocks/mockedBeaconChain.js";
import {MockedBeaconDb, getMockedBeaconDb} from "../../mocks/mockedBeaconDb.js";
import {MockedNetwork, getMockedNetwork} from "../../mocks/mockedNetwork.js";
import {generateProtoBlock} from "../../utils/typeGenerator.js";

vi.mock("../../../src/sync/utils/downloadByRange.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../src/sync/utils/downloadByRange.js")>()),
  downloadByRange: vi.fn(),
  cacheByRangeResponses: vi.fn(),
}));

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

describe("BeaconSync.state", () => {
  const currentSlot = (MAX_NETWORK_HEAD_GAP_EPOCHS + 10) * SLOTS_PER_EPOCH;
  // Beyond the default slotImportTolerance (one epoch) and the gossip unsubscribe distance (two epochs)
  const staleHeadSlot = currentSlot - 3 * SLOTS_PER_EPOCH;
  const maxNetworkHeadGap = MAX_NETWORK_HEAD_GAP_EPOCHS * SLOTS_PER_EPOCH;
  const finalizedEpoch = 4;
  const peerHeadRoot = Buffer.alloc(32, 2);
  const headSlotOffset: Record<PeerSyncType, number> = {
    [PeerSyncType.FullySynced]: 0,
    [PeerSyncType.Advanced]: 2 * SLOTS_PER_EPOCH,
    [PeerSyncType.Behind]: -2 * SLOTS_PER_EPOCH,
  };

  let sync: BeaconSync | undefined;

  afterEach(() => {
    sync?.close();
    sync = undefined;
    vi.restoreAllMocks();
  });

  /** `realRangeSync` lets Advanced peers start a real SyncChain, otherwise range sync stays idle */
  function fixture(
    headSlot: Slot,
    {isSingleNode = false, realRangeSync = false, clock = undefined as Clock | undefined} = {}
  ) {
    const localStatus: Status = {
      forkDigest: Buffer.alloc(4),
      finalizedRoot: Buffer.alloc(32),
      finalizedEpoch,
      headRoot: Buffer.alloc(32, 1),
      headSlot,
    };
    const chain = {
      ...getMockedBeaconChain(),
      clock: clock ?? new ClockStopped(currentSlot),
      getStatus: vi.fn(() => localStatus),
      anchorStateLatestBlockSlot: 0,
    };
    chain.custodyConfig = new CustodyConfig({config: chain.config, nodeId: Buffer.alloc(32)});
    const setHead = (slot: Slot): void => {
      localStatus.headSlot = slot;
      chain.forkChoice.getHead.mockReturnValue(generateProtoBlock({slot}));
    };
    setHead(headSlot);
    chain.forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: finalizedEpoch,
      root: localStatus.finalizedRoot,
      rootHex: toRootHex(localStatus.finalizedRoot),
    });
    chain.getHeadState.mockReturnValue({forkName: ForkName.phase0} as IBeaconStateView);
    if (!realRangeSync) {
      // Advanced peers would start a SyncChain, range sync stays idle as if its chain was dropped
      vi.spyOn(RangeSync.prototype, "addPeer").mockImplementation(() => {});
    }

    const connectedPeers = new Set<PeerIdStr>();
    let gossipSubscribed = false;
    const network = {
      events: new NetworkEventBus(),
      getConnectedPeerCount: () => connectedPeers.size,
      isSubscribedToGossipCoreTopics: () => gossipSubscribed,
      subscribeGossipCoreTopics: vi.fn(async () => {
        gossipSubscribed = true;
      }),
      unsubscribeGossipCoreTopics: vi.fn(async () => {
        gossipSubscribed = false;
      }),
      reStatusPeers: vi.fn(async () => {}),
      // SyncChain skips peers without sync meta, no batch is downloaded and a started chain keeps syncing
      getConnectedPeerSyncMeta: vi.fn((_peerId: PeerIdStr): PeerSyncMeta => {
        throw Error("No peer sync meta");
      }),
    } satisfies Pick<
      INetwork,
      | "events"
      | "getConnectedPeerCount"
      | "isSubscribedToGossipCoreTopics"
      | "subscribeGossipCoreTopics"
      | "unsubscribeGossipCoreTopics"
      | "reStatusPeers"
      | "getConnectedPeerSyncMeta"
    >;

    sync = new BeaconSync(
      {isSingleNode, disableBlockInputSync: true},
      {
        config: chain.config,
        chain,
        db: getMockedBeaconDb(),
        network: network as unknown as INetwork,
        metrics: null,
        logger: chain.logger,
      }
    );

    const connect = (peer: PeerIdStr, syncType: PeerSyncType, peerHeadSlot = headSlot + headSlotOffset[syncType]) => {
      const status = {...localStatus, headRoot: peerHeadRoot, headSlot: peerHeadSlot};
      expect(getPeerSyncType(localStatus, status, chain.forkChoice, SLOTS_PER_EPOCH)).toBe(syncType);
      connectedPeers.add(peer);
      network.events.emit(NetworkEvent.peerConnected, {peer, status, custodyColumns: [], clientAgent: "test"});
    };
    const disconnect = (peer: PeerIdStr): void => {
      connectedPeers.delete(peer);
      network.events.emit(NetworkEvent.peerDisconnected, {peer});
    };

    return {sync, chain, network, connect, disconnect, setHead};
  }

  const testCases: {id: string; headSlot: Slot; peers: PeerSyncType[]; isSingleNode?: boolean; state: SyncState}[] = [
    {
      id: "head within tolerance, Behind peer",
      headSlot: currentSlot - 1,
      peers: [PeerSyncType.Behind],
      state: SyncState.Synced,
    },
    {id: "head within tolerance, no peers", headSlot: currentSlot - 1, peers: [], state: SyncState.Stalled},
    {
      id: "head within tolerance, no peers, single node",
      headSlot: currentSlot - 1,
      peers: [],
      isSingleNode: true,
      state: SyncState.Synced,
    },
    {
      id: "stale head, FullySynced peer",
      headSlot: staleHeadSlot,
      peers: [PeerSyncType.FullySynced],
      state: SyncState.Synced,
    },
    {
      id: "stale head, Advanced peer",
      headSlot: staleHeadSlot,
      peers: [PeerSyncType.Advanced],
      state: SyncState.Stalled,
    },
    {
      id: "stale head, FullySynced and Advanced peers",
      headSlot: staleHeadSlot,
      peers: [PeerSyncType.FullySynced, PeerSyncType.Advanced],
      state: SyncState.Stalled,
    },
    {
      id: "stale head, Behind peers only",
      headSlot: staleHeadSlot,
      peers: [PeerSyncType.Behind, PeerSyncType.Behind],
      state: SyncState.Stalled,
    },
    {
      id: "stale head, FullySynced and Behind peers",
      headSlot: staleHeadSlot,
      peers: [PeerSyncType.FullySynced, PeerSyncType.Behind],
      state: SyncState.Synced,
    },
    {id: "stale head, no peers", headSlot: staleHeadSlot, peers: [], state: SyncState.Stalled},
    {
      id: "stale head, no peers, single node",
      headSlot: staleHeadSlot,
      peers: [],
      isSingleNode: true,
      state: SyncState.Synced,
    },
    {
      id: "head at the network head gap bound, FullySynced peer",
      headSlot: currentSlot - maxNetworkHeadGap,
      peers: [PeerSyncType.FullySynced],
      state: SyncState.Synced,
    },
    {
      id: "head one slot beyond the network head gap bound, FullySynced peer",
      headSlot: currentSlot - maxNetworkHeadGap - 1,
      peers: [PeerSyncType.FullySynced],
      state: SyncState.Stalled,
    },
    {
      id: "head one slot beyond the network head gap bound, no peers, single node",
      headSlot: currentSlot - maxNetworkHeadGap - 1,
      peers: [],
      isSingleNode: true,
      state: SyncState.Stalled,
    },
  ];

  it.each(testCases)("$id", ({headSlot, peers, isSingleNode, state}) => {
    const node = fixture(headSlot, {isSingleNode});
    peers.forEach((syncType, i) => node.connect(`peer-${i}`, syncType));
    expect(node.sync.state).toBe(state);
  });

  it("subscribes gossip when a FullySynced peer connects to a stale node", async () => {
    const node = fixture(staleHeadSlot);
    expect(node.sync.state).toBe(SyncState.Stalled);

    node.connect("synced", PeerSyncType.FullySynced);
    await yieldToIO();
    expect(node.sync.state).toBe(SyncState.Synced);
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
  });

  it("resubscribes gossip when the last Advanced peer disconnects", async () => {
    const node = fixture(staleHeadSlot);
    node.connect("synced", PeerSyncType.FullySynced);
    node.connect("advanced", PeerSyncType.Advanced);
    await yieldToIO();
    expect(node.sync.state).toBe(SyncState.Stalled);
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(false);

    node.disconnect("advanced");
    await yieldToIO();
    expect(node.sync.state).toBe(SyncState.Synced);
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
  });

  it("stops counting a FullySynced peer once our head moves back", () => {
    const node = fixture(staleHeadSlot);
    node.connect("synced", PeerSyncType.FullySynced);
    expect(node.sync.state).toBe(SyncState.Synced);

    // Reorg to a lower head, the peer's head is now beyond tolerance and unknown to us
    node.setHead(staleHeadSlot - 2 * SLOTS_PER_EPOCH);
    expect(node.sync.state).toBe(SyncState.Stalled);
  });

  it("counts an Advanced peer once its head block is known", () => {
    const node = fixture(staleHeadSlot);
    node.connect("advanced", PeerSyncType.Advanced);
    expect(node.sync.state).toBe(SyncState.Stalled);

    node.chain.forkChoice.hasBlock.mockImplementation((root) => byteArrayEquals(root, peerHeadRoot));
    expect(node.sync.state).toBe(SyncState.Synced);
  });

  it("keeps gossip subscribed when the last FullySynced peer is replaced before the epoch tick", async () => {
    const node = fixture(staleHeadSlot);
    node.connect("synced-1", PeerSyncType.FullySynced);
    node.connect("behind", PeerSyncType.Behind);
    await yieldToIO();
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);

    node.disconnect("synced-1");
    await yieldToIO();
    expect(node.sync.state).toBe(SyncState.Stalled);
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);

    node.connect("synced-2", PeerSyncType.FullySynced);
    await yieldToIO();
    expect(node.sync.state).toBe(SyncState.Synced);
    expect(node.network.unsubscribeGossipCoreTopics).not.toHaveBeenCalled();
  });

  it("unsubscribes gossip on the epoch tick if no FullySynced peer is left", async () => {
    const node = fixture(staleHeadSlot);
    node.connect("synced", PeerSyncType.FullySynced);
    node.connect("behind", PeerSyncType.Behind);
    await yieldToIO();
    node.disconnect("synced");

    // The slot tick only resubscribes
    node.chain.clock.emit(ClockEvent.slot, node.chain.clock.currentSlot);
    await yieldToIO();
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);

    node.chain.clock.emit(ClockEvent.epoch, node.chain.clock.currentEpoch);
    await yieldToIO();
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(false);
  });

  it("does not re-enter the clock while it catches up on missed epochs", async () => {
    // The clock schedules its next slot with setTimeout, setImmediate stays real for the deferred sync state check
    vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"]});
    const controller = new AbortController();
    try {
      vi.setSystemTime(computeTimeAtSlotMs(defaultConfig, currentSlot, 0));
      const clock = new Clock({config: defaultConfig, genesisTime: 0, signal: controller.signal});
      const node = fixture(staleHeadSlot, {clock});
      node.connect("synced", PeerSyncType.FullySynced);
      await yieldToIO();
      const slots: Slot[] = [];
      const epochs: Epoch[] = [];
      clock.on(ClockEvent.slot, (slot) => slots.push(slot));
      clock.on(ClockEvent.epoch, (epoch) => epochs.push(epoch));

      const missedEpochs = 100;
      const missedSlots = missedEpochs * SLOTS_PER_EPOCH;
      vi.setSystemTime(computeTimeAtSlotMs(defaultConfig, currentSlot + missedSlots, 0));
      expect(clock.currentSlot).toBe(currentSlot + missedSlots);
      // Every missed slot and epoch is emitted once. The order is not asserted, the epoch handler reads the clock as
      // well, so listeners added after BeaconSync get the epochs of a catch-up deepest first
      const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
      expect(sorted(slots)).toEqual(Array.from({length: missedSlots}, (_, i) => currentSlot + 1 + i));
      const currentEpoch = currentSlot / SLOTS_PER_EPOCH;
      expect(sorted(epochs)).toEqual(Array.from({length: missedEpochs}, (_, i) => currentEpoch + 1 + i));
      await yieldToIO();
    } finally {
      controller.abort();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("resumes fast confirmation on the next slot after a failed gossip unsubscribe", async () => {
    const node = fixture(staleHeadSlot);
    node.connect("synced", PeerSyncType.FullySynced);
    node.connect("behind", PeerSyncType.Behind);
    await yieldToIO();
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);

    // Falls behind, the unsubscribe fails and gossip stays subscribed while fast confirmation is paused
    node.network.unsubscribeGossipCoreTopics.mockRejectedValueOnce(new Error("unsubscribe failed"));
    node.disconnect("synced");
    node.chain.clock.emit(ClockEvent.epoch, node.chain.clock.currentEpoch);
    await yieldToIO();
    expect(node.chain.forkChoice.pauseFastConfirmation).toHaveBeenCalled();
    expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);

    // Caught up without a peer or chain event
    node.chain.forkChoice.resumeFastConfirmation.mockClear();
    node.setHead(currentSlot);
    expect(node.sync.state).toBe(SyncState.Synced);
    node.chain.clock.emit(ClockEvent.slot, node.chain.clock.currentSlot);
    await yieldToIO();
    expect(node.chain.forkChoice.resumeFastConfirmation).toHaveBeenCalled();
  });

  describe("with range sync", () => {
    beforeEach(() => {
      vi.mocked(downloadByRange).mockReset();
      vi.mocked(cacheByRangeResponses).mockReset();
    });

    const batchStatuses = (node: ReturnType<typeof fixture>): BatchStatus[] =>
      node.sync.getSyncChainsDebugState().flatMap((chain) => chain.batches.map((batch) => batch.status));
    const isImporting = (status: BatchStatus): boolean =>
      status === BatchStatus.AwaitingProcessing || status === BatchStatus.Processing;

    /** Every batch downloads with 0 blocks, the import of the first one waits for `importFirstBatch()` */
    function mockDownloadAndImport(node: ReturnType<typeof fixture>): {importFirstBatch: () => void} {
      node.network.getConnectedPeerSyncMeta.mockImplementation((peerId) => ({
        peerId,
        client: "test",
        custodyColumns: [],
      }));
      vi.mocked(downloadByRange).mockResolvedValue({result: {responses: {}, payloadEnvelopes: null}, warnings: null});
      vi.mocked(cacheByRangeResponses).mockReturnValue({blocks: [], payloadEnvelopes: null, signatureMismatch: null});
      let importFirstBatch = (): void => {};
      const firstImport = new Promise<{orphaned: []; skipped: false}>((resolve) => {
        importFirstBatch = () => resolve({orphaned: [], skipped: false});
      });
      node.chain.processChainSegment = vi
        .fn()
        .mockReturnValueOnce(firstImport)
        .mockResolvedValue({orphaned: [], skipped: false});
      return {importFirstBatch};
    }

    it("ignores the head chain of a disconnected Advanced peer that has nothing to import", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      const remove = vi.spyOn(SyncChain.prototype, "remove");
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced", PeerSyncType.Advanced);
      await yieldToIO();
      expect(node.sync.state).toBe(SyncState.SyncingHead);
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(false);

      node.disconnect("advanced");
      // Kept for a peer joining later, but no batch was downloaded so nothing can progress
      expect(node.sync.getSyncChainsDebugState()).toEqual([
        expect.objectContaining({syncType: RangeSyncType.Head, status: SyncChainStatus.Syncing, peers: 0}),
      ]);
      expect(new Set(batchStatuses(node))).toEqual(new Set([BatchStatus.AwaitingDownload]));
      expect(remove).not.toHaveBeenCalled();
      expect(node.sync.state).toBe(SyncState.Synced);
      await yieldToIO();
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
    });

    it("counts the head chain of a disconnected Advanced peer until its downloaded batches are imported", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      const {importFirstBatch} = mockDownloadAndImport(node);
      const remove = vi.spyOn(SyncChain.prototype, "remove");
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced", PeerSyncType.Advanced);
      await vi.waitFor(() => expect(batchStatuses(node)).toContain(BatchStatus.AwaitingProcessing));
      expect(batchStatuses(node)[0]).toBe(BatchStatus.Processing);

      node.disconnect("advanced");
      await yieldToIO();
      expect(node.sync.getSyncChainsDebugState()).toEqual([expect.objectContaining({peers: 0})]);
      expect(node.sync.state).toBe(SyncState.SyncingHead);

      importFirstBatch();
      await vi.waitFor(() => expect(node.sync.state).toBe(SyncState.Synced));
      expect(batchStatuses(node).some(isImporting)).toBe(false);
      expect(batchStatuses(node)).toContain(BatchStatus.AwaitingValidation);
      expect(remove).not.toHaveBeenCalled();

      // The chain did not end, gossip follows on the next slot tick
      node.chain.clock.emit(ClockEvent.slot, node.chain.clock.currentSlot);
      await yieldToIO();
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
    });

    it("ignores the head chain of a disconnected Advanced peer when its next batch must be downloaded again", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      mockDownloadAndImport(node);
      // The first batch fails and is not retried from the same peer, the later batches download but cannot be imported
      // before it
      vi.mocked(downloadByRange).mockRejectedValueOnce(new Error("download failed"));
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced", PeerSyncType.Advanced);
      await vi.waitFor(() => {
        expect(batchStatuses(node)[0]).toBe(BatchStatus.AwaitingDownload);
        expect(batchStatuses(node)).toContain(BatchStatus.AwaitingProcessing);
      });
      expect(node.chain.processChainSegment).not.toHaveBeenCalled();

      node.disconnect("advanced");
      expect(node.sync.getSyncChainsDebugState()).toEqual([expect.objectContaining({peers: 0})]);
      expect(node.sync.state).toBe(SyncState.Synced);
      await yieldToIO();
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
    });

    it("counts the head chain of a disconnected Advanced peer while its next batch is still downloading", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      const {importFirstBatch} = mockDownloadAndImport(node);
      // The responses are in but still being verified when the peer leaves
      let finishDownload = (): void => {};
      vi.mocked(downloadByRange).mockReturnValueOnce(
        new Promise((resolve) => {
          finishDownload = () => resolve({result: {responses: {}, payloadEnvelopes: null}, warnings: null});
        })
      );
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced", PeerSyncType.Advanced);
      await vi.waitFor(() => expect(batchStatuses(node)[0]).toBe(BatchStatus.Downloading));

      node.disconnect("advanced");
      await yieldToIO();
      expect(node.sync.state).toBe(SyncState.SyncingHead);
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(false);

      finishDownload();
      await vi.waitFor(() => expect(batchStatuses(node)[0]).toBe(BatchStatus.Processing));
      expect(node.sync.state).toBe(SyncState.SyncingHead);
      importFirstBatch();
      await vi.waitFor(() => expect(node.sync.state).toBe(SyncState.Synced));
      // The later batches wait for a peer
      const [imported, ...pending] = batchStatuses(node);
      expect(imported).toBe(BatchStatus.AwaitingValidation);
      expect(new Set(pending)).toEqual(new Set([BatchStatus.AwaitingDownload]));
    });

    it("resubscribes gossip on the next slot when a download fails after the last Advanced peer left", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      mockDownloadAndImport(node);
      let failDownload = (): void => {};
      vi.mocked(downloadByRange).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failDownload = () => reject(new Error("download failed"));
        })
      );
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced", PeerSyncType.Advanced);
      await vi.waitFor(() => expect(batchStatuses(node)[0]).toBe(BatchStatus.Downloading));

      node.disconnect("advanced");
      await yieldToIO();
      expect(node.sync.state).toBe(SyncState.SyncingHead);
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(false);

      failDownload();
      await vi.waitFor(() => expect(batchStatuses(node)[0]).toBe(BatchStatus.AwaitingDownload));
      expect(node.sync.state).toBe(SyncState.Synced);
      expect(node.chain.processChainSegment).not.toHaveBeenCalled();

      node.chain.clock.emit(ClockEvent.slot, node.chain.clock.currentSlot);
      await yieldToIO();
      expect(node.network.isSubscribedToGossipCoreTopics()).toBe(true);
    });

    it("resumes the head chain when an Advanced peer joins after its last peer left", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      const {importFirstBatch} = mockDownloadAndImport(node);
      const addPeer = vi.spyOn(SyncChain.prototype, "addPeer");
      const remove = vi.spyOn(SyncChain.prototype, "remove");
      node.connect("synced", PeerSyncType.FullySynced);
      node.connect("advanced-1", PeerSyncType.Advanced);
      await vi.waitFor(() => expect(batchStatuses(node)).toContain(BatchStatus.AwaitingProcessing));
      node.disconnect("advanced-1");
      importFirstBatch();
      await vi.waitFor(() => expect(batchStatuses(node).some(isImporting)).toBe(false));
      const [{batches}] = node.sync.getSyncChainsDebugState();
      const nextBatch = batches.find((batch) => batch.status === BatchStatus.AwaitingDownload);
      expect(nextBatch?.startEpoch).toBeGreaterThan(finalizedEpoch);

      // Keep the next download in flight
      vi.mocked(downloadByRange).mockReturnValue(new Promise(() => {}));
      const targetSlot = staleHeadSlot + 3 * SLOTS_PER_EPOCH;
      node.connect("advanced-2", PeerSyncType.Advanced, targetSlot);

      expect(remove).not.toHaveBeenCalled();
      expect(addPeer).toHaveBeenCalledTimes(2);
      expect(addPeer.mock.contexts[1]).toBe(addPeer.mock.contexts[0]);
      // Continues after the imported batches instead of downloading again from the finalized epoch
      expect(vi.mocked(downloadByRange).mock.lastCall?.[0]).toEqual(
        expect.objectContaining({
          peerIdStr: "advanced-2",
          blocksRequest: expect.objectContaining({startSlot: computeStartSlotAtEpoch(nextBatch?.startEpoch ?? 0)}),
        })
      );
      expect(node.sync.getSyncChainsDebugState()).toEqual([expect.objectContaining({targetSlot, peers: 1})]);
      expect(node.sync.state).toBe(SyncState.SyncingHead);
    });

    it("keeps the head chain when its only peer re-Statuses", async () => {
      const node = fixture(staleHeadSlot, {realRangeSync: true});
      const remove = vi.spyOn(SyncChain.prototype, "remove");
      node.connect("advanced", PeerSyncType.Advanced);
      node.connect("advanced", PeerSyncType.Advanced, staleHeadSlot + 3 * SLOTS_PER_EPOCH);
      await yieldToIO();
      expect(remove).not.toHaveBeenCalled();
      expect(node.sync.getSyncChainsDebugState()).toEqual([
        expect.objectContaining({targetSlot: staleHeadSlot + 3 * SLOTS_PER_EPOCH, peers: 1}),
      ]);
      expect(node.sync.state).toBe(SyncState.SyncingHead);
    });
  });
});
