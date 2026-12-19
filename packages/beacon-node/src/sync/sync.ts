import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Slot, Status} from "@lodestar/types";
import {Logger, toRootHex} from "@lodestar/utils";
import {IBeaconChain} from "../chain/index.js";
import {GENESIS_EPOCH, GENESIS_SLOT} from "../constants/constants.js";
import {GoodByeReasonCode} from "../constants/index.js";
import {IBeaconDb} from "../db/index.js";
import {ExecutionEngineState} from "../execution/index.js";
import {Metrics} from "../metrics/index.js";
import {INetwork, NetworkEvent, NetworkEventData, PeerAction} from "../network/index.js";
import {ClockEvent} from "../util/clock.js";
import {isOptimisticBlock} from "../util/forkChoice.js";
import {PeerIdStr} from "../util/peerId.js";
import {MAX_NETWORK_HEAD_GAP_EPOCHS, MIN_EPOCH_TO_START_GOSSIP} from "./constants.js";
import {IBeaconSync, SyncChainDebugState, SyncModules, SyncState, SyncingStatus, syncStateMetric} from "./interface.js";
import {SyncOptions} from "./options.js";
import {RangeSync, RangeSyncEvent, RangeSyncStatus} from "./range/range.js";
import {BlockInputSync} from "./unknownBlock.js";
import {PeerSyncType, getPeerSyncType, peerSyncTypes} from "./utils/remoteSyncType.js";

export class BeaconSync implements IBeaconSync {
  private readonly logger: Logger;
  private readonly network: INetwork;
  private readonly chain: IBeaconChain;
  private readonly db: IBeaconDb;
  private readonly metrics: Metrics | null;
  private readonly opts: SyncOptions;

  private readonly rangeSync: RangeSync;
  private readonly unknownBlockSync: BlockInputSync;

  /** For metrics only */
  private readonly peerSyncType = new Map<string, PeerSyncType>();
  /** Last Status of each connected peer, classified against our current head in `isAtNetworkHead()` */
  private readonly peerStatus = new Map<PeerIdStr, Status>();
  private readonly slotImportTolerance: Slot;
  /** The requested subscription state, set while a change is being applied */
  private pendingGossipSubscribed: boolean | undefined;
  /** Sync state check scheduled by the last slot tick */
  private slotCheck: NodeJS.Immediate | null = null;
  /** Fast confirmation and unknown block sync wait to be resumed, they are paused together with gossip when behind */
  private localResumeNeeded = true;

  constructor(opts: SyncOptions, modules: SyncModules) {
    const {config, chain, db, metrics, network, logger} = modules;
    this.opts = opts;
    this.network = network;
    this.chain = chain;
    this.db = db;
    this.metrics = metrics;
    this.logger = logger;
    this.rangeSync = new RangeSync(modules, opts);
    this.unknownBlockSync = new BlockInputSync(config, network, chain, logger, metrics, opts);
    this.slotImportTolerance = opts.slotImportTolerance ?? SLOTS_PER_EPOCH;

    // Subscribe to RangeSync completing a SyncChain and recompute sync state
    if (!opts.disableRangeSync) {
      // prod code
      this.logger.debug("RangeSync enabled.");
      this.rangeSync.on(RangeSyncEvent.completedChain, this.updateSyncState);
      this.network.events.on(NetworkEvent.peerConnected, this.addPeer);
      this.network.events.on(NetworkEvent.peerDisconnected, this.removePeer);
      this.chain.clock.on(ClockEvent.epoch, this.onClockEpoch);
      this.chain.clock.on(ClockEvent.slot, this.onClockSlot);
    } else {
      // test code, this is needed for Unknown block sync sim test
      this.unknownBlockSync.subscribeToNetwork();
      this.logger.debug("RangeSync disabled.");

      // In case node is started with `rangeSync` disabled and `unknownBlockSync` is enabled.
      // If the epoch boundary happens right away the `onClockEpoch` will check for the `syncDiff` and if
      // it's more than 2 epoch will disable the disabling the `unknownBlockSync` as well.
      // This will result into node hanging on the head slot and not syncing any blocks.
      // This was the scenario in the test case `Unknown block sync` in `packages/cli/test/sim/multi_fork.test.ts`
      // So we are adding a particular delay to ensure that the `unknownBlockSync` is enabled.
      const syncStartSlot = this.chain.clock.currentSlot;
      // Having one epoch time for the node to connect to peers and start a syncing process
      const epochCheckForSyncSlot = syncStartSlot + SLOTS_PER_EPOCH;
      const initiateEpochCheckForSync = (): void => {
        if (this.chain.clock.currentSlot > epochCheckForSyncSlot) {
          this.logger.info("Initiating epoch check for sync progress");
          this.chain.clock.off(ClockEvent.slot, initiateEpochCheckForSync);
          this.chain.clock.on(ClockEvent.epoch, this.onClockEpoch);
        }
      };
      this.chain.clock.on(ClockEvent.slot, initiateEpochCheckForSync);
    }

    if (metrics) {
      metrics.syncStatus.addCollect(() => this.scrapeMetrics(metrics));
    }

    // A from-scratch or large-gap start boots not synced; updateSyncState resumes once synced
    if (this.state !== SyncState.Synced) {
      this.chain.forkChoice.pauseFastConfirmation();
    }
  }

  close(): void {
    this.pendingGossipSubscribed = undefined;
    this.network.events.off(NetworkEvent.peerConnected, this.addPeer);
    this.network.events.off(NetworkEvent.peerDisconnected, this.removePeer);
    this.chain.clock.off(ClockEvent.epoch, this.onClockEpoch);
    this.chain.clock.off(ClockEvent.slot, this.onClockSlot);
    if (this.slotCheck !== null) {
      clearImmediate(this.slotCheck);
      this.slotCheck = null;
    }
    this.rangeSync.close();
    this.unknownBlockSync.close();
  }

  getSyncStatus(): SyncingStatus {
    const currentSlot = this.chain.clock.currentSlot;
    const elOffline =
      this.chain.executionEngine.state === ExecutionEngineState.OFFLINE ||
      this.chain.executionEngine.state === ExecutionEngineState.AUTH_FAILED;

    // If we are pre/at genesis, signal ready
    if (currentSlot <= GENESIS_SLOT) {
      return {
        headSlot: 0,
        syncDistance: 0,
        isSyncing: false,
        isOptimistic: false,
        elOffline,
      };
    }

    const head = this.chain.forkChoice.getHead();

    switch (this.state) {
      case SyncState.SyncingFinalized:
      case SyncState.SyncingHead:
      case SyncState.Stalled:
        return {
          headSlot: head.slot,
          syncDistance: currentSlot - head.slot,
          isSyncing: true,
          isOptimistic: isOptimisticBlock(head),
          elOffline,
        };
      case SyncState.Synced:
        return {
          headSlot: head.slot,
          syncDistance: 0,
          isSyncing: false,
          isOptimistic: isOptimisticBlock(head),
          elOffline,
        };
      default:
        throw new Error("Node is stopped, cannot get sync status");
    }
  }

  isSyncing(): boolean {
    const state = this.state; // Don't run the getter twice
    return state === SyncState.SyncingFinalized || state === SyncState.SyncingHead;
  }

  isSynced(): boolean {
    return this.state === SyncState.Synced;
  }

  get state(): SyncState {
    const currentSlot = this.chain.clock.currentSlot;
    const headSlot = this.chain.forkChoice.getHead().slot;

    if (
      // Consider node synced IF
      // Before genesis OR
      (currentSlot < 0 ||
        // head is behind clock but close enough with some tolerance
        (headSlot <= currentSlot && headSlot >= currentSlot - this.slotImportTolerance)) &&
      // Ensure there at least one connected peer to not claim synced if has no peers
      // Allow to bypass this conditions for local networks with a single node
      (this.opts.isSingleNode || this.network.getConnectedPeerCount() > 0)
      // TODO: Consider enabling this condition (used in Lighthouse)
      // && headSlot > 0
    ) {
      return SyncState.Synced;
    }

    const rangeSyncState = this.rangeSync.state;
    switch (rangeSyncState.status) {
      case RangeSyncStatus.Finalized:
        return SyncState.SyncingFinalized;
      case RangeSyncStatus.Head:
        return SyncState.SyncingHead;
      case RangeSyncStatus.Idle:
        // Nothing to range sync from. If no peer is ahead the network has no newer blocks (outage, run of empty
        // slots, no proposer on our side of a partition). Report Synced so duties, gossip and unknown block sync keep
        // running and the next proposal can move the head. Same rule as Lighthouse sync manager update_sync_state,
        // bounded so a head far behind the clock is never served
        return currentSlot - headSlot <= MAX_NETWORK_HEAD_GAP_EPOCHS * SLOTS_PER_EPOCH && this.isAtNetworkHead()
          ? SyncState.Synced
          : SyncState.Stalled;
      default:
        throw new Error("Unreachable code");
    }
  }

  /**
   * Our head is the newest we know of: no connected peer is Advanced and at least one is FullySynced.
   * Behind peers do not count either way. They are usually syncing themselves or on a fork we cannot switch to, so
   * they say nothing about the network head. A node restarting far behind with only such peers stays Stalled instead
   * of serving duties on its stale head. Lighthouse requires a synced peer too.
   */
  private isAtNetworkHead(): boolean {
    if (this.network.getConnectedPeerCount() === 0) {
      return this.opts.isSingleNode === true;
    }

    // Our head may have moved since each peer's last Status (import, reorg), classify against the current one
    const localStatus = this.chain.getStatus();
    let hasSyncedPeer = false;
    for (const status of this.peerStatus.values()) {
      const syncType = getPeerSyncType(localStatus, status, this.chain.forkChoice, this.slotImportTolerance);
      if (syncType === PeerSyncType.Advanced) return false;
      if (syncType === PeerSyncType.FullySynced) hasSyncedPeer = true;
    }
    return hasSyncedPeer;
  }

  /** Full debug state for lodestar API */
  getSyncChainsDebugState(): SyncChainDebugState[] {
    return this.rangeSync.getSyncChainsDebugState();
  }

  /**
   * A peer has connected which has blocks that are unknown to us.
   *
   * This function handles the logic associated with the connection of a new peer. If the peer
   * is sufficiently ahead of our current head, a range-sync (batch) sync is started and
   * batches of blocks are queued to download from the peer. Batched blocks begin at our latest
   * finalized head.
   *
   * If the peer is within the `SLOT_IMPORT_TOLERANCE`, then it's head is sufficiently close to
   * ours that we consider it fully sync'd with respect to our current chain.
   */
  private addPeer = (data: NetworkEventData[NetworkEvent.peerConnected]): void => {
    const localStatus = this.chain.getStatus();
    // Genesis and equal finalized epochs are already checked by assertPeerRelevance in the network worker
    if (data.status.finalizedEpoch > GENESIS_EPOCH && data.status.finalizedEpoch < localStatus.finalizedEpoch) {
      void this.verifyPastFinalizedCheckpoint(data.peer, data.status);
    }

    const syncType = getPeerSyncType(localStatus, data.status, this.chain.forkChoice, this.slotImportTolerance);
    this.logger.verbose("Peer sync type classified", {
      peer: data.peer,
      syncType,
      localFinalizedEpoch: localStatus.finalizedEpoch,
      localFinalizedRoot: toRootHex(localStatus.finalizedRoot),
      localHeadSlot: localStatus.headSlot,
      localHeadRoot: toRootHex(localStatus.headRoot),
      remoteFinalizedEpoch: data.status.finalizedEpoch,
      remoteFinalizedRoot: toRootHex(data.status.finalizedRoot),
      remoteHeadSlot: data.status.headSlot,
      remoteHeadRoot: toRootHex(data.status.headRoot),
    });

    this.peerStatus.set(data.peer, data.status);
    // For metrics only
    this.peerSyncType.set(data.peer, syncType);

    if (syncType === PeerSyncType.Advanced) {
      this.rangeSync.addPeer(data.peer, localStatus, data.status);
    }

    this.updateSyncState();
  };

  /**
   * A behind peer's finalized checkpoint must be the canonical block in effect at the start slot of its epoch
   */
  async verifyPastFinalizedCheckpoint(peer: PeerIdStr, remote: Status): Promise<void> {
    const startSlot = computeStartSlotAtEpoch(remote.finalizedEpoch);
    const root = toRootHex(remote.finalizedRoot);
    try {
      let reason: string | null = null;
      // After a finality jump, finalized blocks stay in fork choice until the archiver migrates them.
      // Fork choice is pruned only after archiving, so a miss here means the db already has this range.
      const canonicalBlock = this.chain.forkChoice.getCanonicalBlockClosestLteSlot(startSlot);
      if (canonicalBlock !== null) {
        if (canonicalBlock.blockRoot === root) return;
        reason = "finalized_root_not_canonical";
      } else {
        const slot = await this.db.blockArchive.getSlotByRoot(remote.finalizedRoot);
        if (slot !== null && slot > startSlot) {
          reason = "finalized_root_after_epoch_start";
        } else if (slot !== startSlot) {
          const childSlot = await this.db.blockArchive.getSlotByParentRoot(remote.finalizedRoot);
          if (childSlot !== null) {
            if (childSlot <= startSlot) reason = "finalized_root_not_in_effect_at_epoch_start";
          } else if (slot === null && startSlot > this.chain.earliestAvailableSlot) {
            // childSlot == null too, neither the root nor a child is canonical
            // or they are canonical and both pruned but peer's finalized epoch starts after earliestAvailableSlot
            reason = "unknown_finalized_root";
          }
        }
      }

      if (reason !== null) {
        this.logger.debug("Peer finalized checkpoint not in our chain", {
          peer,
          finalizedEpoch: remote.finalizedEpoch,
          root,
          reason,
        });
        this.metrics?.syncPeerFinalizedCheckpointMismatch.inc({reason});
        this.network.reportPeer(peer, PeerAction.Fatal, "PeerFinalizedCheckpointMismatch");
        await this.network.goodbyeAndDisconnect(peer, GoodByeReasonCode.IRRELEVANT_NETWORK);
      }
    } catch (e) {
      this.logger.debug(
        "Error verifying peer finalized checkpoint",
        {peer, finalizedEpoch: remote.finalizedEpoch, root},
        e as Error
      );
    }
  }

  /**
   * Must be called by libp2p when a peer is removed from the peer manager
   */
  private removePeer = (data: NetworkEventData[NetworkEvent.peerDisconnected]): void => {
    this.rangeSync.removePeer(data.peer);

    this.peerSyncType.delete(data.peer.toString());
    this.peerStatus.delete(data.peer);

    // Losing the last Advanced peer can make us Synced (range sync ignores a peerless chain with nothing left to
    // import), resubscribe gossip right away. Losing the last FullySynced peer is left to the next epoch tick or
    // Status, a replacement peer arriving before then does not churn gossip subscriptions
    if (this.state === SyncState.Synced) {
      this.updateSyncState();
    }
  };

  /**
   * Run this function when the sync state can potentially change.
   */
  private updateSyncState = (): void => {
    const state = this.state; // Don't run the getter twice

    // We have become synced, subscribe to all the gossip core topics
    if (state === SyncState.Synced && this.chain.clock.currentEpoch >= MIN_EPOCH_TO_START_GOSSIP) {
      this.chain.forkChoice.resumeFastConfirmation();

      this.setGossipSubscription(true);

      // also start searching for unknown blocks
      if (!this.unknownBlockSync.isSubscribedToNetwork()) {
        this.unknownBlockSync.subscribeToNetwork();
        this.metrics?.blockInputSync.switchNetworkSubscriptions.inc({action: "subscribed"});
      }
      this.localResumeNeeded = false;
    }

    // If we stopped being synced and fallen significantly behind, stop gossip
    else if (state !== SyncState.Synced) {
      const syncDiff = this.chain.clock.currentSlot - this.chain.forkChoice.getHead().slot;
      if (syncDiff > this.slotImportTolerance * 2) {
        // Same debounce as gossip: transient blips keep the rule running, only a real gap pauses it
        this.chain.forkChoice.pauseFastConfirmation();
        this.localResumeNeeded = true;

        if (this.setGossipSubscription(false)) {
          this.logger.warn("Node sync has fallen behind", {slots: syncDiff});
        }

        // also stop searching for unknown blocks
        if (this.unknownBlockSync.isSubscribedToNetwork()) {
          this.unknownBlockSync.unsubscribeFromNetwork();
          this.metrics?.blockInputSync.switchNetworkSubscriptions.inc({action: "unsubscribed"});
        }
      }
    }
  };

  private setGossipSubscription(subscribe: boolean): boolean {
    if ((this.pendingGossipSubscribed ?? this.network.isSubscribedToGossipCoreTopics()) === subscribe) return false;
    const applying = this.pendingGossipSubscribed !== undefined;
    this.pendingGossipSubscribed = subscribe;
    if (!applying) void this.applyGossipSubscription();
    return true;
  }

  /**
   * Applies the latest requested state one request at a time. Network skips a subscribe issued while an unsubscribe is
   * in flight, so opposite requests must not overlap.
   */
  private async applyGossipSubscription(): Promise<void> {
    for (;;) {
      const subscribe = this.pendingGossipSubscribed;
      if (subscribe === undefined || subscribe === this.network.isSubscribedToGossipCoreTopics()) break;
      try {
        await (subscribe ? this.network.subscribeGossipCoreTopics() : this.network.unsubscribeGossipCoreTopics());
      } catch (e) {
        this.logger.error(
          subscribe ? "Error subscribing to gossip core topics" : "Error unsubscribing to gossip core topics",
          {},
          e as Error
        );
        // Leave a retry of the same request to the next sync state update
        if (this.pendingGossipSubscribed === subscribe) break;
        continue;
      }
      if (this.pendingGossipSubscribed === undefined || this.network.isSubscribedToGossipCoreTopics() !== subscribe) {
        break;
      }
      this.metrics?.syncSwitchGossipSubscriptions.inc({action: subscribe ? "subscribed" : "unsubscribed"});
      this.logger.info(subscribe ? "Subscribed gossip core topics" : "Un-subscribed gossip core topics");
    }
    this.pendingGossipSubscribed = undefined;
  }

  private onClockEpoch = (): void => {
    // If a node witness the genesis event consider starting gossip
    // Also, ensure that updateSyncState is run at least once per epoch.
    // If the chain gets stuck or very overloaded it could helps to resolve the situation
    // by realizing it's way behind and turning gossip off.
    this.updateSyncState();
  };

  /**
   * Range sync can make us Synced without a peer or chain event, when a peerless chain imports its last downloaded
   * batch or its in-flight download fails. Resubscribe gossip by the next slot, falling behind keeps the epoch tick.
   * The check runs after the clock is done emitting: reading the state reads `clock.currentSlot`, which emits missed
   * slots synchronously and would re-enter a clock catching up
   */
  private onClockSlot = (): void => {
    this.slotCheck ??= setImmediate(() => {
      this.slotCheck = null;
      // Subscribed or subscribing and nothing else paused. A failed gossip unsubscribe leaves gossip subscribed with
      // fast confirmation and unknown block sync paused
      const gossipSubscribed = this.pendingGossipSubscribed ?? this.network.isSubscribedToGossipCoreTopics();
      if (gossipSubscribed && !this.localResumeNeeded) return;
      if (this.state === SyncState.Synced) {
        this.updateSyncState();
      }
    });
  };

  private scrapeMetrics(metrics: Metrics): void {
    // Compute current sync state
    metrics.syncStatus.set(syncStateMetric[this.state]);

    // Count peers by syncType
    const peerCountByType: Record<PeerSyncType, number> = {
      [PeerSyncType.Advanced]: 0,
      [PeerSyncType.FullySynced]: 0,
      [PeerSyncType.Behind]: 0,
    };
    for (const syncType of this.peerSyncType.values()) {
      peerCountByType[syncType]++;
    }

    for (const syncType of peerSyncTypes) {
      metrics.syncPeersBySyncType.set({syncType}, peerCountByType[syncType]);
    }
  }
}
